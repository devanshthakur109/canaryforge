import { parseDotEnv, parseEnv, proxyRoutingConfigSchema } from '@canaryforge/shared';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { resolveWebhookSigningSecret } from './secrets/crypto.js';
import { createMockWebhookStore, MOCK_WEBHOOK_PATH } from './canary/mock-webhook.js';
import { createJwtService } from './auth/jwt.js';
import {
  computeWebhookSignature,
  createRollbackEngine,
  type RollbackExecutionResult,
} from './canary/rollback-engine.js';
import { createCanaryStateMachine } from './canary/state-machine.js';
import { createCanaryWatchdog } from './canary/watchdog.js';
import {
  AuditAction,
  CanaryState,
  disconnectDatabase,
  getPrismaClient,
  IncidentTriggerReason,
  ReleaseStatus,
  ReleaseTrack,
} from './db/prisma.js';
import { connectRedis, createRedisClient, disconnectRedis } from './db/redis.js';
import { acquireRedisLock } from './db/redis-lock.js';
import { PROXY_ROUTES_HASH_KEY } from './proxy-sync/publisher.js';
import { createTelemetryAggregator, PROXY_TELEMETRY_HASH_KEY } from './telemetry/aggregator.js';
import type { DockerStatsPollerInstance } from './telemetry/docker-stats.js';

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

const SIGNING_SECRET = 'test-rollback-secrets-master-key-at-least-32-chars';

function buildTestEnv() {
  return parseEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL:
      process.env['DATABASE_URL'] ??
      'postgresql://canaryforge:canaryforge_local_dev@127.0.0.1:5432/canaryforge',
    REDIS_URL: process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379',
    JWT_ACCESS_SECRET: 'test-rollback-access-secret-key-at-least-32-chars',
    JWT_REFRESH_SECRET: 'test-rollback-refresh-secret-key-at-least-32-chars',
    SECRETS_MASTER_KEY: SIGNING_SECRET,
  });
}

function createEmptyStatsPoller(): DockerStatsPollerInstance {
  return {
    start: () => undefined,
    stop: () => Promise.resolve(),
    pollOnce: () => Promise.resolve([]),
    getProjectContainerStats: () => ({ v1: null, v2: null }),
    getAllContainerStats: () => [],
  };
}

function startWebhookTarget(
  handler: (attempt: number, body: string, headers: http.IncomingHttpHeaders) => number,
): Promise<{
  readonly url: string;
  readonly getAttemptCount: () => number;
  readonly getLastBody: () => string;
  readonly getLastSignature: () => string | undefined;
  readonly close: () => Promise<void>;
}> {
  let attemptCount = 0;
  let lastBody = '';
  let lastSignature: string | undefined;

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      req.on('end', () => {
        attemptCount += 1;
        lastBody = Buffer.concat(chunks).toString('utf8');
        const sig = req.headers['x-canaryforge-signature'];
        lastSignature = typeof sig === 'string' ? sig : undefined;
        const status = handler(attemptCount, lastBody, req.headers);
        res.statusCode = status;
        res.end(status >= 200 && status < 300 ? 'ok' : 'fail');
      });
    });
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      const addr = server.address() as AddressInfo;
      const close = async (): Promise<void> => {
        server.closeAllConnections();
        await new Promise<void>((res, rej) => {
          server.close((err) => {
            if (err) {
              rej(err);
            } else {
              res();
            }
          });
        });
      };
      resolve({
        url: `http://127.0.0.1:${String(addr.port)}/hook`,
        getAttemptCount: () => attemptCount,
        getLastBody: () => lastBody,
        getLastSignature: () => lastSignature,
        close,
      });
    });
  });
}

