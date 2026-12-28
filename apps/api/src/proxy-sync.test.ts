import { parseDotEnv, proxyRoutingConfigSchema } from '@canaryforge/shared';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Redis } from 'ioredis';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { disconnectDatabase, getPrismaClient, ReleaseStatus, ReleaseTrack } from './db/prisma.js';
import { connectRedis, createRedisClient, disconnectRedis } from './db/redis.js';
import {
  PROXY_ROUTE_EVENTS_CHANNEL,
  PROXY_ROUTES_HASH_KEY,
  proxyRouteEventSchema,
  removeProjectRouteFromProxy,
  syncProjectRouteToProxy,
  type ProxyRouteEvent,
} from './proxy-sync/publisher.js';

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

function waitForEvent(
  events: ProxyRouteEvent[],
  predicate: (event: ProxyRouteEvent) => boolean,
  timeoutMs = 2_000,
): Promise<ProxyRouteEvent> {
  const existing = events.find(predicate);
  if (existing !== undefined) {
    return Promise.resolve(existing);
  }
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const interval = setInterval(() => {
      const match = events.find(predicate);
      if (match !== undefined) {
        clearInterval(interval);
        resolve(match);
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        clearInterval(interval);
        reject(new Error(`Timed out waiting for proxy route event after ${String(timeoutMs)}ms`));
      }
    }, 15);
  });
}

