import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

const EXTEND_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
else
  return 0
end
`;

export interface RedisLockHandle {
  readonly acquired: boolean;
  readonly token: string;
  readonly extend: (ttlMs?: number) => Promise<boolean>;
  readonly release: () => Promise<void>;
}

/**
 * Acquires a distributed Redis mutex using atomic SET NX PX and returns
 * idempotent extend/release handles guarded by compare-and-delete/pexpire Lua
 * scripts so a slow lock holder can never affect another replica's lock.
 */
export async function acquireRedisLock(
  redis: Redis,
  key: string,
  ttlMs: number,
): Promise<RedisLockHandle> {
  const safeTtlMs = Math.max(100, Math.floor(ttlMs));
  const token = randomUUID();
  const result = await redis.set(key, token, 'PX', safeTtlMs, 'NX');
  const acquired = result === 'OK';

  let released = false;
  const extend = async (nextTtlMs: number = safeTtlMs): Promise<boolean> => {
    if (!acquired || released) {
      return false;
    }
    try {
      const reply = await redis.eval(
        EXTEND_LOCK_LUA,
        1,
        key,
        token,
        String(Math.max(100, Math.floor(nextTtlMs))),
      );
      return Number(reply) === 1;
    } catch {
      return false;
    }
  };

  const release = async (): Promise<void> => {
    if (!acquired || released) {
      return;
    }
    released = true;
    try {
      await redis.eval(RELEASE_LOCK_LUA, 1, key, token);
    } catch {
      // TTL guarantees lock expiry if Redis disconnects before release.
    }
  };

  return { acquired, token, extend, release };
}
