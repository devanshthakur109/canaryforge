import { Redis } from 'ioredis';
import pino, { type Logger } from 'pino';
import type { RoutingTable } from '../routing-table.js';
import type { SlidingWindowMetrics } from './sliding-window.js';

export const PROXY_TELEMETRY_HASH_KEY = 'canaryforge:telemetry:proxy';
export const PROXY_TELEMETRY_UPDATES_CHANNEL = 'canaryforge:telemetry:updates';

const DEFAULT_PUBLISH_INTERVAL_MS = 1_000;
const DEFAULT_TELEMETRY_TTL_SECONDS = 120;
const DEFAULT_CONNECT_TIMEOUT_MS = 3_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 2_000;
const QUIT_TIMEOUT_MS = 2_000;

export interface ProxyTelemetryPublisherOptions {
  readonly redisUrl: string;
  readonly redisPassword?: string;
  readonly collector: SlidingWindowMetrics;
  readonly routingTable?: RoutingTable;
  readonly logger?: Logger;
  readonly intervalMs?: number;
  readonly ttlSeconds?: number;
  readonly hashKey?: string;
  readonly updatesChannel?: string;
}

export interface ProxyTelemetryPublisherInstance {
  readonly start: () => Promise<void>;
  readonly publishOnce: (nowMs?: number) => Promise<number>;
  readonly stop: () => Promise<void>;
}

function createDefaultLogger(): Logger {
  return pino({
    level: process.env['NODE_ENV'] === 'test' ? 'silent' : (process.env['LOG_LEVEL'] ?? 'info'),
    base: { service: 'canaryforge-proxy-telemetry' },
  });
}

async function safeQuitRedis(client: Redis): Promise<void> {
  if (client.status === 'end') {
    return;
  }
  if (client.status !== 'ready' && client.status !== 'connecting') {
    client.disconnect();
    return;
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      client.quit(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Redis telemetry publisher quit timed out'));
        }, QUIT_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } catch {
    client.disconnect();
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function createProxyTelemetryPublisher(
  options: ProxyTelemetryPublisherOptions,
): ProxyTelemetryPublisherInstance {
  const logger = options.logger ?? createDefaultLogger();
  const intervalMs = options.intervalMs ?? DEFAULT_PUBLISH_INTERVAL_MS;
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_TELEMETRY_TTL_SECONDS;
  const hashKey = options.hashKey ?? PROXY_TELEMETRY_HASH_KEY;
  const updatesChannel = options.updatesChannel ?? PROXY_TELEMETRY_UPDATES_CHANNEL;
  const { collector, routingTable } = options;

  const redis = new Redis(options.redisUrl, {
    lazyConnect: true,
    connectTimeout: DEFAULT_CONNECT_TIMEOUT_MS,
    commandTimeout: DEFAULT_COMMAND_TIMEOUT_MS,
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
    retryStrategy: (attempt: number): number => Math.min(attempt * 250, 2_000),
    ...(options.redisPassword !== undefined && options.redisPassword.length > 0
      ? { password: options.redisPassword }
      : {}),
  });

  let closing = false;
  const isClosing = (): boolean => closing;
  let ticking = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<number> | null = null;
  let stopPromise: Promise<void> | undefined;

  redis.on('error', (error: Error) => {
    if (!closing) {
      logger.warn({ err: error }, 'Proxy telemetry Redis publisher error');
    }
  });

  const collectTargetSlugs = (): string[] => {
    const slugs = new Set<string>(collector.getProjectSlugs());
    if (routingTable !== undefined) {
      for (const route of routingTable.getAllRoutes()) {
        slugs.add(route.projectSlug);
      }
    }
    return Array.from(slugs);
  };

  const publishOnce = async (nowMs: number = Date.now()): Promise<number> => {
    if (closing || ticking) {
      return 0;
    }

    const slugs = collectTargetSlugs();
    if (slugs.length === 0) {
      return 0;
    }

    ticking = true;
    const work = (async (): Promise<number> => {
      try {
        if (redis.status === 'wait') {
          await redis.connect();
        }
        if (redis.status !== 'ready') {
          return 0;
        }

        const pipeline = redis.pipeline();
        for (const slug of slugs) {
          const snapshot = collector.getSnapshot(slug, nowMs);
          pipeline.hset(hashKey, slug, JSON.stringify(snapshot));
        }
        pipeline.expire(hashKey, ttlSeconds);
        pipeline.publish(
          updatesChannel,
          JSON.stringify({
            projectSlugs: slugs,
            timestamp: new Date(nowMs).toISOString(),
          }),
        );
        await pipeline.exec();
        return slugs.length;
      } catch (error: unknown) {
        if (!isClosing()) {
          logger.warn({ err: error }, 'Failed to publish proxy telemetry snapshot to Redis');
        }
        return 0;
      } finally {
        ticking = false;
      }
    })();

    inFlight = work;
    try {
      return await work;
    } finally {
      if (inFlight === work) {
        inFlight = null;
      }
    }
  };

  const start = async (): Promise<void> => {
    if (closing || timer !== undefined) {
      return;
    }
    try {
      if (redis.status === 'wait') {
        await redis.connect();
      }
    } catch (error: unknown) {
      logger.warn(
        { err: error },
        'Redis unavailable when starting proxy telemetry publisher; will retry periodically',
      );
    }

    timer = setInterval(() => {
      void publishOnce();
    }, intervalMs);
    timer.unref();
  };

  const stop = (): Promise<void> => {
    if (stopPromise !== undefined) {
      return stopPromise;
    }
    closing = true;
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    stopPromise = (async () => {
      if (inFlight !== null) {
        await inFlight.catch(() => 0);
      }
      await safeQuitRedis(redis);
    })();
    return stopPromise;
  };

  return {
    start,
    publishOnce,
    stop,
  };
}
