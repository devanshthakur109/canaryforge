import { parseDotEnv, trackMetricsSchema } from '@canaryforge/shared';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { connectRedis, createRedisClient, disconnectRedis } from './db/redis.js';
import { getDockerClient } from './docker/client.js';
import { createTelemetryAggregator, PROXY_TELEMETRY_HASH_KEY } from './telemetry/aggregator.js';
import {
  createDockerStatsPoller,
  parseDockerContainerStats,
  resolveTrack,
} from './telemetry/docker-stats.js';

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

describe('Docker Stats Poller & Telemetry Aggregator (apps/api/src/telemetry)', () => {
  const docker = getDockerClient();
  const redisUrl = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
  const redisPassword = process.env['REDIS_PASSWORD'];
  const redis = createRedisClient({
    redisUrl,
    ...(redisPassword !== undefined && redisPassword !== '' ? { password: redisPassword } : {}),
  });

  const createdContainerIds: string[] = [];
  const createdSlugs: string[] = [];

  afterAll(async () => {
    for (const id of createdContainerIds.splice(0)) {
      try {
        await docker.getContainer(id).remove({ force: true });
      } catch {
        // Container may already be removed
      }
    }
    for (const slug of createdSlugs.splice(0)) {
      try {
        await redis.hdel(PROXY_TELEMETRY_HASH_KEY, slug);
      } catch {
        // Ignore cleanup errors if Redis was unreachable
      }
    }
    await disconnectRedis(redis);
  });

  it('parses Docker stats edge cases without NaN or Infinity', () => {
    // Missing/zero precpu_stats and missing online_cpus
    const emptyParsed = parseDockerContainerStats({
      cpu_stats: { cpu_usage: { total_usage: 500 }, system_cpu_usage: 10_000 },
      precpu_stats: { cpu_usage: { total_usage: 0 }, system_cpu_usage: 0 },
      memory_stats: { usage: 0, limit: 0 },
    });
    expect(emptyParsed).toEqual({ cpuPct: 0, memoryMb: 0, memoryLimitMb: 0, memoryPct: 0 });

    // Valid CPU delta using percpu_usage fallback + cgroup v2 inactive_file cache subtraction
    const mb = 1024 * 1024;
    const validParsed = parseDockerContainerStats({
      cpu_stats: {
        cpu_usage: { total_usage: 2_000, percpu_usage: [1_000, 1_000] },
        system_cpu_usage: 20_000,
      },
      precpu_stats: {
        cpu_usage: { total_usage: 1_000 },
        system_cpu_usage: 10_000,
      },
      memory_stats: {
        usage: 150 * mb,
        limit: 512 * mb,
        stats: { inactive_file: 50 * mb },
      },
    });
    expect(validParsed.cpuPct).toBe(20); // (1000 / 10000) * 2 * 100
    expect(validParsed.memoryMb).toBe(100); // 150 - 50
    expect(validParsed.memoryLimitMb).toBe(512);
    expect(validParsed.memoryPct).toBeCloseTo(19.53, 2);

    // cgroup v1 cache larger than usage clamps safely to 0
    const clampedParsed = parseDockerContainerStats({
      memory_stats: {
        usage: 10 * mb,
        limit: 100 * mb,
        stats: { cache: 25 * mb },
      },
    });
    expect(clampedParsed.memoryMb).toBe(0);
    expect(clampedParsed.memoryPct).toBe(0);
    expect(Number.isNaN(clampedParsed.cpuPct)).toBe(false);
  });

  it('resolves v1/v2 tracks from explicit canaryforge.track label and semver version fallbacks', () => {
    expect(resolveTrack({ 'canaryforge.track': 'V1', 'canaryforge.version': 'v2.0.0' })).toBe('v1');
    expect(resolveTrack({ 'canaryforge.track': 'v2', 'canaryforge.version': '1.0.0' })).toBe('v2');
    expect(resolveTrack({ 'canaryforge.version': 'v1.0.0' })).toBe('v1');
    expect(resolveTrack({ 'canaryforge.version': 'v2.0.0' })).toBe('v2');
    expect(resolveTrack({ 'canaryforge.version': 'v1-rc1' })).toBe('v1');
    expect(resolveTrack({ 'canaryforge.version': 'v2_canary' })).toBe('v2');
    expect(resolveTrack({ 'canaryforge.version': 'v1' })).toBe('v1');
    expect(resolveTrack({ 'canaryforge.version': 'V2' })).toBe('v2');
    expect(resolveTrack({ 'canaryforge.version': 'v10.0.0' })).toBeNull();
    expect(resolveTrack({ 'canaryforge.version': 'alpha' })).toBeNull();
    expect(resolveTrack({})).toBeNull();
  });

  it('merges live managed container CPU/RAM with Redis proxy telemetry cleanly', async () => {
    await connectRedis(redis);

    const suffix = randomUUID().slice(0, 8);
    const slug = `agg-test-${suffix}`;
    createdSlugs.push(slug);

    const container = await docker.createContainer({
      Image: 'node:22-alpine',
      name: `cf-telemetry-test-${suffix}`,
      Cmd: ['node', '-e', 'setInterval(() => {}, 1000)'],
      Labels: {
        'canaryforge.managed': 'true',
        'canaryforge.project': slug,
        'canaryforge.version': 'v1',
        'canaryforge.releaseId': randomUUID(),
      },
    });
    createdContainerIds.push(container.id);
    await container.start();

    const nowIso = new Date().toISOString();
    await redis.hset(
      PROXY_TELEMETRY_HASH_KEY,
      slug,
      JSON.stringify({
        projectSlug: slug,
        timestamp: nowIso,
        windowSeconds: 60,
        v1: {
          version: 'v1',
          totalRequests: 42,
          rps: 7,
          error4xxCount: 1,
          error5xxCount: 2,
          error4xxPct: 2.38,
          error5xxPct: 4.76,
          p50Ms: 12.5,
          p95Ms: 48.2,
          p99Ms: 91.4,
          windowSeconds: 60,
        },
        v2: {
          version: 'v2',
          totalRequests: 0,
          rps: 0,
          error4xxCount: 0,
          error5xxCount: 0,
          error4xxPct: 0,
          error5xxPct: 0,
          p50Ms: 0,
          p95Ms: 0,
          p99Ms: 0,
          windowSeconds: 60,
        },
      }),
    );

    const poller = createDockerStatsPoller({
      docker,
      intervalMs: 60_000,
      statsTimeoutMs: 8_000,
    });
    const stats = await poller.pollOnce();
    expect(stats.some((s) => s.containerId === container.id && s.projectSlug === slug)).toBe(true);

    const aggregator = createTelemetryAggregator({ redis, dockerStatsPoller: poller });
    const merged = await aggregator.getProjectTelemetry(slug);

    expect(merged.projectSlug).toBe(slug);
    expect(merged.v2).toBeNull();
    expect(trackMetricsSchema.parse(merged.v1)).toBeDefined();
    expect(merged.v1.totalRequests).toBe(42);
    expect(merged.v1.error5xxRatePct).toBe(4.76);
    expect(merged.v1.p95Ms).toBe(48.2);
    expect(merged.v1.memoryMb).toBeGreaterThan(0);
    expect(merged.v1.memoryLimitMb).toBeGreaterThan(0);
    expect(Number.isFinite(merged.v1.cpuPct)).toBe(true);

    const all = await aggregator.getAllProjectsTelemetry();
    expect(all.some((item) => item.projectSlug === slug)).toBe(true);

    // Zeroed fallback for unknown project with no traffic and no containers
    const empty = await aggregator.getProjectTelemetry(`missing-${suffix}`);
    expect(empty.v1.totalRequests).toBe(0);
    expect(empty.v1.cpuPct).toBe(0);
    expect(empty.v2).toBeNull();

    await poller.stop();
  }, 30_000);
});