describe('Sub-Second Auto-Rollback, v2 Quarantine & Incident Post-Mortem (apps/api/src/canary)', () => {
  const env = buildTestEnv();
  const prisma = getPrismaClient();
  const jwtService = createJwtService(env);
  const redis = createRedisClient({
    redisUrl: env.REDIS_URL,
    ...(env.REDIS_PASSWORD !== undefined ? { password: env.REDIS_PASSWORD } : {}),
  });

  const createdProjectIds: string[] = [];
  const createdSlugs: string[] = [];
  const createdUserIds: string[] = [];

  afterEach(async () => {
    for (const slug of createdSlugs.splice(0)) {
      await redis.hdel(PROXY_ROUTES_HASH_KEY, slug);
      await redis.hdel(PROXY_TELEMETRY_HASH_KEY, slug);
    }
    for (const projectId of createdProjectIds.splice(0)) {
      await prisma.auditLog.deleteMany({ where: { resourceId: projectId } });
      await prisma.incident.deleteMany({ where: { projectId } });
      await prisma.project.deleteMany({ where: { id: projectId } });
    }
    for (const userId of createdUserIds.splice(0)) {
      await prisma.user.deleteMany({ where: { id: userId } });
    }
  });

  afterAll(async () => {
    await disconnectRedis(redis);
    await disconnectDatabase(prisma);
  });

  async function seedFixture() {
    const suffix = randomUUID().slice(0, 8);
    const slug = `rb-test-${suffix}`;
    const admin = await prisma.user.create({
      data: {
        email: `rb-admin-${suffix}@canaryforge.local`,
        name: 'Rollback Admin',
        passwordHash: 'test-hash',
        role: 'ADMIN',
      },
    });
    const viewer = await prisma.user.create({
      data: {
        email: `rb-viewer-${suffix}@canaryforge.local`,
        name: 'Rollback Viewer',
        passwordHash: 'test-hash',
        role: 'VIEWER',
      },
    });
    createdUserIds.push(admin.id, viewer.id);

    const project = await prisma.project.create({
      data: {
        name: `Rollback Test ${suffix}`,
        slug,
        containerPort: 3000,
      },
    });
    createdProjectIds.push(project.id);
    createdSlugs.push(slug);

    const v1 = await prisma.release.create({
      data: {
        projectId: project.id,
        version: 'v1.0.0',
        track: ReleaseTrack.V1,
        status: ReleaseStatus.HEALTHY,
        hostPort: 45101,
        internalUrl: 'http://127.0.0.1:45101',
        createdById: admin.id,
        startedAt: new Date(),
      },
    });
    const v2 = await prisma.release.create({
      data: {
        projectId: project.id,
        version: 'v2.0.0',
        track: ReleaseTrack.V2,
        status: ReleaseStatus.CANARY,
        hostPort: 45102,
        internalUrl: 'http://127.0.0.1:45102',
        createdById: admin.id,
        startedAt: new Date(),
      },
    });
    await prisma.project.update({
      where: { id: project.id },
      data: { activeStableReleaseId: v1.id, activeCanaryReleaseId: v2.id },
    });

    const adminToken = (
      await jwtService.signAccessToken({ userId: admin.id, email: admin.email, role: 'ADMIN' })
    ).token;
    const viewerToken = (
      await jwtService.signAccessToken({ userId: viewer.id, email: viewer.email, role: 'VIEWER' })
    ).token;

    return { projectId: project.id, slug, v1, v2, admin, viewer, adminToken, viewerToken };
  }

  async function seedBreachingTelemetry(slug: string): Promise<void> {
    await redis.hset(
      PROXY_TELEMETRY_HASH_KEY,
      slug,
      JSON.stringify({
        projectSlug: slug,
        timestamp: new Date().toISOString(),
        windowSeconds: 60,
        v1: {
          version: 'v1',
          totalRequests: 200,
          rps: 20,
          error4xxCount: 0,
          error5xxCount: 0,
          error4xxPct: 0,
          error5xxPct: 0,
          p50Ms: 12,
          p95Ms: 40,
          p99Ms: 65,
          windowSeconds: 60,
        },
        v2: {
          version: 'v2',
          totalRequests: 40,
          rps: 8,
          error4xxCount: 0,
          error5xxCount: 10,
          error4xxPct: 0,
          error5xxPct: 25,
          p50Ms: 25,
          p95Ms: 110,
          p99Ms: 200,
          windowSeconds: 60,
        },
      }),
    );
  }

  it('executes AUTO_SLO_BREACH rollback in <1000ms, quarantines v2, persists Incident, and sends signed mock webhook', async () => {
    await connectRedis(redis);
    const fixture = await seedFixture();
    const mockWebhookStore = createMockWebhookStore(50);
    const telemetryAggregator = createTelemetryAggregator({
      redis,
      dockerStatsPoller: createEmptyStatsPoller(),
    });

    const app = await buildApp({
      env,
      prisma,
      redis,
      telemetryAggregator,
      mockWebhookStore,
      checkDatabase: () => Promise.resolve({ ok: true, latencyMs: 1 }),
      checkRedis: () => Promise.resolve({ ok: true, latencyMs: 1 }),
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address() as AddressInfo;
    const localWebhookUrl = `http://127.0.0.1:${String(addr.port)}${MOCK_WEBHOOK_PATH}`;

    const rollbackEngine = createRollbackEngine({
      prisma,
      redis,
      telemetryAggregator,
      defaultWebhookUrl: localWebhookUrl,
      webhookSigningSecret: resolveWebhookSigningSecret(env),
      webhookBaseBackoffMs: 20,
    });
    const stateMachine = createCanaryStateMachine({
      prisma,
      redis,
      telemetryAggregator,
      onSloBreach: (ctx) => rollbackEngine.handleSloBreach(ctx),
    });
    const watchdog = createCanaryWatchdog({ prisma, stateMachine, intervalMs: 60_000 });

    try {
      await stateMachine.startCanaryRollout(fixture.projectId, fixture.admin.id);
      await seedBreachingTelemetry(fixture.slug);

      await watchdog.tick();

      // Redis proxy cutover must be 100% v1 / 0% v2
      const routeRaw = await redis.hget(PROXY_ROUTES_HASH_KEY, fixture.slug);
      expect(routeRaw).not.toBeNull();
      const routeCfg = proxyRoutingConfigSchema.parse(JSON.parse(routeRaw!));
      expect(routeCfg.stableWeight).toBe(100);
      expect(routeCfg.canaryWeight).toBe(0);

      // DB TrafficRule & quarantined v2 release
      const rule = await prisma.trafficRule.findUnique({ where: { projectId: fixture.projectId } });
      expect(rule?.canaryState).toBe(CanaryState.ROLLED_BACK);
      const v2After = await prisma.release.findUnique({ where: { id: fixture.v2.id } });
      expect(v2After?.status).toBe(ReleaseStatus.QUARANTINED);

      // Persisted Incident + timeline + trafficCutoverMs < 1000
      const incidents = await prisma.incident.findMany({ where: { projectId: fixture.projectId } });
      expect(incidents).toHaveLength(1);
      const incident = incidents[0]!;
      expect(incident.triggerReason).toBe(IncidentTriggerReason.ERROR_RATE_SLO);
      expect(incident.webhookDelivered).toBe(true);
      expect(incident.webhookAttempts).toBe(1);
      const snapshot = incident.metricsSnapshot as { trafficCutoverMs: number };
      expect(snapshot.trafficCutoverMs).toBeLessThan(1_000);
      const phases = (incident.timeline as { phase: string }[]).map((e) => e.phase);
      expect(phases).toEqual([
        'DETECTED',
        'ROLLBACK_INITIATED',
        'TRAFFIC_SHIFTED',
        'CANARY_QUARANTINED',
        'WEBHOOK_DISPATCHED',
      ]);

      // Audit log persisted
      const auditCount = await prisma.auditLog.count({
        where: { resourceId: fixture.projectId, action: AuditAction.EMERGENCY_ROLLBACK },
      });
      expect(auditCount).toBe(1);

      // Local mock webhook receiver captured signed delivery
      const deliveriesRes = await app.inject({
        method: 'GET',
        url: `${MOCK_WEBHOOK_PATH}/deliveries`,
        headers: { Authorization: `Bearer ${fixture.viewerToken}` },
      });
      expect(deliveriesRes.statusCode).toBe(200);
      const deliveries = (
        JSON.parse(deliveriesRes.body) as {
          data: { signature: string | null; payload: { incidentId: string } }[];
        }
      ).data;
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]?.payload.incidentId).toBe(incident.id);
      expect(deliveries[0]?.signature).toMatch(/^sha256=[a-f0-9]{64}$/);

      // Clear buffer endpoint (ADMIN/DEV only)
      const viewerClear = await app.inject({
        method: 'DELETE',
        url: `${MOCK_WEBHOOK_PATH}/deliveries`,
        headers: { Authorization: `Bearer ${fixture.viewerToken}` },
      });
      expect(viewerClear.statusCode).toBe(403);
      const adminClear = await app.inject({
        method: 'DELETE',
        url: `${MOCK_WEBHOOK_PATH}/deliveries`,
        headers: { Authorization: `Bearer ${fixture.adminToken}` },
      });
      expect(adminClear.statusCode).toBe(200);
      expect(mockWebhookStore.size()).toBe(0);

      await watchdog.stop();
    } finally {
      await app.close();
    }
  });

  it('retries transient webhook 500s and survives permanently failing webhooks without reverting rollback', async () => {
    await connectRedis(redis);
    const flakyHook = await startWebhookTarget((attempt) => (attempt === 1 ? 500 : 200));
    const deadHook = await startWebhookTarget(() => 500);

    try {
      // Transient 500 -> succeeds on attempt 2 with valid HMAC signature
      const f1 = await seedFixture();
      const engine = createRollbackEngine({
        prisma,
        redis,
        webhookSigningSecret: SIGNING_SECRET,
        webhookMaxAttempts: 3,
        webhookBaseBackoffMs: 15,
      });

      const res1 = await engine.executeRollback({
        projectId: f1.projectId,
        triggerType: 'MANUAL_EMERGENCY',
        actorUserId: f1.admin.id,
        webhookUrl: flakyHook.url,
      });
      expect(res1.webhookDelivered).toBe(true);
      expect(res1.webhookAttempts).toBe(2);
      expect(flakyHook.getAttemptCount()).toBe(2);
      expect(flakyHook.getLastSignature()).toBe(
        computeWebhookSignature(SIGNING_SECRET, flakyHook.getLastBody()),
      );

      // Permanently failing 500 -> bounded 3 attempts, rollback & incident still succeed
      const f2 = await seedFixture();
      const res2 = await engine.executeRollback({
        projectId: f2.projectId,
        triggerType: 'MANUAL_EMERGENCY',
        actorUserId: f2.admin.id,
        webhookUrl: deadHook.url,
      });
      expect(res2.webhookDelivered).toBe(false);
      expect(res2.webhookAttempts).toBe(3);
      expect(deadHook.getAttemptCount()).toBe(3);
      expect(res2.incident.webhookDelivered).toBe(false);
      const v2After = await prisma.release.findUnique({ where: { id: f2.v2.id } });
      expect(v2After?.status).toBe(ReleaseStatus.QUARANTINED);
      const ruleAfter = await prisma.trafficRule.findUnique({ where: { projectId: f2.projectId } });
      expect(ruleAfter?.stableWeight).toBe(100);
      expect(ruleAfter?.canaryWeight).toBe(0);
    } finally {
      await flakyHook.close();
      await deadHook.close();
    }
  });

  it('supports 1-click POST .../canary/rollback, incident reads, and enforces RBAC', async () => {
    await connectRedis(redis);
    const fixture = await seedFixture();
    const mockWebhookStore = createMockWebhookStore(10);
    const telemetryAggregator = createTelemetryAggregator({
      redis,
      dockerStatsPoller: createEmptyStatsPoller(),
    });
    const rollbackEngine = createRollbackEngine({
      prisma,
      redis,
      telemetryAggregator,
      webhookSigningSecret: SIGNING_SECRET,
      webhookBaseBackoffMs: 10,
    });
    const stateMachine = createCanaryStateMachine({
      prisma,
      redis,
      telemetryAggregator,
      onSloBreach: (ctx) => rollbackEngine.handleSloBreach(ctx),
    });

    const app = await buildApp({
      env,
      prisma,
      redis,
      telemetryAggregator,
      canaryStateMachine: stateMachine,
      rollbackEngine,
      mockWebhookStore,
      checkDatabase: () => Promise.resolve({ ok: true, latencyMs: 1 }),
      checkRedis: () => Promise.resolve({ ok: true, latencyMs: 1 }),
    });

    try {
      const unauth = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${fixture.projectId}/canary/rollback`,
      });
      expect(unauth.statusCode).toBe(401);

      const viewerRb = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${fixture.projectId}/canary/rollback`,
        headers: { Authorization: `Bearer ${fixture.viewerToken}` },
      });
      expect(viewerRb.statusCode).toBe(403);

      const rbRes = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${fixture.projectId}/canary/rollback`,
        headers: { Authorization: `Bearer ${fixture.adminToken}` },
        payload: { reason: 'Operator abort during smoke test' },
      });
      expect(rbRes.statusCode).toBe(200);
      const rbBody = JSON.parse(rbRes.body) as { data: RollbackExecutionResult };
      const incidentId = rbBody.data.incident.id;
      expect(rbBody.data.incident.triggerReason).toBe(IncidentTriggerReason.MANUAL_EMERGENCY);

      const listRes = await app.inject({
        method: 'GET',
        url: `/api/v1/projects/${fixture.projectId}/incidents`,
        headers: { Authorization: `Bearer ${fixture.viewerToken}` },
      });
      expect(listRes.statusCode).toBe(200);
      const listBody = JSON.parse(listRes.body) as { data: { id: string }[] };
      expect(listBody.data.map((i) => i.id)).toContain(incidentId);

      const detailRes = await app.inject({
        method: 'GET',
        url: `/api/v1/projects/${fixture.projectId}/incidents/${incidentId}`,
        headers: { Authorization: `Bearer ${fixture.viewerToken}` },
      });
      expect(detailRes.statusCode).toBe(200);
      const detailBody = JSON.parse(detailRes.body) as {
        data: { id: string; summary: string; timeline: { phase: string }[] };
      };
      expect(detailBody.data.id).toBe(incidentId);
      expect(detailBody.data.summary).toBe('Operator abort during smoke test');
      expect(detailBody.data.timeline.length).toBeGreaterThanOrEqual(4);
    } finally {
      await app.close();
    }
  });

  it('coalesces concurrent rollbacks, enforces Redis lock ownership, and honestly records proxy sync failures', async () => {
    await connectRedis(redis);

    // Distributed lock safety: stale/different holder cannot delete active lock
    const lockKey = `canaryforge:test:lock:${randomUUID().slice(0, 8)}`;
    const firstLock = await acquireRedisLock(redis, lockKey, 5_000);
    const secondLock = await acquireRedisLock(redis, lockKey, 5_000);
    expect(firstLock.acquired).toBe(true);
    expect(secondLock.acquired).toBe(false);
    await secondLock.release();
    expect(await redis.get(lockKey)).toBe(firstLock.token);
    await firstLock.release();
    expect(await redis.get(lockKey)).toBeNull();

    // Concurrent executeRollback calls create only 1 Incident and 1 webhook delivery
    const hook = await startWebhookTarget(() => 200);
    try {
      const f1 = await seedFixture();
      const engine = createRollbackEngine({
        prisma,
        redis,
        webhookSigningSecret: SIGNING_SECRET,
        webhookBaseBackoffMs: 10,
      });

      const [r1, r2] = await Promise.all([
        engine.executeRollback({
          projectId: f1.projectId,
          triggerType: 'AUTO_SLO_BREACH',
          webhookUrl: hook.url,
        }),
        engine.executeRollback({
          projectId: f1.projectId,
          triggerType: 'AUTO_SLO_BREACH',
          webhookUrl: hook.url,
        }),
      ]);

      expect(r1.incident.id).toBe(r2.incident.id);
      expect(r1.proxySynced).toBe(true);
      expect(hook.getAttemptCount()).toBe(1);
      expect(await prisma.incident.count({ where: { projectId: f1.projectId } })).toBe(1);

      // Failed Redis proxy sync retries once and records proxySynced: false honestly
      const f2 = await seedFixture();
      let syncAttempts = 0;
      const failingSyncEngine = createRollbackEngine({
        prisma,
        redis,
        webhookSigningSecret: SIGNING_SECRET,
        webhookBaseBackoffMs: 10,
        syncRouteFn: () => {
          syncAttempts += 1;
          return Promise.resolve({
            ok: false,
            action: 'ERROR',
            projectId: f2.projectId,
            error: 'Redis connection refused',
          });
        },
      });

      const res = await failingSyncEngine.executeRollback({
        projectId: f2.projectId,
        triggerType: 'MANUAL_EMERGENCY',
        actorUserId: f2.admin.id,
        webhookUrl: hook.url,
      });
      expect(syncAttempts).toBe(2);
      expect(res.proxySynced).toBe(false);
      expect(res.proxySyncError).toBe('Redis connection refused');
      const snapshot = res.incident.metricsSnapshot as {
        proxySynced?: boolean;
        proxySyncError?: string;
      };
      expect(snapshot.proxySynced).toBe(false);
      expect(snapshot.proxySyncError).toBe('Redis connection refused');
      const phases = (res.incident.timeline as { phase: string }[]).map((e) => e.phase);
      expect(phases).toContain('PROXY_SYNC_FAILED');
      expect(phases).not.toContain('TRAFFIC_SHIFTED');

      // Manual emergency rollback during an active rollback must reject with 409 (never silently coalesce)
      const f3 = await seedFixture();
      let resolveFetchStarted!: () => void;
      const fetchStarted = new Promise<void>((res) => {
        resolveFetchStarted = res;
      });
      let resolveSlowHook!: () => void;
      const slowHookGate = new Promise<void>((res) => {
        resolveSlowHook = res;
      });
      const slowHook = await startWebhookTarget(() => 200);
      try {
        const delayedEngine = createRollbackEngine({
          prisma,
          redis,
          webhookSigningSecret: SIGNING_SECRET,
          webhookBaseBackoffMs: 10,
          fetchImpl: async () => {
            resolveFetchStarted();
            await slowHookGate;
            return new Response('ok', { status: 200 });
          },
        });
        const firstAuto = delayedEngine.executeRollback({
          projectId: f3.projectId,
          triggerType: 'AUTO_SLO_BREACH',
          webhookUrl: slowHook.url,
        });
        await fetchStarted;
        await expect(
          delayedEngine.executeRollback({
            projectId: f3.projectId,
            triggerType: 'MANUAL_EMERGENCY',
            actorUserId: f3.admin.id,
            webhookUrl: slowHook.url,
          }),
        ).rejects.toMatchObject({ statusCode: 409 });
        resolveSlowHook();
        await firstAuto;
      } finally {
        resolveSlowHook();
        await slowHook.close();
      }
    } finally {
      await hook.close();
    }
  });
});
