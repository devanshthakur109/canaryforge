import { parseDotEnv, parseEnv } from '@canaryforge/shared';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { buildApp } from './app.js';
import { createJwtService } from './auth/jwt.js';
import { registerAuthRoutes } from './auth/routes.js';
import { createAuthGuards } from './auth/guards.js';
import { getPrismaClient } from './db/prisma.js';
import { connectRedis, createRedisClient, disconnectRedis } from './db/redis.js';
import {
  createTelemetryAggregator,
  PROXY_TELEMETRY_HASH_KEY,
  type AggregatedProjectTelemetry,
} from './telemetry/aggregator.js';
import type { DockerStatsPollerInstance } from './telemetry/docker-stats.js';
import { escapePrometheusLabelValue, formatPrometheusMetrics } from './telemetry/prometheus.js';
import {
  attachTelemetryWsBroadcaster,
  TELEMETRY_WS_PATH,
  type TelemetryWsSnapshotMessage,
} from './telemetry/ws-broadcaster.js';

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
    JWT_ACCESS_SECRET: 'test-access-secret-key-at-least-32-chars-long',
    JWT_REFRESH_SECRET: 'test-refresh-secret-key-at-least-32-chars-long',
    SECRETS_MASTER_KEY: 'test-secrets-master-key-at-least-32-chars-long',
  });
}

function createStubDockerStatsPoller(): DockerStatsPollerInstance {
  return {
    start: () => undefined,
    stop: () => Promise.resolve(),
    pollOnce: () => Promise.resolve([]),
    getProjectContainerStats: (projectSlug) => ({
      v1: {
        containerId: 'cid-v1',
        projectSlug,
        releaseId: null,
        versionLabel: 'v1',
        track: 'v1',
        updatedAt: new Date().toISOString(),
        cpuPct: 12.5,
        memoryMb: 64,
        memoryLimitMb: 256,
        memoryPct: 25,
      },
      v2: {
        containerId: 'cid-v2',
        projectSlug,
        releaseId: null,
        versionLabel: 'v2',
        track: 'v2',
        updatedAt: new Date().toISOString(),
        cpuPct: 33.2,
        memoryMb: 128,
        memoryLimitMb: 256,
        memoryPct: 50,
      },
    }),
    getAllContainerStats: () => [],
  };
}

function waitForOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once('open', () => {
      resolve();
    });
    ws.once('error', reject);
  });
}

function waitForMessage(ws: WebSocket): Promise<TelemetryWsSnapshotMessage> {
  return new Promise((resolve, reject) => {
    ws.once('message', (raw) => {
      try {
        const text =
          typeof raw === 'string'
            ? raw
            : Buffer.isBuffer(raw)
              ? raw.toString('utf8')
              : Array.isArray(raw)
                ? Buffer.concat(raw).toString('utf8')
                : Buffer.from(raw).toString('utf8');
        resolve(JSON.parse(text) as TelemetryWsSnapshotMessage);
      } catch (error: unknown) {
        reject(error instanceof Error ? error : new Error('Invalid JSON message'));
      }
    });
    ws.once('error', reject);
  });
}

function waitForClose(ws: WebSocket, timeoutMs = 2_000): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for WebSocket close after ${String(timeoutMs)}ms`));
    }, timeoutMs);
    ws.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 1_500,
  label = 'condition',
): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label} after ${String(timeoutMs)}ms`);
}

function expectUpgradeRejected401(
  url: string,
  headers?: Readonly<Record<string, string>>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers !== undefined ? { headers } : undefined);
    ws.once('unexpected-response', (_req, res) => {
      const code = res.statusCode ?? 0;
      res.resume();
      ws.terminate();
      if (code === 401) {
        resolve();
      } else {
        reject(new Error(`Expected HTTP 401 upgrade rejection, received ${String(code)}`));
      }
    });
    ws.once('open', () => {
      ws.terminate();
      reject(new Error('Expected upgrade rejection 401, but WebSocket opened'));
    });
    ws.once('error', () => {
      // unexpected-response handles rejection verification
    });
  });
}

async function seedProjectTelemetry(
  redis: ReturnType<typeof createRedisClient>,
  slug: string,
  v1Reqs: number,
  v2Reqs: number,
): Promise<void> {
  await redis.hset(
    PROXY_TELEMETRY_HASH_KEY,
    slug,
    JSON.stringify({
      projectSlug: slug,
      timestamp: new Date().toISOString(),
      windowSeconds: 60,
      v1: {
        version: 'v1',
        totalRequests: v1Reqs,
        rps: v1Reqs / 10,
        error4xxCount: 1,
        error5xxCount: 2,
        error4xxPct: 1,
        error5xxPct: 2,
        p50Ms: 11,
        p95Ms: 42,
        p99Ms: 88,
        windowSeconds: 60,
      },
      v2: {
        version: 'v2',
        totalRequests: v2Reqs,
        rps: v2Reqs / 10,
        error4xxCount: 0,
        error5xxCount: 5,
        error4xxPct: 0,
        error5xxPct: 10,
        p50Ms: 22,
        p95Ms: 95,
        p99Ms: 140,
        windowSeconds: 60,
      },
    }),
  );
}