describe('Control-plane proxy route publisher (apps/api/src/proxy-sync)', () => {
  const prisma = getPrismaClient();
  const redisUrl = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
  const redisPassword = process.env['REDIS_PASSWORD'];
  const redis = createRedisClient({
    redisUrl,
    ...(redisPassword !== undefined && redisPassword !== '' ? { password: redisPassword } : {}),
  });
  const subscriber = redis.duplicate({ lazyConnect: true });
  const receivedEvents: ProxyRouteEvent[] = [];
  const createdProjectIds: string[] = [];
  const createdProjectSlugs: string[] = [];
  const createdUserIds: string[] = [];

  subscriber.on('message', (channel: string, rawMessage: string) => {
    if (channel !== PROXY_ROUTE_EVENTS_CHANNEL) {
      return;
    }
    const parsed = proxyRouteEventSchema.safeParse(JSON.parse(rawMessage));
    if (parsed.success) {
      receivedEvents.push(parsed.data);
    }
  });

  afterEach(async () => {
    receivedEvents.length = 0;
    for (const slug of createdProjectSlugs.splice(0)) {
      await redis.hdel(PROXY_ROUTES_HASH_KEY, slug);
    }
    for (const projectId of createdProjectIds.splice(0)) {
      await prisma.project.deleteMany({ where: { id: projectId } });
    }
    for (const userId of createdUserIds.splice(0)) {
      await prisma.user.deleteMany({ where: { id: userId } });
    }
  });

  afterAll(async () => {
    if (subscriber.status === 'ready') {
      await subscriber.unsubscribe(PROXY_ROUTE_EVENTS_CHANNEL);
    }
    await disconnectRedis(subscriber);
    await disconnectRedis(redis);
    await disconnectDatabase(prisma);
  });

  async function seedProjectFixture(): Promise<{
    readonly projectId: string;
    readonly slug: string;
    readonly v1Id: string;
    readonly v2Id: string;
  }> {
    const suffix = randomUUID().slice(0, 8);
    const slug = `sync-pub-${suffix}`;
    const user = await prisma.user.create({
      data: {
        email: `proxy-sync-${suffix}@canaryforge.local`,
        name: 'Proxy Sync Tester',
        passwordHash: 'test-hash-not-for-login',
        role: 'ADMIN',
      },
    });
    createdUserIds.push(user.id);

    const project = await prisma.project.create({
      data: {
        name: `Sync Test ${suffix}`,
        slug,
        containerPort: 3000,
      },
    });
    createdProjectIds.push(project.id);
    createdProjectSlugs.push(slug);

    const v1 = await prisma.release.create({
      data: {
        projectId: project.id,
        version: 'v1.0.0',
        track: ReleaseTrack.V1,
        status: ReleaseStatus.HEALTHY,
        hostPort: 43101,
        internalUrl: 'http://127.0.0.1:43101',
        createdById: user.id,
        startedAt: new Date(),
      },
    });

    const v2 = await prisma.release.create({
      data: {
        projectId: project.id,
        version: 'v2.0.0',
        track: ReleaseTrack.V2,
        status: ReleaseStatus.CANARY,
        hostPort: 43102,
        internalUrl: 'http://127.0.0.1:43102',
        createdById: user.id,
        startedAt: new Date(),
      },
    });

    await prisma.project.update({
      where: { id: project.id },
      data: {
        activeStableReleaseId: v1.id,
        activeCanaryReleaseId: v2.id,
      },
    });

    await prisma.trafficRule.create({
      data: {
        projectId: project.id,
        stableWeight: 90,
        canaryWeight: 10,
        stickyEnabled: true,
        stickyCookieName: `cf_test_${suffix}`,
        stickyTtlSeconds: 1800,
        configVersion: 3,
      },
    });

    return { projectId: project.id, slug, v1Id: v1.id, v2Id: v2.id };
  }

  it('publishes valid ProxyRoutingConfig to Redis Hash and emits UPSERT and REMOVE events', async () => {
    await connectRedis(redis);
    if (subscriber.status === 'wait') {
      await subscriber.connect();
      await subscriber.subscribe(PROXY_ROUTE_EVENTS_CHANNEL);
    }

    const fixture = await seedProjectFixture();
    const upsertResult = await syncProjectRouteToProxy(fixture.projectId, { prisma, redis });
    expect(upsertResult.ok).toBe(true);
    if (!upsertResult.ok || upsertResult.action !== 'UPSERT') {
      throw new Error('Expected UPSERT sync result');
    }

    const storedRaw = await redis.hget(PROXY_ROUTES_HASH_KEY, fixture.slug);
    expect(storedRaw).not.toBeNull();
    const storedConfig = proxyRoutingConfigSchema.parse(JSON.parse(storedRaw!));
    expect(storedConfig.projectSlug).toBe(fixture.slug);
    expect(storedConfig.stableWeight).toBe(90);
    expect(storedConfig.canaryWeight).toBe(10);
    expect(storedConfig.stable?.url).toBe('http://127.0.0.1:43101');
    expect(storedConfig.canary?.url).toBe('http://127.0.0.1:43102');
    expect(storedConfig.configVersion).toBe(3);

    const upsertEvent = await waitForEvent(
      receivedEvents,
      (e) => e.type === 'UPSERT' && e.projectSlug === fixture.slug,
    );
    expect(upsertEvent.type).toBe('UPSERT');

    // Stop active v1 release -> syncProjectRouteToProxy must automatically remove the route
    receivedEvents.length = 0;
    await prisma.release.update({
      where: { id: fixture.v1Id },
      data: { status: ReleaseStatus.STOPPED },
    });

    const autoRemoveResult = await syncProjectRouteToProxy(fixture.projectId, { prisma, redis });
    expect(autoRemoveResult).toEqual({
      ok: true,
      action: 'REMOVE',
      projectSlug: fixture.slug,
      reason: 'no_active_v1_target',
    });
    expect(await redis.hget(PROXY_ROUTES_HASH_KEY, fixture.slug)).toBeNull();
    const removeEvent = await waitForEvent(
      receivedEvents,
      (e) => e.type === 'REMOVE' && e.projectSlug === fixture.slug,
    );
    expect(removeEvent.type).toBe('REMOVE');

    // Re-publish via explicit remove helper check
    receivedEvents.length = 0;
    await redis.hset(PROXY_ROUTES_HASH_KEY, fixture.slug, storedRaw!);
    const explicitRemove = await removeProjectRouteFromProxy(fixture.slug, { redis });
    expect(explicitRemove).toEqual({
      ok: true,
      action: 'REMOVE',
      projectSlug: fixture.slug,
      reason: 'explicit_remove',
    });
    expect(await redis.hget(PROXY_ROUTES_HASH_KEY, fixture.slug)).toBeNull();
    await waitForEvent(
      receivedEvents,
      (e) => e.type === 'REMOVE' && e.projectSlug === fixture.slug,
    );
  });

  it('logs Redis errors gracefully without corrupting Postgres state', async () => {
    const fixture = await seedProjectFixture();
    const loggedErrors: string[] = [];
    const failingRedis = {
      status: 'ready',
      hset: () => Promise.reject(new Error('Simulated Redis outage')),
      hdel: () => Promise.reject(new Error('Simulated Redis outage')),
      publish: () => Promise.reject(new Error('Simulated Redis outage')),
    } as unknown as Redis;

    const result = await syncProjectRouteToProxy(fixture.projectId, {
      prisma,
      redis: failingRedis,
      logger: {
        error: (_ctx, msg) => {
          loggedErrors.push(msg);
        },
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.action).toBe('ERROR');
      expect(result.error).toContain('Simulated Redis outage');
    }
    expect(loggedErrors.length).toBeGreaterThan(0);

    // Postgres state must remain completely untouched
    const projectAfter = await prisma.project.findUnique({
      where: { id: fixture.projectId },
      include: { trafficRule: true },
    });
    expect(projectAfter?.trafficRule?.stableWeight).toBe(90);
    expect(projectAfter?.trafficRule?.canaryWeight).toBe(10);
  });
});
