import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import type { AppEnv } from '@canaryforge/shared';
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify';
import type { Redis } from 'ioredis';
import { resolve } from 'node:path';
import { createAuthGuards } from './auth/guards.js';
import { createJwtService } from './auth/jwt.js';
import { registerAuthRoutes } from './auth/routes.js';
import {
  createMockWebhookStore,
  registerMockWebhookRoutes,
  type MockWebhookStore,
} from './canary/mock-webhook.js';
import { createRollbackEngine, type RollbackEngineInstance } from './canary/rollback-engine.js';
import { registerCanaryRoutes } from './canary/routes.js';
import {
  createCanaryStateMachine,
  type CanaryStateMachineInstance,
} from './canary/state-machine.js';
import type { PrismaClient } from './db/prisma.js';
import { createBuildLogBus } from './docker/build-logs.js';
import { registerBuildRoutes } from './docker/build-routes.js';
import { createDockerBuilder } from './docker/builder.js';
import { registerLifecycleRoutes } from './docker/lifecycle-routes.js';
import { createContainerLifecycleService } from './docker/lifecycle.js';
import { buildErrorResponse, mapErrorToHttp } from './errors/app-error.js';
import { registerProjectRoutes } from './projects/routes.js';
import { createProjectsService } from './projects/service.js';
import { registerReleaseRoutes } from './releases/routes.js';
import { createReleasesService } from './releases/service.js';
import { resolveWebhookSigningSecret } from './secrets/crypto.js';
import { registerSecretsRoutes } from './secrets/routes.js';
import { createSecretsService } from './secrets/service.js';
import {
  createDefaultRateLimitPolicies,
  createRateLimiter,
  type RateLimitPolicies,
} from './security/rate-limit.js';
import { resolveAllowLocalEgress } from './security/ssrf.js';
import { createChaosControlService } from './simulator/chaos-control.js';
import { createLoadGenerator, type LoadGeneratorInstance } from './simulator/load-generator.js';
import { registerSimulatorRoutes } from './simulator/routes.js';
import type { TelemetryAggregatorInstance } from './telemetry/aggregator.js';
import { formatPrometheusMetrics, PROMETHEUS_CONTENT_TYPE } from './telemetry/prometheus.js';

export interface DependencyHealthCheckResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly error?: string;
}

export type DependencyHealthChecker = () => Promise<DependencyHealthCheckResult>;

export interface BuildAppOptions {
  readonly env: AppEnv;
  readonly prisma?: PrismaClient;
  readonly redis?: Redis;
  readonly allowedBuildRoots?: readonly string[];
  readonly checkDatabase: DependencyHealthChecker;
  readonly checkRedis: DependencyHealthChecker;
  readonly telemetryAggregator?: TelemetryAggregatorInstance;
  readonly canaryStateMachine?: CanaryStateMachineInstance;
  readonly rollbackEngine?: RollbackEngineInstance;
  readonly mockWebhookStore?: MockWebhookStore;
  readonly loadGenerator?: LoadGeneratorInstance;
  readonly getWsConnectedClientCount?: () => number;
  readonly rateLimitConfig?: Partial<RateLimitPolicies>;
  readonly readinessTimeoutMs?: number;
  readonly logger?: FastifyServerOptions['logger'];
  readonly loggerInstance?: FastifyBaseLogger;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const DEFAULT_READINESS_TIMEOUT_MS = 2_500;

export const PINO_REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'authorization',
  'cookie',
  'password',
  'passwordHash',
  'token',
  'accessToken',
  'refreshToken',
  'secret',
  'apiKey',
  '*.password',
  '*.passwordHash',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.secret',
  '*.authorization',
  '*.cookie',
];

