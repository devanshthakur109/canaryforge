import { resolve } from 'node:path';
import { loadEnv } from '@canaryforge/shared/env-loader';
import { buildApp } from './app.js';
import { createJwtService } from './auth/jwt.js';
import { createMockWebhookStore } from './canary/mock-webhook.js';
import { createRollbackEngine } from './canary/rollback-engine.js';
import { createCanaryStateMachine } from './canary/state-machine.js';
import { createCanaryWatchdog } from './canary/watchdog.js';
import {
  checkDatabaseHealth,
  connectDatabase,
  disconnectDatabase,
  getPrismaClient,
} from './db/prisma.js';
import { checkRedisHealth, connectRedis, disconnectRedis, getRedisClient } from './db/redis.js';
import { createContainerLifecycleService } from './docker/lifecycle.js';
import { resolveWebhookSigningSecret } from './secrets/crypto.js';
import { createSecretsService } from './secrets/service.js';
import { resolveAllowLocalEgress } from './security/ssrf.js';
import { createLoadGenerator } from './simulator/load-generator.js';
import { createTelemetryAggregator } from './telemetry/aggregator.js';
import { createDockerStatsPoller } from './telemetry/docker-stats.js';
import {
  attachTelemetryWsBroadcaster,
  type TelemetryWsBroadcasterInstance,
} from './telemetry/ws-broadcaster.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

async function startServer(): Promise<void> {
  const repoRoot = resolve(import.meta.dirname, '../../..');
  const env = loadEnv({ dotenvPath: resolve(repoRoot, '.env') });

  const prisma = getPrismaClient({ databaseUrl: env.DATABASE_URL });
  const redis = getRedisClient({
    redisUrl: env.REDIS_URL,
    ...(env.REDIS_PASSWORD !== undefined ? { password: env.REDIS_PASSWORD } : {}),
  });

  const secretsService = createSecretsService({
    prisma,
    masterKey: env.SECRETS_MASTER_KEY,
  });
  const lifecycleService = createContainerLifecycleService({
    prisma,
    secretsService,
  });

  const dockerStatsPoller = createDockerStatsPoller();
  const telemetryAggregator = createTelemetryAggregator({
    redis,
    dockerStatsPoller,
  });
  const allowLoopbackEgress = resolveAllowLocalEgress(env);
  const webhookSigningSecret = resolveWebhookSigningSecret(env);
  const mockWebhookStore = createMockWebhookStore({ redis });
  const loadGenerator = createLoadGenerator({
    defaultProxyBaseUrl: `http://127.0.0.1:${String(env.PROXY_PORT)}`,
    allowLoopback: allowLoopbackEgress,
  });
  const defaultWebhookUrl =
    env.ALERT_WEBHOOK_URL ??
    (env.NODE_ENV !== 'production'
      ? `http://127.0.0.1:${String(env.API_PORT)}/api/v1/webhooks/mock-receiver`
      : undefined);

  const rollbackEngine = createRollbackEngine({
    prisma,
    redis,
    lifecycleService,
    telemetryAggregator,
    ...(defaultWebhookUrl !== undefined ? { defaultWebhookUrl } : {}),
    webhookSigningSecret,
    webhookTimeoutMs: env.WEBHOOK_TIMEOUT_MS,
    allowLoopbackWebhook: allowLoopbackEgress,
  });
  const canaryStateMachine = createCanaryStateMachine({
    prisma,
    redis,
    telemetryAggregator,
    onSloBreach: (ctx) => rollbackEngine.handleSloBreach(ctx),
  });
  const canaryWatchdog = createCanaryWatchdog({
    prisma,
    stateMachine: canaryStateMachine,
    redis,
    intervalMs: env.SLO_EVAL_INTERVAL_MS,
  });

  const wsRef: { instance: TelemetryWsBroadcasterInstance | undefined } = {
    instance: undefined,
  };

  const app = await buildApp({
    env,
    prisma,
    redis,
    telemetryAggregator,
    canaryStateMachine,
    rollbackEngine,
    mockWebhookStore,
    loadGenerator,
    getWsConnectedClientCount: () => wsRef.instance?.getConnectedClientCount() ?? 0,
    checkDatabase: () => checkDatabaseHealth(prisma),
    checkRedis: () => checkRedisHealth(redis),
  });

  const cleanupOrphansOnStartup = process.env['CLEANUP_ORPHANS_ON_STARTUP'] === 'true';
  const cleanupOrphansOnShutdown = process.env['CLEANUP_ORPHANS_ON_SHUTDOWN'] === 'true';

  try {
    await connectDatabase(prisma);
    await connectRedis(redis);
  } catch (error: unknown) {
    app.log.fatal({ err: error }, 'Failed to connect to required dependencies during startup');
    await Promise.allSettled([disconnectRedis(redis), disconnectDatabase(prisma), app.close()]);
    process.exitCode = 1;
    return;
  }

  if (cleanupOrphansOnStartup) {
    try {
      const cleanup = await lifecycleService.cleanupOrphanContainers();
      app.log.info(
        { removed: cleanup.removed.length, preserved: cleanup.preserved },
        'Startup orphan container cleanup completed',
      );
    } catch (error: unknown) {
      app.log.warn({ err: error }, 'Startup orphan container cleanup failed (non-fatal)');
    }
  }

  dockerStatsPoller.start();
  wsRef.instance = attachTelemetryWsBroadcaster({
    httpServer: app.server,
    aggregator: telemetryAggregator,
    jwtService: createJwtService(env),
    redis,
    logger: {
      warn: (obj, msg) => {
        app.log.warn(obj, msg);
      },
      debug: (obj, msg) => {
        app.log.debug(obj, msg);
      },
    },
  });
  canaryWatchdog.start();

  let shuttingDown = false;

  const shutdown = async (signal: string, exitCode = 0): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    app.log.info({ signal }, 'Graceful shutdown initiated');
    const forceExitTimer = setTimeout(() => {
      app.log.error({ timeoutMs: SHUTDOWN_TIMEOUT_MS }, 'Forced exit after shutdown timeout');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExitTimer.unref();

    try {
      await canaryWatchdog.stop();
      loadGenerator.stopAllLoadGenerators();
      if (wsRef.instance !== undefined) {
        await wsRef.instance.close();
      }
      await dockerStatsPoller.stop();
      await app.close();
      if (cleanupOrphansOnShutdown) {
        await lifecycleService.cleanupOrphanContainers().catch((error: unknown) => {
          app.log.warn({ err: error }, 'Shutdown orphan container cleanup failed');
        });
      }
      await Promise.allSettled([disconnectRedis(redis), disconnectDatabase(prisma)]);
      app.log.info({ signal }, 'Graceful shutdown completed');
      process.exitCode = exitCode;
    } catch (error: unknown) {
      app.log.error({ err: error, signal }, 'Error during graceful shutdown');
      process.exitCode = 1;
    } finally {
      clearTimeout(forceExitTimer);
    }
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM', 0);
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT', 0);
  });
  process.on('unhandledRejection', (reason: unknown) => {
    app.log.fatal({ err: reason }, 'Unhandled promise rejection');
    void shutdown('unhandledRejection', 1);
  });
  process.on('uncaughtException', (error: Error) => {
    app.log.fatal({ err: error }, 'Uncaught exception');
    void shutdown('uncaughtException', 1);
  });

  await app.listen({ host: env.API_HOST, port: env.API_PORT });
  app.log.info({ host: env.API_HOST, port: env.API_PORT }, 'CanaryForge API server listening');
}

startServer().catch((error: unknown) => {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`Fatal startup error: ${message}\n`);
  process.exit(1);
});
