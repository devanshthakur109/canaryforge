import { Redis } from 'ioredis';

export interface RedisClientOptions {
  readonly redisUrl: string;
  readonly password?: string;
  readonly keyPrefix?: string;
  readonly onError?: (error: Error) => void;
}

export interface RedisHealthResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly error?: string;
}

interface GlobalWithRedis {
  __canaryforgeRedisClient__?: Redis;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 3_000;
const DEFAULT_PING_TIMEOUT_MS = 2_000;
const MAX_RETRY_DELAY_MS = 2_000;

export function createRedisClient(options: RedisClientOptions): Redis {
  const client = new Redis(options.redisUrl, {
    lazyConnect: true,
    connectTimeout: DEFAULT_CONNECT_TIMEOUT_MS,
    commandTimeout: DEFAULT_COMMAND_TIMEOUT_MS,
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    retryStrategy: (attempt: number): number => Math.min(attempt * 200, MAX_RETRY_DELAY_MS),
    ...(options.password !== undefined && options.password.length > 0
      ? { password: options.password }
      : {}),
    ...(options.keyPrefix !== undefined && options.keyPrefix.length > 0
      ? { keyPrefix: options.keyPrefix }
      : {}),
  });

  client.on('error', (error: Error) => {
    if (options.onError !== undefined) {
      options.onError(error);
    } else {
      process.stderr.write(`Redis client error: ${error.message}\n`);
    }
  });

  return client;
}

export function getRedisClient(options: RedisClientOptions): Redis {
  const globalStore = globalThis as GlobalWithRedis;
  const existing = globalStore.__canaryforgeRedisClient__;
  if (existing !== undefined) {
    return existing;
  }

  const client = createRedisClient(options);
  globalStore.__canaryforgeRedisClient__ = client;
  return client;
}

export async function connectRedis(client: Redis): Promise<void> {
  if (client.status === 'wait') {
    await client.connect();
  }
  const reply: string = await client.ping();
  if (reply !== 'PONG') {
    throw new Error(`Unexpected Redis PING response: ${reply}`);
  }
}

export async function disconnectRedis(client?: Redis): Promise<void> {
  const globalStore = globalThis as GlobalWithRedis;
  const target = client ?? globalStore.__canaryforgeRedisClient__;
  if (target === undefined) {
    return;
  }

  try {
    if (target.status === 'ready' || target.status === 'connecting') {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          target.quit(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new Error('Redis quit timed out'));
            }, 2_000);
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    } else if (target.status !== 'end') {
      target.disconnect();
    }
  } catch {
    target.disconnect();
  } finally {
    if (globalStore.__canaryforgeRedisClient__ === target) {
      delete globalStore.__canaryforgeRedisClient__;
    }
  }
}

export async function checkRedisHealth(
  client: Redis,
  timeoutMs: number = DEFAULT_PING_TIMEOUT_MS,
): Promise<RedisHealthResult> {
  const startedAt = performance.now();
  let timer: NodeJS.Timeout | undefined;

  try {
    const reply: string = await Promise.race([
      client.ping(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Redis PING timed out after ${String(timeoutMs)}ms`));
        }, timeoutMs);
      }),
    ]);

    const latencyMs = Math.round((performance.now() - startedAt) * 100) / 100;
    if (reply !== 'PONG') {
      return { ok: false, latencyMs, error: `Unexpected PING response: ${reply}` };
    }
    return { ok: true, latencyMs };
  } catch (error: unknown) {
    return {
      ok: false,
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
      error: error instanceof Error ? error.message : 'Unknown Redis health error',
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
