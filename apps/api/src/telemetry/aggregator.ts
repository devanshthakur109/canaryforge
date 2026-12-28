import type { TrackMetrics } from '@canaryforge/shared';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { connectRedis } from '../db/redis.js';
import type { ContainerStatsSnapshot, DockerStatsPollerInstance } from './docker-stats.js';

export const PROXY_TELEMETRY_HASH_KEY = 'canaryforge:telemetry:proxy';
const DEFAULT_WINDOW_SECONDS = 60;

const proxyVersionMetricsSchema = z.object({
  version: z.enum(['v1', 'v2']),
  totalRequests: z.number().int().min(0),
  rps: z.number().min(0),
  error4xxCount: z.number().int().min(0),
  error5xxCount: z.number().int().min(0),
  error4xxPct: z.number().min(0).max(100),
  error5xxPct: z.number().min(0).max(100),
  p50Ms: z.number().min(0),
  p95Ms: z.number().min(0),
  p99Ms: z.number().min(0),
  windowSeconds: z.number().int().min(1),
});

export const proxyTelemetrySnapshotSchema = z.object({
  projectSlug: z.string().min(1),
  timestamp: z.string().min(1),
  windowSeconds: z.number().int().min(1),
  v1: proxyVersionMetricsSchema,
  v2: proxyVersionMetricsSchema,
});

export type ProxyTelemetrySnapshot = z.infer<typeof proxyTelemetrySnapshotSchema>;
type ProxyVersionMetrics = z.infer<typeof proxyVersionMetricsSchema>;

export interface AggregatedProjectTelemetry {
  readonly projectSlug: string;
  readonly timestamp: string;
  readonly windowSeconds: number;
  readonly v1: TrackMetrics;
  readonly v2: TrackMetrics | null;
}

export interface TelemetryAggregatorLogger {
  readonly warn?: (obj: Record<string, unknown>, msg: string) => void;
}

export interface TelemetryAggregatorOptions {
  readonly redis: Redis;
  readonly dockerStatsPoller: DockerStatsPollerInstance;
  readonly hashKey?: string;
  readonly logger?: TelemetryAggregatorLogger;
}

export interface TelemetryAggregatorInstance {
  readonly getProjectTelemetry: (projectSlug: string) => Promise<AggregatedProjectTelemetry>;
  readonly getAllProjectsTelemetry: () => Promise<readonly AggregatedProjectTelemetry[]>;
}

function zeroProxyMetrics(
  version: 'v1' | 'v2',
  windowSeconds: number = DEFAULT_WINDOW_SECONDS,
): ProxyVersionMetrics {
  return {
    version,
    totalRequests: 0,
    rps: 0,
    error4xxCount: 0,
    error5xxCount: 0,
    error4xxPct: 0,
    error5xxPct: 0,
    p50Ms: 0,
    p95Ms: 0,
    p99Ms: 0,
    windowSeconds,
  };
}

function mergeTrackMetrics(
  track: 'V1' | 'V2',
  proxyMetrics: ProxyVersionMetrics,
  containerStats: ContainerStatsSnapshot | null,
): TrackMetrics {
  return {
    track,
    rps: proxyMetrics.rps,
    totalRequests: proxyMetrics.totalRequests,
    error4xxCount: proxyMetrics.error4xxCount,
    error5xxCount: proxyMetrics.error5xxCount,
    error4xxRatePct: proxyMetrics.error4xxPct,
    error5xxRatePct: proxyMetrics.error5xxPct,
    p50Ms: proxyMetrics.p50Ms,
    p95Ms: proxyMetrics.p95Ms,
    p99Ms: proxyMetrics.p99Ms,
    cpuPct: containerStats?.cpuPct ?? 0,
    memoryMb: containerStats?.memoryMb ?? 0,
    memoryLimitMb: containerStats?.memoryLimitMb ?? 0,
    memoryPct: containerStats?.memoryPct ?? 0,
  };
}