describe('Prometheus /metrics & WebSocket /ws/telemetry (apps/api/src/telemetry)', () => {
  const env = buildTestEnv();
  const jwtService = createJwtService(env);
  const redis = createRedisClient({
    redisUrl: env.REDIS_URL,
    ...(env.REDIS_PASSWORD !== undefined ? { password: env.REDIS_PASSWORD } : {}),
  });
  const seededSlugs: string[] = [];

  afterEach(async () => {
    for (const slug of seededSlugs.splice(0)) {
      await redis.hdel(PROXY_TELEMETRY_HASH_KEY, slug);
    }
  });

  afterAll(async () => {
    await disconnectRedis(redis);
  });

  it('escapes Prometheus labels properly and serves valid GET /metrics with live Redis data', async () => {
    expect(escapePrometheusLabelValue('a\\b"c\nd')).toBe('a\\\\b\\"c\\nd');

    const escapedSample: AggregatedProjectTelemetry = {
      projectSlug: 'bad"slug\\name\nline',
      timestamp: new Date().toISOString(),
      windowSeconds: 60,
      v1: {
        track: 'V1',
        rps: 1,
        totalRequests: 5,
        error4xxCount: 0,
        error5xxCount: 0,
        error4xxRatePct: 0,
        error5xxRatePct: 0,
        p50Ms: 10,
        p95Ms: 20,
        p99Ms: 30,
        cpuPct: 5,
        memoryMb: 10,
        memoryLimitMb: 100,
        memoryPct: 10,
      },
      v2: null,
    };
    const formattedEscaped = formatPrometheusMetrics([escapedSample], 3);
    expect(formattedEscaped).toContain('project="bad\\"slug\\\\name\\nline",version="v1"');
    expect(formattedEscaped).toContain('canaryforge_ws_connected_clients 3');

    await connectRedis(redis);
    const slug = `prom-${randomUUID().slice(0, 8)}`;
    seededSlugs.push(slug);
    await seedProjectTelemetry(redis, slug, 120, 30);

    const aggregator = createTelemetryAggregator({
      redis,
      dockerStatsPoller: createStubDockerStatsPoller(),
    });
    const app = await buildApp({
      env,
      telemetryAggregator: aggregator,
      getWsConnectedClientCount: () => 2,
      checkDatabase: () => Promise.resolve({ ok: true, latencyMs: 1 }),
      checkRedis: () => Promise.resolve({ ok: true, latencyMs: 1 }),
    });

    try {
      const response = await app.inject({ method: 'GET', url: '/metrics' });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/plain; version=0.0.4');
      expect(response.body).toContain('# HELP canaryforge_requests_total');
      expect(response.body).toContain('# TYPE canaryforge_requests_total counter');
      expect(response.body).toContain(
        `canaryforge_requests_total{project="${slug}",version="v1"} 120`,
      );
      expect(response.body).toContain(
        `canaryforge_requests_total{project="${slug}",version="v2"} 30`,
      );
      expect(response.body).toContain(
        `canaryforge_error_5xx_percent{project="${slug}",version="v2"} 10`,
      );
      expect(response.body).toContain(
        `canaryforge_latency_ms{project="${slug}",version="v1",quantile="0.95"} 42`,
      );
      expect(response.body).toContain(
        `canaryforge_container_cpu_percent{project="${slug}",version="v2"} 33.2`,
      );
      expect(response.body).toContain(
        `canaryforge_container_memory_bytes{project="${slug}",version="v1"} ${String(64 * 1024 * 1024)}`,
      );
      expect(response.body).toContain('canaryforge_ws_connected_clients 2');
    } finally {
      await app.close();
    }
  });

  it('authenticates /ws/telemetry, filters projects, terminates silent sockets via heartbeat, and closes cleanly', async () => {
    await connectRedis(redis);
    const slugA = `ws-a-${randomUUID().slice(0, 8)}`;
    const slugB = `ws-b-${randomUUID().slice(0, 8)}`;
    seededSlugs.push(slugA, slugB);
    await seedProjectTelemetry(redis, slugA, 50, 10);
    await seedProjectTelemetry(redis, slugB, 70, 20);

    const aggregator = createTelemetryAggregator({
      redis,
      dockerStatsPoller: createStubDockerStatsPoller(),
    });
    const app = await buildApp({
      env,
      telemetryAggregator: aggregator,
      checkDatabase: () => Promise.resolve({ ok: true, latencyMs: 1 }),
      checkRedis: () => Promise.resolve({ ok: true, latencyMs: 1 }),
    });

    const broadcaster = attachTelemetryWsBroadcaster({
      httpServer: app.server,
      aggregator,
      jwtService,
      redis,
      broadcastIntervalMs: 80,
      heartbeatIntervalMs: 120,
    });

    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address() as AddressInfo;
    const baseWsUrl = `ws://127.0.0.1:${String(addr.port)}${TELEMETRY_WS_PATH}`;

    const access = await jwtService.signAccessToken({
      userId: randomUUID(),
      email: 'ops@canaryforge.local',
      role: 'ADMIN',
    });

    try {
      // Missing & invalid JWT must be rejected with HTTP 401
      await expectUpgradeRejected401(baseWsUrl);
      await expectUpgradeRejected401(`${baseWsUrl}?token=not-a-valid-jwt`);
      expect(broadcaster.getConnectedClientCount()).toBe(0);

      // Authenticated client via ?token= and ?project= filtering
      const filteredWs = new WebSocket(
        `${baseWsUrl}?token=${encodeURIComponent(access.token)}&project=${slugA}`,
      );
      await waitForOpen(filteredWs);
      expect(broadcaster.getConnectedClientCount()).toBe(1);

      const snapA = await waitForMessage(filteredWs);
      expect(snapA.type).toBe('TELEMETRY_SNAPSHOT');
      expect(snapA.projects.map((p) => p.projectSlug)).toEqual([slugA]);
      expect(snapA.projects[0]?.v1.totalRequests).toBe(50);
      expect(snapA.projects[0]?.v2?.totalRequests).toBe(10);

      // Switch subscription via SUBSCRIBE message
      filteredWs.send(JSON.stringify({ type: 'SUBSCRIBE', projectSlug: slugB }));
      await new Promise((resolve) => setTimeout(resolve, 25));
      const nextMsgPromise = waitForMessage(filteredWs);
      await broadcaster.broadcastNow();
      const snapB = await nextMsgPromise;
      expect(snapB.projects.map((p) => p.projectSlug)).toEqual([slugB]);

      filteredWs.close();
      await waitForClose(filteredWs);
      await waitForCondition(
        () => broadcaster.getConnectedClientCount() === 0,
        1_500,
        'server disconnect cleanup',
      );
      expect(broadcaster.getConnectedClientCount()).toBe(0);

      // Authenticated client via Authorization: Bearer with autoPong disabled -> terminated by heartbeat
      const silentWs = new WebSocket(baseWsUrl, {
        headers: { Authorization: `Bearer ${access.token}` },
        autoPong: false,
      });
      await waitForOpen(silentWs);
      expect(broadcaster.getConnectedClientCount()).toBe(1);

      await waitForClose(silentWs, 1_500);
      expect(broadcaster.getConnectedClientCount()).toBe(0);
    } finally {
      await broadcaster.close();
      await app.close();
    }
    expect(broadcaster.getConnectedClientCount()).toBe(0);
  });

  it('issues single-use Redis WebSocket tickets and rejects replayed tickets with 401', async () => {
    await connectRedis(redis);
    const slug = `ws-ticket-${randomUUID().slice(0, 8)}`;
    seededSlugs.push(slug);
    await seedProjectTelemetry(redis, slug, 25, 5);

    const aggregator = createTelemetryAggregator({
      redis,
      dockerStatsPoller: createStubDockerStatsPoller(),
    });
    const app = await buildApp({
      env,
      telemetryAggregator: aggregator,
      checkDatabase: () => Promise.resolve({ ok: true, latencyMs: 1 }),
      checkRedis: () => Promise.resolve({ ok: true, latencyMs: 1 }),
    });
    registerAuthRoutes(app, {
      prisma: getPrismaClient(),
      jwtService,
      authGuards: createAuthGuards(jwtService),
      redis,
    });
    const broadcaster = attachTelemetryWsBroadcaster({
      httpServer: app.server,
      aggregator,
      jwtService,
      redis,
      broadcastIntervalMs: 100,
      heartbeatIntervalMs: 15_000,
    });

    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address() as AddressInfo;
    const baseWsUrl = `ws://127.0.0.1:${String(addr.port)}${TELEMETRY_WS_PATH}`;
    const access = await jwtService.signAccessToken({
      userId: randomUUID(),
      email: 'ticket-ops@canaryforge.local',
      role: 'ADMIN',
    });

    try {
      const unauthRes = await app.inject({ method: 'POST', url: '/api/v1/auth/ws-ticket' });
      expect(unauthRes.statusCode).toBe(401);

      const ticketRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/ws-ticket',
        headers: { Authorization: `Bearer ${access.token}` },
      });
      expect(ticketRes.statusCode).toBe(200);
      const { ticket, expiresInSeconds } = JSON.parse(ticketRes.body) as {
        ticket: string;
        expiresInSeconds: number;
      };
      expect(ticket.length).toBeGreaterThanOrEqual(32);
      expect(expiresInSeconds).toBe(30);

      // First use succeeds
      const ws = new WebSocket(`${baseWsUrl}?ticket=${encodeURIComponent(ticket)}&project=${slug}`);
      await waitForOpen(ws);
      const snapshot = await waitForMessage(ws);
      expect(snapshot.projects.map((p) => p.projectSlug)).toEqual([slug]);
      ws.close();
      await waitForClose(ws);

      // Replay of the exact same ticket MUST be rejected with 401
      await expectUpgradeRejected401(
        `${baseWsUrl}?ticket=${encodeURIComponent(ticket)}&project=${slug}`,
      );
    } finally {
      await broadcaster.close();
      await app.close();
    }
  });
});
