import { parseDotEnv } from '@canaryforge/shared';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Redis } from 'ioredis';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PROXY_TELEMETRY_HASH_KEY,
  PROXY_TELEMETRY_PATH,
  PROXY_TELEMETRY_UPDATES_CHANNEL,
  createProxyServer,
  createProxyTelemetryPublisher,
  createSlidingWindowMetrics,
  type ProjectProxyTelemetrySnapshot,
} from './index.js';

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

function startStatusUpstream(
  statusForPath: (reqPath: string) => number,
): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const code = statusForPath(req.url ?? '/');
      const body = JSON.stringify({ statusCode: code });
      res.statusCode = code;
      res.setHeader('content-type', 'application/json');
      res.setHeader('content-length', String(Buffer.byteLength(body)));
      res.end(body);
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
      resolve({ url: `http://127.0.0.1:${String(addr.port)}`, close });
    });
  });
}

function httpGet(
  baseUrl: string,
  reqPath: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<{ readonly statusCode: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(baseUrl);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number.parseInt(parsed.port, 10),
        path: reqPath,
        method: 'GET',
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('Proxy Sliding-Window Telemetry (@canaryforge/proxy)', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn !== undefined) {
        await fn();
      }
    }
  });

  it('computes exact p50/p95/p99 percentiles, 4xx/5xx%, RPS, window expiry, and caps memory', () => {
    const metrics = createSlidingWindowMetrics({
      windowSeconds: 60,
      maxSamplesPerBucket: 50,
    });
    const baseMs = 1_700_000_000_000;

    // Record 100 requests in a single 1s bucket with latencies 1..100ms
    for (let i = 1; i <= 100; i += 1) {
      const statusCode = i <= 70 ? 200 : i <= 85 ? 404 : 500;
      metrics.recordRequest({
        projectSlug: 'api-svc',
        version: 'v1',
        statusCode,
        latencyMs: i,
        timestamp: baseMs,
      });
    }

    // Separate deterministic percentile test with ample bucket cap
    const exactMetrics = createSlidingWindowMetrics({
      windowSeconds: 60,
      maxSamplesPerBucket: 200,
    });
    for (let i = 1; i <= 100; i += 1) {
      const statusCode = i <= 80 ? 200 : i <= 90 ? 400 : 503;
      exactMetrics.recordRequest({
        projectSlug: 'exact-svc',
        version: 'v2',
        statusCode,
        latencyMs: i,
        timestamp: baseMs,
      });
    }
    const snap = exactMetrics.getSnapshot('exact-svc', baseMs);
    expect(snap.v2.totalRequests).toBe(100);
    expect(snap.v2.rps).toBe(100); // minimum 1s divisor
    expect(snap.v2.error4xxCount).toBe(10);
    expect(snap.v2.error5xxCount).toBe(10);
    expect(snap.v2.error4xxPct).toBe(10);
    expect(snap.v2.error5xxPct).toBe(10);
    expect(snap.v2.p50Ms).toBe(50);
    expect(snap.v2.p95Ms).toBe(95);
    expect(snap.v2.p99Ms).toBe(99);

    // Multi-second active RPS calculation: 100 requests across 4 seconds (base + 3s) => 25 RPS
    const snap4s = exactMetrics.getSnapshot('exact-svc', baseMs + 3_000);
    expect(snap4s.v2.rps).toBe(25);

    // Sliding window expiration: after 60s, old buckets drop off completely
    const expired = exactMetrics.getSnapshot('exact-svc', baseMs + 60_000);
    expect(expired.v2.totalRequests).toBe(0);
    expect(expired.v2.rps).toBe(0);
    expect(expired.v2.p95Ms).toBe(0);

    // Memory cap verification under heavy burst: 5,000 requests in 1 bucket => <=50 samples retained
    for (let i = 0; i < 5_000; i += 1) {
      metrics.recordRequest({
        projectSlug: 'burst-svc',
        version: 'v1',
        statusCode: 200,
        latencyMs: i % 100,
        timestamp: baseMs,
      });
    }
    expect(metrics.getStoredSampleCount('burst-svc', 'v1')).toBe(50);
    expect(metrics.getSnapshot('burst-svc', baseMs).v1.totalRequests).toBe(5_000);
  });

  it('serves live /__canaryforge/telemetry and publishes accurate v1/v2 metrics to Redis', async () => {
    const redisUrl = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
    const redisPassword = process.env['REDIS_PASSWORD'];
    const redis = new Redis(redisUrl, {
      ...(redisPassword !== undefined && redisPassword !== '' ? { password: redisPassword } : {}),
    });
    const subscriber = redis.duplicate();
    cleanups.push(async () => {
      if (subscriber.status === 'ready') {
        await subscriber.unsubscribe(PROXY_TELEMETRY_UPDATES_CHANNEL);
      }
      if (subscriber.status !== 'end') {
        await subscriber.quit();
      }
      if (redis.status !== 'end') {
        await redis.quit();
      }
    });

    const slug = `telemetry-test-${randomUUID().slice(0, 8)}`;
    cleanups.push(async () => {
      await redis.hdel(PROXY_TELEMETRY_HASH_KEY, slug);
    });

    const v1 = await startStatusUpstream((p) => (p.includes('err') ? 500 : 200));
    cleanups.push(v1.close);
    const v2 = await startStatusUpstream((p) => (p.includes('err') ? 500 : 200));
    cleanups.push(v2.close);

    const telemetry = createSlidingWindowMetrics();
    const proxy = createProxyServer({ telemetry });
    const addr = await proxy.listen(0, '127.0.0.1');
    cleanups.push(proxy.close);

    proxy.routingTable.setProjectRoute({
      projectSlug: slug,
      v1Target: v1.url,
      v2Target: v2.url,
      v1Weight: 50,
      v2Weight: 50,
      version: 1,
      updatedAt: new Date().toISOString(),
    });

    // Send 4 v1 (1 error) + 4 v2 (2 errors)
    for (let i = 0; i < 3; i += 1) {
      await httpGet(addr.url, `/p/${slug}/ok`, { 'X-Canary-Force': 'v1' });
    }
    await httpGet(addr.url, `/p/${slug}/err`, { 'X-Canary-Force': 'v1' });

    for (let i = 0; i < 2; i += 1) {
      await httpGet(addr.url, `/p/${slug}/ok`, { 'X-Canary-Force': 'v2' });
    }
    for (let i = 0; i < 2; i += 1) {
      await httpGet(addr.url, `/p/${slug}/err`, { 'X-Canary-Force': 'v2' });
    }

    const endpointRes = await httpGet(addr.url, `${PROXY_TELEMETRY_PATH}?project=${slug}`);
    expect(endpointRes.statusCode).toBe(200);
    const endpointSnap = JSON.parse(endpointRes.body) as ProjectProxyTelemetrySnapshot;
    expect(endpointSnap.v1.totalRequests).toBe(4);
    expect(endpointSnap.v1.error5xxCount).toBe(1);
    expect(endpointSnap.v1.error5xxPct).toBe(25);
    expect(endpointSnap.v2.totalRequests).toBe(4);
    expect(endpointSnap.v2.error5xxCount).toBe(2);
    expect(endpointSnap.v2.error5xxPct).toBe(50);

    // Verify Redis Hash publish & Pub/Sub update event
    const updates: string[] = [];
    await subscriber.subscribe(PROXY_TELEMETRY_UPDATES_CHANNEL);
    subscriber.on('message', (_channel: string, msg: string) => {
      updates.push(msg);
    });

    const publisher = createProxyTelemetryPublisher({
      redisUrl,
      ...(redisPassword !== undefined && redisPassword !== '' ? { redisPassword } : {}),
      collector: telemetry,
      routingTable: proxy.routingTable,
      intervalMs: 60_000,
      ttlSeconds: 120,
    });
    cleanups.push(publisher.stop);

    const publishedCount = await publisher.publishOnce();
    expect(publishedCount).toBe(1);

    const rawHash = await redis.hget(PROXY_TELEMETRY_HASH_KEY, slug);
    expect(rawHash).not.toBeNull();
    const redisSnap = JSON.parse(rawHash!) as ProjectProxyTelemetrySnapshot;
    expect(redisSnap.v1.totalRequests).toBe(4);
    expect(redisSnap.v2.error5xxPct).toBe(50);

    const ttl = await redis.ttl(PROXY_TELEMETRY_HASH_KEY);
    expect(ttl).toBeGreaterThan(0);

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(updates.some((entry) => entry.includes(slug))).toBe(true);
  });

  it('computes bucket-weighted percentiles accurately and evicts removed/stale projects', () => {
    const metrics = createSlidingWindowMetrics({
      windowSeconds: 60,
      maxSamplesPerBucket: 50,
    });
    const baseMs = 1_700_000_000_000;

    // Heavy bucket: 5,000 requests at 200ms (capped at 50 samples -> weight 100 each)
    for (let i = 0; i < 5_000; i += 1) {
      metrics.recordRequest({
        projectSlug: 'weighted-svc',
        version: 'v2',
        statusCode: 200,
        latencyMs: 200,
        timestamp: baseMs,
      });
    }
    // Light bucket: 10 requests at 10ms (10 samples -> weight 1 each)
    for (let i = 0; i < 10; i += 1) {
      metrics.recordRequest({
        projectSlug: 'weighted-svc',
        version: 'v2',
        statusCode: 200,
        latencyMs: 10,
        timestamp: baseMs + 1_000,
      });
    }

    const snap = metrics.getSnapshot('weighted-svc', baseMs + 1_000);
    expect(snap.v2.totalRequests).toBe(5_010);
    expect(snap.v2.p50Ms).toBe(200);
    expect(snap.v2.p95Ms).toBe(200);
    expect(snap.v2.p99Ms).toBe(200);

    // Explicit removal
    metrics.recordRequest({
      projectSlug: 'removed-svc',
      version: 'v1',
      statusCode: 200,
      latencyMs: 15,
      timestamp: baseMs,
    });
    expect(metrics.removeProject('removed-svc')).toBe(true);
    expect(metrics.removeProject('removed-svc')).toBe(false);
    expect(metrics.getProjectSlugs()).not.toContain('removed-svc');

    // Idle eviction via pruneStaleProjects
    expect(metrics.pruneStaleProjects(baseMs + 20_000, 60)).toBe(0);
    expect(metrics.pruneStaleProjects(baseMs + 62_000, 60)).toBe(1);
    expect(metrics.getProjectSlugs()).toEqual([]);
  });
});
