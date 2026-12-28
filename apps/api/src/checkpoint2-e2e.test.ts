import { parseDotEnv, parseEnv, proxyRoutingConfigSchema } from '@canaryforge/shared';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createJwtService } from './auth/jwt.js';
import { hashPassword } from './auth/password.js';
import { createMockWebhookStore, MOCK_WEBHOOK_PATH } from './canary/mock-webhook.js';
import { createRollbackEngine } from './canary/rollback-engine.js';
import { createCanaryStateMachine } from './canary/state-machine.js';
import { createCanaryWatchdog } from './canary/watchdog.js';
import { disconnectDatabase, getPrismaClient, ReleaseStatus } from './db/prisma.js';
import { connectRedis, createRedisClient, disconnectRedis } from './db/redis.js';
import { removeImage } from './docker/builder.js';
import { getDockerClient } from './docker/client.js';
import { removeProjectNetwork } from './docker/network.js';
import { PROXY_ROUTES_HASH_KEY } from './proxy-sync/publisher.js';
import { resolveWebhookSigningSecret } from './secrets/crypto.js';
import { createSecretsService } from './secrets/service.js';
import { createContainerLifecycleService } from './docker/lifecycle.js';
import { createLoadGenerator } from './simulator/load-generator.js';
import { createTelemetryAggregator, PROXY_TELEMETRY_HASH_KEY } from './telemetry/aggregator.js';
import { createDockerStatsPoller } from './telemetry/docker-stats.js';
import { attachTelemetryWsBroadcaster } from './telemetry/ws-broadcaster.js';

function loadLocalEnv(): void {
  const envPath = path.resolve(import.meta.dirname, '../../..', '.env');
  if (!existsSync(envPath)) {
    return;
  }
  const parsed = parseDotEnv(readFileSync(envPath, 'utf8'));
  for (const [key, value] of Object.entries(parsed)) {
    process.env[key] ??= value;
  }
}

loadLocalEnv();

function reserveEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      const addr = server.address() as AddressInfo;
      const port = addr.port;
      server.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolve(port);
        }
      });
    });
  });
}

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs: number,
  label: string,
  pollMs = 200,
): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  throw new Error(`Timed out waiting for ${label} after ${String(timeoutMs)}ms`);
}

function unwrapData(payload: unknown): unknown {
  if (typeof payload === 'object' && payload !== null && 'data' in payload) {
    return payload.data;
  }
  return payload;
}