function parseSnapshot(
  projectSlug: string,
  rawJson: string | null,
  logger: TelemetryAggregatorLogger | undefined,
): ProxyTelemetrySnapshot | null {
  if (rawJson === null) {
    return null;
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawJson);
  } catch (error: unknown) {
    logger?.warn?.(
      { projectSlug, error: error instanceof Error ? error.message : 'JSON parse error' },
      'Ignoring corrupt proxy telemetry JSON in Redis',
    );
    return null;
  }
  const parsed = proxyTelemetrySnapshotSchema.safeParse(decoded);
  if (!parsed.success) {
    logger?.warn?.(
      { projectSlug, issues: parsed.error.issues.map((i) => i.message) },
      'Ignoring invalid proxy telemetry snapshot in Redis',
    );
    return null;
  }
  return parsed.data;
}

export function createTelemetryAggregator(
  options: TelemetryAggregatorOptions,
): TelemetryAggregatorInstance {
  const { redis, dockerStatsPoller, logger } = options;
  const hashKey = options.hashKey ?? PROXY_TELEMETRY_HASH_KEY;

  const ensureConnected = async (): Promise<void> => {
    if (redis.status === 'wait') {
      await connectRedis(redis);
    }
  };

  const buildMerged = (
    projectSlug: string,
    proxySnapshot: ProxyTelemetrySnapshot | null,
  ): AggregatedProjectTelemetry => {
    const windowSeconds = proxySnapshot?.windowSeconds ?? DEFAULT_WINDOW_SECONDS;
    const containerStats = dockerStatsPoller.getProjectContainerStats(projectSlug);
    const v1Proxy = proxySnapshot?.v1 ?? zeroProxyMetrics('v1', windowSeconds);
    const v2Proxy = proxySnapshot?.v2 ?? zeroProxyMetrics('v2', windowSeconds);
    const hasV2 = v2Proxy.totalRequests > 0 || containerStats.v2 !== null;

    return {
      projectSlug,
      timestamp: proxySnapshot?.timestamp ?? new Date().toISOString(),
      windowSeconds,
      v1: mergeTrackMetrics('V1', v1Proxy, containerStats.v1),
      v2: hasV2 ? mergeTrackMetrics('V2', v2Proxy, containerStats.v2) : null,
    };
  };

  const getProjectTelemetry = async (projectSlug: string): Promise<AggregatedProjectTelemetry> => {
    let proxySnapshot: ProxyTelemetrySnapshot | null = null;
    try {
      await ensureConnected();
      const raw = await redis.hget(hashKey, projectSlug);
      proxySnapshot = parseSnapshot(projectSlug, raw, logger);
    } catch (error: unknown) {
      logger?.warn?.(
        { projectSlug, error: error instanceof Error ? error.message : 'Redis read error' },
        'Failed to read proxy telemetry from Redis; falling back to zeroed request metrics',
      );
    }
    return buildMerged(projectSlug, proxySnapshot);
  };

  const getAllProjectsTelemetry = async (): Promise<readonly AggregatedProjectTelemetry[]> => {
    const snapshots = new Map<string, ProxyTelemetrySnapshot>();
    const slugs = new Set<string>();

    try {
      await ensureConnected();
      const allRaw = await redis.hgetall(hashKey);
      for (const [slug, raw] of Object.entries(allRaw)) {
        slugs.add(slug);
        const parsed = parseSnapshot(slug, raw, logger);
        if (parsed !== null) {
          snapshots.set(slug, parsed);
        }
      }
    } catch (error: unknown) {
      logger?.warn?.(
        { error: error instanceof Error ? error.message : 'Redis HGETALL error' },
        'Failed to read all proxy telemetry entries from Redis',
      );
    }

    for (const containerStat of dockerStatsPoller.getAllContainerStats()) {
      slugs.add(containerStat.projectSlug);
    }

    const results: AggregatedProjectTelemetry[] = [];
    for (const slug of slugs) {
      results.push(buildMerged(slug, snapshots.get(slug) ?? null));
    }
    return results;
  };

  return {
    getProjectTelemetry,
    getAllProjectsTelemetry,
  };
}
