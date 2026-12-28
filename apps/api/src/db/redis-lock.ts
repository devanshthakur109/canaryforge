import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

export interface RedisLockHandle {
  readonly acquired: boolean;
  readonly token: string;
  readonly release: () => Promise<void>;
}

/**
 * Acquires a distributed Redis mutex using atomic SET NX PX and returns an
 * idempotent release handle guarded by a compare-and-delete Lua script so a
 * slow lock holder can never delete another replica's lock after TTL expiry.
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

  return { acquired, token, release };
}