describe('Checkpoint 2 Full Live Chaos -> Auto-Rollback E2E', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../..');
  const proxyDistEntry = path.resolve(repoRoot, 'apps/proxy/dist/server.js');
  const baseEnv = parseEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL:
      process.env['DATABASE_URL'] ??
      'postgresql://canaryforge:canaryforge_local_dev@127.0.0.1:5432/canaryforge',
    REDIS_URL: process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379',
    REDIS_PASSWORD: process.env['REDIS_PASSWORD'],
    JWT_ACCESS_SECRET: 'cp2-access-secret-key-at-least-32-chars-long-ok',
    JWT_REFRESH_SECRET: 'cp2-refresh-secret-key-at-least-32-chars-long-ok',
    SECRETS_MASTER_KEY: 'cp2-secrets-master-key-at-least-32-chars-long-ok',
  });

  const prisma = getPrismaClient();
  const docker = getDockerClient();
  const redis = createRedisClient({
    redisUrl: baseEnv.REDIS_URL,
    ...(baseEnv.REDIS_PASSWORD !== undefined ? { password: baseEnv.REDIS_PASSWORD } : {}),
  });

  let proxyProc: ChildProcess | undefined;
  let projectId: string | undefined;
  let projectSlug: string | undefined;
  let adminUserId: string | undefined;
  const imageTagsToRemove: string[] = [];
  const containerIdsToRemove: string[] = [];

  const cleanupResources = async (): Promise<void> => {
    for (const id of containerIdsToRemove.splice(0)) {
      try {
        await docker.getContainer(id).remove({ force: true });
      } catch {
        // Container may already be removed during quarantine.
      }
    }
    if (projectId !== undefined) {
      const releases = await prisma.release
        .findMany({
          where: { projectId },
          select: { containerId: true, imageTag: true },
        })
        .catch(() => []);
      for (const rel of releases) {
        if (rel.containerId !== null) {
          await docker
            .getContainer(rel.containerId)
            .remove({ force: true })
            .catch(() => undefined);
        }
        if (rel.imageTag !== null) {
          imageTagsToRemove.push(rel.imageTag);
        }
      }
    }
    for (const tag of new Set(imageTagsToRemove.splice(0))) {
      await removeImage(tag, docker).catch(() => undefined);
    }
    if (projectSlug !== undefined) {
      await removeProjectNetwork(projectSlug, docker).catch(() => undefined);
      await redis.hdel(PROXY_ROUTES_HASH_KEY, projectSlug).catch(() => undefined);
      await redis.hdel(PROXY_TELEMETRY_HASH_KEY, projectSlug).catch(() => undefined);
    }
    if (projectId !== undefined) {
      await prisma.auditLog.deleteMany({ where: { resourceId: projectId } }).catch(() => undefined);
      await prisma.incident.deleteMany({ where: { projectId } }).catch(() => undefined);
      await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => undefined);
    }
    if (adminUserId !== undefined) {
      await prisma.user.deleteMany({ where: { id: adminUserId } }).catch(() => undefined);
    }
  };

  afterAll(async () => {
    if (proxyProc?.exitCode === null) {
      proxyProc.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          proxyProc?.kill('SIGKILL');
          resolve();
        }, 3_000);
        proxyProc?.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await cleanupResources();
    await disconnectRedis(redis);
    await disconnectDatabase(prisma);
  });

  it('builds v1/v2 demo containers, ramps via live proxy, injects v2 chaos, auto-rolls back <1s, quarantines v2, persists Incident, and delivers signed webhook', async () => {
    await connectRedis(redis);

    const suffix = randomUUID().slice(0, 8);
    projectSlug = `cp2-e2e-${suffix}`;
    const adminEmail = `cp2-admin-${suffix}@canaryforge.local`;
    const adminPassword = `Cp2!AdminPass-${suffix}`;

    const adminUser = await prisma.user.create({
      data: {
        email: adminEmail,
        name: 'Checkpoint 2 Admin',
        passwordHash: await hashPassword(adminPassword),
        role: 'ADMIN',
      },
    });
    adminUserId = adminUser.id;

    // 1. Spawn real compiled apps/proxy server on an ephemeral port
    const proxyPort = await reserveEphemeralPort();
    const proxyUrl = `http://127.0.0.1:${String(proxyPort)}`;
    proxyProc = spawn(process.execPath, [proxyDistEntry], {
      env: {
        ...process.env,
        NODE_ENV: 'production',
        LOG_LEVEL: 'error',
        PROXY_HOST: '127.0.0.1',
        PROXY_PORT: String(proxyPort),
        REDIS_URL: baseEnv.REDIS_URL,
        ...(baseEnv.REDIS_PASSWORD !== undefined ? { REDIS_PASSWORD: baseEnv.REDIS_PASSWORD } : {}),
      },
      stdio: 'pipe',
    });

    await waitForCondition(
      async () => {
        try {
          const res = await fetch(`${proxyUrl}/__canaryforge/health`, {
            signal: AbortSignal.timeout(1_000),
          });
          return res.ok;
        } catch {
          return false;
        }
      },
      10_000,
      'live proxy health endpoint',
      150,
    );

    // 2. Start live apps/api server on an ephemeral port with fast watchdog/stats intervals
    const secretsService = createSecretsService({
      prisma,
      masterKey: baseEnv.SECRETS_MASTER_KEY,
    });
    const lifecycleService = createContainerLifecycleService({ prisma, secretsService });
    const dockerStatsPoller = createDockerStatsPoller({
      docker,
      intervalMs: 1_000,
      statsTimeoutMs: 5_000,
    });
    const telemetryAggregator = createTelemetryAggregator({ redis, dockerStatsPoller });
    const mockWebhookStore = createMockWebhookStore(50);
    const loadGenerator = createLoadGenerator({ defaultProxyBaseUrl: proxyUrl });

    const apiUrlRef: { webhookUrl: string | undefined } = { webhookUrl: undefined };
    const rollbackEngine = createRollbackEngine({
      prisma,
      redis,
      lifecycleService,
      telemetryAggregator,
      webhookSigningSecret: resolveWebhookSigningSecret(baseEnv),
      webhookBaseBackoffMs: 20,
    });
    const stateMachine = createCanaryStateMachine({
      prisma,
      redis,
      telemetryAggregator,
      onSloBreach: (ctx) =>
        rollbackEngine
          .executeRollback({
            projectId: ctx.projectId,
            triggerType: 'AUTO_SLO_BREACH',
            breachResult: ctx.evaluation,
            ...(apiUrlRef.webhookUrl !== undefined ? { webhookUrl: apiUrlRef.webhookUrl } : {}),
          })
          .then(() => undefined),
    });
    const watchdog = createCanaryWatchdog({ prisma, stateMachine, redis, intervalMs: 500 });

    const app = await buildApp({
      env: baseEnv,
      prisma,
      redis,
      allowedBuildRoots: [repoRoot],
      telemetryAggregator,
      canaryStateMachine: stateMachine,
      rollbackEngine,
      mockWebhookStore,
      loadGenerator,
      checkDatabase: () => Promise.resolve({ ok: true, latencyMs: 1 }),
      checkRedis: () => Promise.resolve({ ok: true, latencyMs: 1 }),
    });

    const wsBroadcaster = attachTelemetryWsBroadcaster({
      httpServer: app.server,
      aggregator: telemetryAggregator,
      jwtService: createJwtService(baseEnv),
      redis,
      broadcastIntervalMs: 500,
      heartbeatIntervalMs: 10_000,
    });

    await app.listen({ host: '127.0.0.1', port: 0 });
    const apiAddr = app.server.address() as AddressInfo;
    const apiUrl = `http://127.0.0.1:${String(apiAddr.port)}`;
    apiUrlRef.webhookUrl = `${apiUrl}${MOCK_WEBHOOK_PATH}`;

    dockerStatsPoller.start();
    watchdog.start();

    try {
      // 3. Authenticate via POST /api/v1/auth/login
      const loginRes = await fetch(`${apiUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: adminEmail, password: adminPassword }),
      });
      expect(loginRes.status).toBe(200);
      const loginPayload = unwrapData(await loginRes.json()) as {
        tokens: { accessToken: string };
      };
      const accessToken = loginPayload.tokens.accessToken;
      const authHeaders = {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      };

      // 4. Create project + canary.yaml
      const createProjRes = await fetch(`${apiUrl}/api/v1/projects`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          name: `CP2 E2E ${suffix}`,
          slug: projectSlug,
          containerPort: 3000,
          healthcheckPath: '/health',
        }),
      });
      expect(createProjRes.status).toBe(201);
      const projectJson = unwrapData(await createProjRes.json()) as {
        project?: { id: string; slug: string };
        id?: string;
        slug?: string;
      };
      const project = projectJson.project ?? (projectJson as { id: string; slug: string });
      projectId = project.id;

      const canaryYaml = [
        'apiVersion: canaryforge.io/v1',
        'service:',
        `  name: ${projectSlug}`,
        '  port: 3000',
        '  dockerfile: Dockerfile',
        '  context: apps/demo-service',
        'healthcheck:',
        '  path: /health',
        '  intervalSeconds: 1',
        '  timeoutSeconds: 2',
        '  retries: 10',
        'rollout:',
        '  steps:',
        '    - weight: 10',
        '      holdSeconds: 60',
        '    - weight: 100',
        '      holdSeconds: 60',
        '  autoPromote: true',
        '  autoRollback: true',
        'slo:',
        '  maxErrorRatePct: 5',
        '  maxErrorRateDeltaPct: 2',
        '  maxP95LatencyMs: 500',
        '  maxP95LatencyRatio: 2.5',
        '  minSampleRequests: 5',
        '  consecutiveBreaches: 1',
      ].join('\n');

      const putConfigRes = await fetch(`${apiUrl}/api/v1/projects/${projectId}/canary-config`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ yaml: canaryYaml }),
      });
      expect(putConfigRes.status).toBe(200);

      // 5. Create, build, and start v1 & v2 demo-service containers
      const createAndStart = async (version: string, track: 'V1' | 'V2') => {
        const createRelRes = await fetch(`${apiUrl}/api/v1/projects/${project.id}/releases`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            version,
            track,
            dockerfilePath: 'Dockerfile',
            buildContext: 'apps/demo-service',
          }),
        });
        expect(createRelRes.status).toBe(201);
        const relJson = unwrapData(await createRelRes.json()) as {
          release?: { id: string };
          id?: string;
        };
        const rel = relJson.release ?? (relJson as { id: string });

        const buildRes = await fetch(
          `${apiUrl}/api/v1/projects/${project.id}/releases/${rel.id}/build`,
          {
            method: 'POST',
            headers: { authorization: `Bearer ${accessToken}` },
          },
        );
        expect(buildRes.status).toBe(202);

        await waitForCondition(
          async () => {
            const row = await prisma.release.findUnique({
              where: { id: rel.id },
              select: { status: true, errorMessage: true },
            });
            if (row?.status === ReleaseStatus.FAILED) {
              throw new Error(`Release ${version} build failed: ${row.errorMessage ?? 'unknown'}`);
            }
            return row?.status === ReleaseStatus.BUILT;
          },
          60_000,
          `release ${version} image build`,
          300,
        );

        const startRes = await fetch(
          `${apiUrl}/api/v1/projects/${project.id}/releases/${rel.id}/start`,
          {
            method: 'POST',
            headers: { authorization: `Bearer ${accessToken}` },
          },
        );
        expect(startRes.status).toBe(200);
        const startedJson = unwrapData(await startRes.json()) as {
          containerId?: string;
          container?: { containerId?: string };
        };
        const startedId = startedJson.containerId ?? startedJson.container?.containerId;
        if (startedId !== undefined) {
          containerIdsToRemove.push(startedId);
        }
        return rel.id;
      };

      await createAndStart('v1', 'V1');
      const v2ReleaseId = await createAndStart('v2', 'V2');

      // 6. Start Canary Rollout (90% v1 / 10% v2)
      const startCanaryRes = await fetch(`${apiUrl}/api/v1/projects/${projectId}/canary/start`, {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}` },
      });
      expect(startCanaryRes.status).toBe(200);

      await waitForCondition(
        async () => {
          const raw = await redis.hget(PROXY_ROUTES_HASH_KEY, projectSlug!);
          if (raw === null) {
            return false;
          }
          const parsed = proxyRoutingConfigSchema.parse(JSON.parse(raw));
          return parsed.stableWeight === 90 && parsed.canaryWeight === 10;
        },
        5_000,
        '90/10 route synced to Redis',
        100,
      );

      // 7. Inject v2 chaos (100% 500 errorRate) via simulator API
      const chaosRes = await fetch(`${apiUrl}/api/v1/projects/${projectId}/simulator/chaos`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          version: 'v2',
          errorRate: 1,
          latencyMs: 0,
          memoryMb: 0,
          failHealth: false,
        }),
      });
      expect(chaosRes.status).toBe(200);

      // 8. Start built-in Load Generator targeting live apps/proxy
      const loadRes = await fetch(`${apiUrl}/api/v1/projects/${projectId}/simulator/load/start`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          targetBaseUrl: proxyUrl,
          path: '/api/work',
          durationSeconds: 20,
          rps: 60,
          concurrency: 10,
          forceVersion: 'auto',
        }),
      });
      expect(loadRes.status).toBe(200);

      // 9. Wait for SLO Watchdog to auto-rollback, quarantine v2, persist Incident, and send signed webhook
      await waitForCondition(
        async () => {
          const incidents = await prisma.incident.findMany({ where: { projectId: project.id } });
          return incidents.some((i) => i.webhookDelivered);
        },
        25_000,
        'AUTO_SLO_BREACH rollback + incident + webhook delivery',
        250,
      );

      // Stop load burst cleanly
      await fetch(`${apiUrl}/api/v1/projects/${projectId}/simulator/load/stop`, {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}` },
      });

      // Assertions
      const routeRaw = await redis.hget(PROXY_ROUTES_HASH_KEY, projectSlug);
      expect(routeRaw).not.toBeNull();
      const finalRoute = proxyRoutingConfigSchema.parse(JSON.parse(routeRaw!));
      expect(finalRoute.stableWeight).toBe(100);
      expect(finalRoute.canaryWeight).toBe(0);

      const v2After = await prisma.release.findUnique({ where: { id: v2ReleaseId } });
      expect(v2After?.status).toBe(ReleaseStatus.QUARANTINED);

      const incidents = await prisma.incident.findMany({ where: { projectId: project.id } });
      expect(incidents.length).toBeGreaterThanOrEqual(1);
      const incident = incidents[0]!;
      expect(incident.triggerReason).toBe('ERROR_RATE_SLO');
      expect(
        (incident.metricsSnapshot as { trafficCutoverMs: number }).trafficCutoverMs,
      ).toBeLessThan(1_000);

      const deliveriesRes = await fetch(`${apiUrl}${MOCK_WEBHOOK_PATH}/deliveries`, {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      expect(deliveriesRes.status).toBe(200);
      const deliveries = unwrapData(await deliveriesRes.json()) as {
        signature: string | null;
        payload: { incidentId: string };
      }[];
      expect(deliveries.some((d) => d.payload.incidentId === incident.id)).toBe(true);
      expect(deliveries[0]?.signature).toMatch(/^sha256=[a-f0-9]{64}$/);

      // Live proxy must now route cleanly to healthy v1 (200 OK)
      await waitForCondition(
        async () => {
          const res = await fetch(`${proxyUrl}/p/${projectSlug!}/api/work`, {
            signal: AbortSignal.timeout(2_000),
          });
          return res.status === 200 && res.headers.get('x-canary-version') === 'v1';
        },
        5_000,
        'post-rollback proxy serving 100% v1',
        100,
      );
    } finally {
      await watchdog.stop();
      loadGenerator.stopAllLoadGenerators();
      await wsBroadcaster.close();
      await dockerStatsPoller.stop();
      await app.close();
    }
  }, 120_000);
});
