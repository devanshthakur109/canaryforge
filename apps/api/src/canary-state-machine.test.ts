import { parseDotEnv, parseEnv, proxyRoutingConfigSchema } from '@canaryforge/shared';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createJwtService } from './auth/jwt.js';
import { evaluateCanarySlo } from './canary/slo-evaluator.js';
import { BREACH_STREAK_KEY_PREFIX, createCanaryStateMachine } from './canary/state-machine.js';
import { createCanaryWatchdog } from './canary/watchdog.js';
import {
  AuditAction,
  CanaryState,
  disconnectDatabase,
  getPrismaClient,
  ReleaseStatus,
  ReleaseTrack,
} from './db/prisma.js';
import { connectRedis, createRedisClient, disconnectRedis } from './db/redis.js';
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

function buildTestEnv() {
  return parseEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL:
      process.env['DATABASE_URL'] ??
      'postgresql://canaryforge:canaryforge_local_dev@127.0.0.1:5432/canaryforge',
    REDIS_URL: process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379',
    JWT_ACCESS_SECRET: 'test-canary-access-secret-key-at-least-32-chars',
    JWT_REFRESH_SECRET: 'test-canary-refresh-secret-key-at-least-32-chars',
    SECRETS_MASTER_KEY: 'test-canary-secrets-master-key-at-least-32-chars',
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

describe('Autonomous Canary State Machine & SLO Watchdog (apps/api/src/canary)', () => {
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

  const testTelemetryHashKey = `canaryforge:test:telemetry:${randomUUID().slice(0, 8)}`;
  const testStreakPrefix = `canaryforge:test:breach-streak:${randomUUID().slice(0, 8)}:`;

  afterEach(async () => {
    for (const slug of createdSlugs.splice(0)) {
      await redis.hdel(PROXY_ROUTES_HASH_KEY, slug);
      await redis.hdel(PROXY_TELEMETRY_HASH_KEY, slug);
      await redis.hdel(testTelemetryHashKey, slug);
    }
    for (const projectId of createdProjectIds.splice(0)) {
      await redis.del(`${BREACH_STREAK_KEY_PREFIX}${projectId}`);
      await redis.del(`${testStreakPrefix}${projectId}`);
      await prisma.auditLog.deleteMany({ where: { resourceId: projectId } });
      await prisma.project.deleteMany({ where: { id: projectId } });
    }
    for (const userId of createdUserIds.splice(0)) {
      await prisma.user.deleteMany({ where: { id: userId } });
    }
  });

  afterAll(async () => {
    await redis.del(testTelemetryHashKey).catch(() => undefined);
    await disconnectRedis(redis);
    await disconnectDatabase(prisma);
  });

  async function seedCanaryFixture(options?: {
    readonly holdSeconds?: number;
    readonly consecutiveBreaches?: number;
    readonly autoRollback?: boolean;
  }) {
    const suffix = randomUUID().slice(0, 8);
    const slug = `canary-sm-${suffix}`;
    const admin = await prisma.user.create({
      data: {
        email: `canary-admin-${suffix}@canaryforge.local`,
        name: 'Canary Admin',
        passwordHash: 'test-hash',
        role: 'ADMIN',
      },
    });
    const viewer = await prisma.user.create({
      data: {
        email: `canary-viewer-${suffix}@canaryforge.local`,
        name: 'Canary Viewer',
        passwordHash: 'test-hash',
        role: 'VIEWER',
      },
    });
    createdUserIds.push(admin.id, viewer.id);

    const holdSeconds = options?.holdSeconds ?? 30;
    const consecutiveBreaches = options?.consecutiveBreaches ?? 2;
    const autoRollback = options?.autoRollback ?? true;
    const project = await prisma.project.create({
      data: {
        name: `Canary SM ${suffix}`,
        slug,
        containerPort: 3000,
        canaryConfigJson: {
          apiVersion: 'canaryforge.io/v1',
          service: { name: slug, port: 3000 },
          rollout: {
            steps: [
              { weight: 10, holdSeconds },
              { weight: 25, holdSeconds },
              { weight: 50, holdSeconds },
              { weight: 100, holdSeconds },
            ],
            autoPromote: true,
            autoRollback,
          },
          slo: {
            maxErrorRatePct: 5,
            maxErrorRateDeltaPct: 2,
            maxP95LatencyMs: 500,
            maxP95LatencyRatio: 2.5,
            minSampleRequests: 10,
            consecutiveBreaches,
          },
        },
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
        hostPort: 44101,
        internalUrl: 'http://127.0.0.1:44101',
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
        hostPort: 44102,
        internalUrl: 'http://127.0.0.1:44102',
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

    return { projectId: project.id, slug, admin, viewer, adminToken, viewerToken };
  }

  async function seedTelemetry(
    slug: string,
    v1: { totalRequests: number; error5xxPct: number; p95Ms: number },
    v2: { totalRequests: number; error5xxPct: number; p95Ms: number },
  ): Promise<void> {
    await redis.hset(
      testTelemetryHashKey,
      slug,
      JSON.stringify({
        projectSlug: slug,
        timestamp: new Date().toISOString(),
        windowSeconds: 60,
        v1: {
          version: 'v1',
          totalRequests: v1.totalRequests,
          rps: 10,
          error4xxCount: 0,
          error5xxCount: Math.round((v1.totalRequests * v1.error5xxPct) / 100),
          error4xxPct: 0,
          error5xxPct: v1.error5xxPct,
          p50Ms: 20,
          p95Ms: v1.p95Ms,
          p99Ms: v1.p95Ms + 10,
          windowSeconds: 60,
        },
        v2: {
          version: 'v2',
          totalRequests: v2.totalRequests,
          rps: 5,
          error4xxCount: 0,
          error5xxCount: Math.round((v2.totalRequests * v2.error5xxPct) / 100),
          error4xxPct: 0,
          error5xxPct: v2.error5xxPct,
          p50Ms: 25,
          p95Ms: v2.p95Ms,
          p99Ms: v2.p95Ms + 15,
          windowSeconds: 60,
        },
      }),
    );
  }

  it('evaluates SLO thresholds, minSampleRequests guard, and absolute/relative breaches accurately', () => {
    const healthy = evaluateCanarySlo({
      v1: { totalRequests: 100, error5xxRatePct: 0.5, p95LatencyMs: 80 },
      v2: { totalRequests: 50, error5xxRatePct: 1.0, p95LatencyMs: 120 },
    });
    expect(healthy.healthy).toBe(true);
    expect(healthy.breached).toBe(false);
    expect(healthy.reasonCode).toBeUndefined();

    // Below minSampleRequests -> never triggers premature rollback
    const guarded = evaluateCanarySlo({
      v1: { totalRequests: 100, error5xxRatePct: 0, p95LatencyMs: 50 },
      v2: { totalRequests: 9, error5xxRatePct: 100, p95LatencyMs: 5000 },
      thresholds: { minSampleRequests: 10 },
    });
    expect(guarded.healthy).toBe(true);
    expect(guarded.breached).toBe(false);

    const absErr = evaluateCanarySlo({
      v1: { totalRequests: 100, error5xxRatePct: 4, p95LatencyMs: 100 },
      v2: { totalRequests: 20, error5xxRatePct: 5.5, p95LatencyMs: 100 },
    });
    expect(absErr.breached).toBe(true);
    expect(absErr.reasonCode).toBe('ERROR_RATE_EXCEEDED');

    const relErr = evaluateCanarySlo({
      v1: { totalRequests: 100, error5xxRatePct: 0.2, p95LatencyMs: 100 },
      v2: { totalRequests: 20, error5xxRatePct: 3.0, p95LatencyMs: 100 },
    });
    expect(relErr.breached).toBe(true);
    expect(relErr.reasonCode).toBe('RELATIVE_ERROR_SPIKE');

    const absLat = evaluateCanarySlo({
      v1: { totalRequests: 100, error5xxRatePct: 0, p95LatencyMs: 400 },
      v2: { totalRequests: 20, error5xxRatePct: 0, p95LatencyMs: 650 },
    });
    expect(absLat.breached).toBe(true);
    expect(absLat.reasonCode).toBe('P95_LATENCY_EXCEEDED');

    const relLat = evaluateCanarySlo({
      v1: { totalRequests: 100, error5xxRatePct: 0, p95LatencyMs: 100 },
      v2: { totalRequests: 20, error5xxRatePct: 0, p95LatencyMs: 300 },
    });
    expect(relLat.breached).toBe(true);
    expect(relLat.reasonCode).toBe('RELATIVE_LATENCY_SPIKE');
  });

  it('progresses rollout 10 -> 25 -> 50 -> 100 (PROMOTED), supports pause/resume/manual/RBAC', async () => {
    await connectRedis(redis);
    const fixture = await seedCanaryFixture({ holdSeconds: 30 });
    const telemetryAggregator = createTelemetryAggregator({
      redis,
      dockerStatsPoller: createEmptyStatsPoller(),
      hashKey: testTelemetryHashKey,
    });
    const stateMachine = createCanaryStateMachine({
      prisma,
      redis,
      telemetryAggregator,
      breachStreakKeyPrefix: testStreakPrefix,
    });
    const watchdog = createCanaryWatchdog({ prisma, stateMachine, intervalMs: 60_000 });
    const app = await buildApp({
      env,
      prisma,
      redis,
      telemetryAggregator,
      canaryStateMachine: stateMachine,
      checkDatabase: () => Promise.resolve({ ok: true, latencyMs: 1 }),
      checkRedis: () => Promise.resolve({ ok: true, latencyMs: 1 }),
    });

    try {
      await seedTelemetry(
        fixture.slug,
        { totalRequests: 200, error5xxPct: 0, p95Ms: 80 },
        { totalRequests: 50, error5xxPct: 0.5, p95Ms: 95 },
      );

      // RBAC: unauth -> 401, VIEWER mutate -> 403
      const unauth = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${fixture.projectId}/canary/start`,
      });
      expect(unauth.statusCode).toBe(401);

      const viewerStart = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${fixture.projectId}/canary/start`,
        headers: { Authorization: `Bearer ${fixture.viewerToken}` },
      });
      expect(viewerStart.statusCode).toBe(403);

      // Start rollout -> 10% v2 / 90% v1 synced to Redis
      const startRes = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${fixture.projectId}/canary/start`,
        headers: { Authorization: `Bearer ${fixture.adminToken}` },
      });
      expect(startRes.statusCode).toBe(200);
      const startBody = JSON.parse(startRes.body) as {
        data: { state: string; stableWeight: number; canaryWeight: number; stepStartedAt: string };
      };
      expect(startBody.data.state).toBe('CANARY_ACTIVE');
      expect(startBody.data.stableWeight).toBe(90);
      expect(startBody.data.canaryWeight).toBe(10);

      const routeRaw = await redis.hget(PROXY_ROUTES_HASH_KEY, fixture.slug);
      expect(routeRaw).not.toBeNull();
      expect(proxyRoutingConfigSchema.parse(JSON.parse(routeRaw!)).canaryWeight).toBe(10);

      // VIEWER can read status
      const getStatus = await app.inject({
        method: 'GET',
        url: `/api/v1/projects/${fixture.projectId}/canary`,
        headers: { Authorization: `Bearer ${fixture.viewerToken}` },
      });
      expect(getStatus.statusCode).toBe(200);

      // Pause & resume checks
      const pauseRes = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${fixture.projectId}/canary/pause`,
        headers: { Authorization: `Bearer ${fixture.adminToken}` },
      });
      expect(pauseRes.statusCode).toBe(200);
      expect((JSON.parse(pauseRes.body) as { data: { state: string } }).data.state).toBe('PAUSED');

      const resumeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${fixture.projectId}/canary/resume`,
        headers: { Authorization: `Bearer ${fixture.adminToken}` },
      });
      expect(resumeRes.statusCode).toBe(200);
      const resumedStartMs = Date.parse(
        (JSON.parse(resumeRes.body) as { data: { stepStartedAt: string } }).data.stepStartedAt,
      );

      // Watchdog advances 10 -> 25 -> 50 -> 100 (PROMOTED)
      await watchdog.tick(resumedStartMs + 31_000);
      let rule = await prisma.trafficRule.findUnique({ where: { projectId: fixture.projectId } });
      expect(rule?.canaryWeight).toBe(25);

      await watchdog.tick(resumedStartMs + 62_000);
      rule = await prisma.trafficRule.findUnique({ where: { projectId: fixture.projectId } });
      expect(rule?.canaryWeight).toBe(50);

      await watchdog.tick(resumedStartMs + 93_000);
      rule = await prisma.trafficRule.findUnique({ where: { projectId: fixture.projectId } });
      expect(rule?.canaryWeight).toBe(100);
      expect(rule?.canaryState).toBe(CanaryState.PROMOTED);

      // Manual weight split update & manual promote
      const manualRes = await app.inject({
        method: 'PUT',
        url: `/api/v1/projects/${fixture.projectId}/traffic`,
        headers: { Authorization: `Bearer ${fixture.adminToken}` },
        payload: { v1Weight: 70, v2Weight: 30 },
      });
      expect(manualRes.statusCode).toBe(200);
      expect(
        proxyRoutingConfigSchema.parse(
          JSON.parse((await redis.hget(PROXY_ROUTES_HASH_KEY, fixture.slug))!),
        ).canaryWeight,
      ).toBe(30);

      const promoteRes = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${fixture.projectId}/canary/promote`,
        headers: { Authorization: `Bearer ${fixture.adminToken}` },
      });
      expect(promoteRes.statusCode).toBe(200);
      expect((JSON.parse(promoteRes.body) as { data: { state: string } }).data.state).toBe(
        'PROMOTED',
      );
      await watchdog.stop();
    } finally {
      await app.close();
    }
  });

  it('auto-rolls back to 100% v1 / 0% v2 on SLO breach without duplicate triggers', async () => {
    await connectRedis(redis);
    const fixture = await seedCanaryFixture({ holdSeconds: 30 });
    const telemetryAggregator = createTelemetryAggregator({
      redis,
      dockerStatsPoller: createEmptyStatsPoller(),
      hashKey: testTelemetryHashKey,
    });
    const stateMachine = createCanaryStateMachine({
      prisma,
      redis,
      telemetryAggregator,
      breachStreakKeyPrefix: testStreakPrefix,
    });
    const watchdog = createCanaryWatchdog({ prisma, stateMachine, intervalMs: 60_000 });

    await stateMachine.startCanaryRollout(fixture.projectId, fixture.admin.id);
    await seedTelemetry(
      fixture.slug,
      { totalRequests: 200, error5xxPct: 0, p95Ms: 80 },
      { totalRequests: 40, error5xxPct: 12.5, p95Ms: 90 },
    );

    // Concurrent ticks -> only ONE rollback must execute
    await Promise.all([watchdog.tick(), watchdog.tick()]);
    await watchdog.tick();

    const rule = await prisma.trafficRule.findUnique({ where: { projectId: fixture.projectId } });
    expect(rule?.stableWeight).toBe(100);
    expect(rule?.canaryWeight).toBe(0);
    expect(rule?.canaryState).toBe(CanaryState.ROLLED_BACK);

    const routeRaw = await redis.hget(PROXY_ROUTES_HASH_KEY, fixture.slug);
    const synced = proxyRoutingConfigSchema.parse(JSON.parse(routeRaw!));
    expect(synced.stableWeight).toBe(100);
    expect(synced.canaryWeight).toBe(0);

    const rollbackAudits = await prisma.auditLog.count({
      where: { resourceId: fixture.projectId, action: AuditAction.EMERGENCY_ROLLBACK },
    });
    expect(rollbackAudits).toBe(1);

    await watchdog.stop();
  });

  it('enforces consecutiveBreaches, respects autoRollback=false, and persists stepStartedAt across instances', async () => {
    await connectRedis(redis);
    const telemetryAggregator = createTelemetryAggregator({
      redis,
      dockerStatsPoller: createEmptyStatsPoller(),
      hashKey: testTelemetryHashKey,
    });

    // 1. consecutiveBreaches=2: first breach holds, second triggers rollback
    const f1 = await seedCanaryFixture({ holdSeconds: 30, consecutiveBreaches: 2 });
    const sm1 = createCanaryStateMachine({
      prisma,
      redis,
      telemetryAggregator,
      breachStreakKeyPrefix: testStreakPrefix,
    });
    await sm1.startCanaryRollout(f1.projectId, f1.admin.id);
    await seedTelemetry(
      f1.slug,
      { totalRequests: 200, error5xxPct: 0, p95Ms: 80 },
      { totalRequests: 40, error5xxPct: 20, p95Ms: 90 },
    );

    const firstEval = await sm1.evaluateAndProgressRollout(f1.projectId);
    expect(firstEval.action).toBe('HOLDING');
    expect(firstEval.reason).toContain('1/2');
    const ruleAfterFirst = await prisma.trafficRule.findUnique({
      where: { projectId: f1.projectId },
    });
    expect(ruleAfterFirst?.canaryState).toBe(CanaryState.RAMPING);

    const secondEval = await sm1.evaluateAndProgressRollout(f1.projectId);
    expect(secondEval.action).toBe('ROLLED_BACK');

    // 2. autoRollback=false: breach holds without rolling back and exposes breach in latestSlo
    const f2 = await seedCanaryFixture({
      holdSeconds: 30,
      consecutiveBreaches: 1,
      autoRollback: false,
    });
    const sm2 = createCanaryStateMachine({
      prisma,
      redis,
      telemetryAggregator,
      breachStreakKeyPrefix: testStreakPrefix,
    });
    await sm2.startCanaryRollout(f2.projectId, f2.admin.id);
    await seedTelemetry(
      f2.slug,
      { totalRequests: 200, error5xxPct: 0, p95Ms: 80 },
      { totalRequests: 40, error5xxPct: 25, p95Ms: 90 },
    );

    const heldEval = await sm2.evaluateAndProgressRollout(f2.projectId);
    expect(heldEval.action).toBe('HOLDING');
    expect(heldEval.reason).toContain('autoRollback disabled');
    const statusAfterHold = await sm2.getRolloutStatus(f2.projectId);
    expect(statusAfterHold.state).toBe('CANARY_ACTIVE');
    expect(statusAfterHold.latestSlo?.breached).toBe(true);

    // Cross-replica check: a brand-new state machine instance reads latestSlo from Redis
    const sm2Replica = createCanaryStateMachine({ prisma, redis, telemetryAggregator });
    const replicaStatus = await sm2Replica.getRolloutStatus(f2.projectId);
    expect(replicaStatus.latestSlo?.breached).toBe(true);

    // 3. DB-persisted stepStartedAt survives a brand-new state machine instance (restart simulation)
    const f3 = await seedCanaryFixture({ holdSeconds: 30, consecutiveBreaches: 2 });
    const sm3a = createCanaryStateMachine({
      prisma,
      redis,
      telemetryAggregator,
      breachStreakKeyPrefix: testStreakPrefix,
    });
    const started = await sm3a.startCanaryRollout(f3.projectId, f3.admin.id);
    const startedMs = Date.parse(started.stepStartedAt);

    await seedTelemetry(
      f3.slug,
      { totalRequests: 200, error5xxPct: 0, p95Ms: 80 },
      { totalRequests: 40, error5xxPct: 0, p95Ms: 90 },
    );
    const sm3b = createCanaryStateMachine({
      prisma,
      redis,
      telemetryAggregator,
      breachStreakKeyPrefix: testStreakPrefix,
    });
    const reloaded = await sm3b.getRolloutStatus(f3.projectId);
    expect(reloaded.stepStartedAt).toBe(started.stepStartedAt);

    const stillHolding = await sm3b.evaluateAndProgressRollout(f3.projectId, startedMs + 10_000);
    expect(stillHolding.action).toBe('HOLDING');
    const advanced = await sm3b.evaluateAndProgressRollout(f3.projectId, startedMs + 31_000);
    expect(advanced.action).toBe('ADVANCED');
    expect(advanced.canaryWeight).toBe(25);
  });
});