async function runBoundedCheck(
  checker: DependencyHealthChecker,
  timeoutMs: number,
  label: string,
): Promise<DependencyHealthCheckResult> {
  const startedAt = performance.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      checker(),
      new Promise<DependencyHealthCheckResult>((resolve) => {
        timer = setTimeout(() => {
          resolve({
            ok: false,
            latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
            error: `${label} health check timed out after ${String(timeoutMs)}ms`,
          });
        }, timeoutMs);
      }),
    ]);
  } catch (error: unknown) {
    return {
      ok: false,
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
      error: error instanceof Error ? error.message : `${label} health check failed`,
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function createLoggerOptions(
  env: AppEnv,
): Exclude<FastifyServerOptions['logger'], boolean | undefined> {
  return {
    level: env.LOG_LEVEL,
    redact: {
      paths: [...PINO_REDACT_PATHS],
      censor: '[REDACTED]',
    },
    base: {
      service: 'canaryforge-api',
      env: env.NODE_ENV,
    },
  };
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const serverOptions: FastifyServerOptions = {
    requestIdHeader: 'x-request-id',
    genReqId: (req): string => {
      const inbound = req.headers['x-request-id'];
      const candidate = Array.isArray(inbound) ? inbound[0] : inbound;
      if (typeof candidate === 'string' && REQUEST_ID_PATTERN.test(candidate)) {
        return candidate;
      }
      return randomUUID();
    },
    bodyLimit: 1_048_576,
    trustProxy: false,
  };

  if (options.loggerInstance !== undefined) {
    serverOptions.loggerInstance = options.loggerInstance;
  } else {
    serverOptions.logger = options.logger ?? createLoggerOptions(options.env);
  }

  const app = Fastify(serverOptions);
  const readinessTimeoutMs = options.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;

  await app.register(helmet, {
    global: true,
  });

  await app.register(cors, {
    origin: [options.env.WEB_ORIGIN],
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id'],
    exposedHeaders: ['X-Request-Id'],
  });

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('x-request-id', request.id);
    return payload;
  });

  app.setNotFoundHandler(async (request, reply) => {
    const cleanPath = request.url.split('?')[0] ?? request.url;
    return reply
      .code(404)
      .send(
        buildErrorResponse(
          'NOT_FOUND',
          `Route ${request.method} ${cleanPath} not found`,
          request.id,
        ),
      );
  });

  app.setErrorHandler(async (error, request, reply) => {
    const mapped = mapErrorToHttp(error);
    if (mapped.statusCode >= 500) {
      request.log.error({ err: error, requestId: request.id }, 'Unhandled server error');
    } else {
      request.log.warn(
        { code: mapped.code, statusCode: mapped.statusCode, requestId: request.id },
        mapped.message,
      );
    }

    return reply
      .code(mapped.statusCode)
      .send(buildErrorResponse(mapped.code, mapped.message, request.id, mapped.details));
  });

  app.get('/health', () => ({
    status: 'ok' as const,
    service: 'canaryforge-api' as const,
    uptimeSeconds: Math.round(process.uptime() * 100) / 100,
    timestamp: new Date().toISOString(),
  }));

  app.get('/metrics', async (_request, reply) => {
    const projects =
      options.telemetryAggregator !== undefined
        ? await options.telemetryAggregator.getAllProjectsTelemetry()
        : [];
    const wsClients =
      options.getWsConnectedClientCount !== undefined ? options.getWsConnectedClientCount() : 0;
    const body = formatPrometheusMetrics(projects, wsClients);
    return reply.header('content-type', PROMETHEUS_CONTENT_TYPE).send(body);
  });

  app.get('/ready', async (request, reply) => {
    const [database, redis] = await Promise.all([
      runBoundedCheck(options.checkDatabase, readinessTimeoutMs, 'database'),
      runBoundedCheck(options.checkRedis, readinessTimeoutMs, 'redis'),
    ]);

    if (!database.ok) {
      request.log.warn(
        { latencyMs: database.latencyMs, error: database.error },
        'Database not ready',
      );
    }
    if (!redis.ok) {
      request.log.warn({ latencyMs: redis.latencyMs, error: redis.error }, 'Redis not ready');
    }

    const ready = database.ok && redis.ok;
    const statusCode = ready ? 200 : 503;

    return reply.code(statusCode).send({
      status: ready ? ('ready' as const) : ('degraded' as const),
      service: 'canaryforge-api' as const,
      checks: {
        database: {
          status: database.ok ? ('up' as const) : ('down' as const),
          latencyMs: database.latencyMs,
        },
        redis: {
          status: redis.ok ? ('up' as const) : ('down' as const),
          latencyMs: redis.latencyMs,
        },
      },
      timestamp: new Date().toISOString(),
    });
  });

  if (options.prisma !== undefined) {
    const allowLoopbackEgress = resolveAllowLocalEgress(options.env);
    const webhookSigningSecret = resolveWebhookSigningSecret(options.env);
    const baseRatePolicies = createDefaultRateLimitPolicies(options.env.NODE_ENV);
    const rateLimitPolicies: RateLimitPolicies = {
      ...baseRatePolicies,
      ...options.rateLimitConfig,
    };
    const rateLimiter = createRateLimiter({
      ...(options.redis !== undefined ? { redis: options.redis } : {}),
      disabled: options.env.RATE_LIMIT_DISABLED === true,
    });

    const jwtService = createJwtService(options.env);
    const authGuards = createAuthGuards(
      jwtService,
      options.redis !== undefined ? { redis: options.redis } : {},
    );
    registerAuthRoutes(app, {
      prisma: options.prisma,
      jwtService,
      authGuards,
      accessTtlSeconds: options.env.JWT_ACCESS_TTL_SECONDS,
      rateLimiter,
      rateLimitPolicies,
      ...(options.redis !== undefined ? { redis: options.redis } : {}),
    });
    const secretsService = createSecretsService({
      prisma: options.prisma,
      masterKey: options.env.SECRETS_MASTER_KEY,
    });
    registerSecretsRoutes(app, {
      secretsService,
      authGuards,
    });
    const lifecycleService = createContainerLifecycleService({
      prisma: options.prisma,
      secretsService,
    });
    registerLifecycleRoutes(app, {
      lifecycleService,
      authGuards,
    });
    const projectsService = createProjectsService(options.prisma);
    registerProjectRoutes(app, {
      projectsService,
      authGuards,
      allowLoopbackEgress,
    });
    const releasesService = createReleasesService(options.prisma);
    registerReleaseRoutes(app, {
      releasesService,
      authGuards,
    });
    const loadGenerator =
      options.loadGenerator ??
      createLoadGenerator({
        defaultProxyBaseUrl: `http://127.0.0.1:${String(options.env.PROXY_PORT)}`,
        allowLoopback: allowLoopbackEgress,
      });
    const chaosControl = createChaosControlService({ prisma: options.prisma });
    registerSimulatorRoutes(app, {
      prisma: options.prisma,
      loadGenerator,
      chaosControl,
      authGuards,
      allowLoopbackEgress,
      rateLimiter,
      loadStartRateLimit: rateLimitPolicies.loadStart,
    });
    if (options.redis !== undefined) {
      const repoRoot = resolve(import.meta.dirname, '../../..');
      const logBus = createBuildLogBus(options.redis);
      const builder = createDockerBuilder({
        prisma: options.prisma,
        logBus,
        allowedBuildRoots: options.allowedBuildRoots ?? [repoRoot],
      });
      registerBuildRoutes(app, {
        prisma: options.prisma,
        builder,
        logBus,
        authGuards,
      });

      if (options.env.NODE_ENV !== 'production') {
        const mockWebhookStore =
          options.mockWebhookStore ?? createMockWebhookStore({ redis: options.redis });
        registerMockWebhookRoutes(app, {
          store: mockWebhookStore,
          webhookSigningSecret,
          authGuards,
        });
      }

      const defaultWebhookUrl =
        options.env.ALERT_WEBHOOK_URL ??
        (options.env.NODE_ENV !== 'production'
          ? `http://127.0.0.1:${String(options.env.API_PORT)}/api/v1/webhooks/mock-receiver`
          : undefined);

      const rollbackEngine =
        options.rollbackEngine ??
        (options.telemetryAggregator !== undefined
          ? createRollbackEngine({
              prisma: options.prisma,
              redis: options.redis,
              lifecycleService,
              telemetryAggregator: options.telemetryAggregator,
              ...(defaultWebhookUrl !== undefined ? { defaultWebhookUrl } : {}),
              webhookSigningSecret,
              webhookTimeoutMs: options.env.WEBHOOK_TIMEOUT_MS,
              allowLoopbackWebhook: allowLoopbackEgress,
            })
          : undefined);

      const canaryStateMachine =
        options.canaryStateMachine ??
        (options.telemetryAggregator !== undefined
          ? createCanaryStateMachine({
              prisma: options.prisma,
              redis: options.redis,
              telemetryAggregator: options.telemetryAggregator,
              ...(rollbackEngine !== undefined
                ? { onSloBreach: (ctx) => rollbackEngine.handleSloBreach(ctx) }
                : {}),
            })
          : undefined);
      if (canaryStateMachine !== undefined) {
        registerCanaryRoutes(app, {
          stateMachine: canaryStateMachine,
          authGuards,
          allowLoopbackEgress,
          ...(rollbackEngine !== undefined ? { rollbackEngine } : {}),
          prisma: options.prisma,
        });
      }
    }
  }

  return app;
}
