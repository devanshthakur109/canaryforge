import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import type { Redis } from 'ioredis';
import { AppError } from '../errors/app-error.js';

const RATE_LIMIT_LUA = `
local c = redis.call("INCR", KEYS[1])
if c == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
local ttl = redis.call("PTTL", KEYS[1])
return {c, ttl}
`;

const MAX_FALLBACK_ENTRIES = 10_000;

export interface RateLimitRuleConfig {
  readonly max: number;
  readonly windowMs: number;
}

export interface RateLimitPolicies {
  readonly login: RateLimitRuleConfig;
  readonly register: RateLimitRuleConfig;
  readonly refresh: RateLimitRuleConfig;
  readonly wsTicket: RateLimitRuleConfig;
  readonly loadStart: RateLimitRuleConfig;
}

export interface RateLimiterOptions {
  readonly redis?: Redis;
  readonly disabled?: boolean;
  readonly keyPrefix?: string;
}

export interface RateLimiter {
  readonly limit: (
    ruleName: string,
    config: RateLimitRuleConfig,
    keyExtractor: (request: FastifyRequest) => string,
  ) => preHandlerAsyncHookHandler;
}

interface FallbackEntry {
  count: number;
  expiresAtMs: number;
}

export function createDefaultRateLimitPolicies(
  nodeEnv: 'development' | 'test' | 'production',
): RateLimitPolicies {
  // Generous limits in automated tests so suites never flake unless explicitly configured.
  if (nodeEnv === 'test') {
    return {
      login: { max: 1_000, windowMs: 60_000 },
      register: { max: 1_000, windowMs: 60_000 },
      refresh: { max: 1_000, windowMs: 60_000 },
      wsTicket: { max: 1_000, windowMs: 60_000 },
      loadStart: { max: 1_000, windowMs: 60_000 },
    };
  }
  return {
    login: { max: 10, windowMs: 60_000 },
    register: { max: 5, windowMs: 60_000 },
    refresh: { max: 30, windowMs: 60_000 },
    wsTicket: { max: 30, windowMs: 60_000 },
    loadStart: { max: 10, windowMs: 60_000 },
  };
}

/**
 * Multi-replica-safe Fastify preHandler rate limiter backed by an atomic Redis Lua script,
 * with a bounded in-memory fallback when Redis is transiently unavailable.
 */
export function createRateLimiter(options: RateLimiterOptions = {}): RateLimiter {
  const { redis, disabled = false } = options;
  const keyPrefix = options.keyPrefix ?? 'canaryforge:rl:';
  const fallbackStore = new Map<string, FallbackEntry>();

  const consumeFallback = (key: string, windowMs: number): { count: number; ttlMs: number } => {
    const nowMs = Date.now();
    const existing = fallbackStore.get(key);
    if (existing !== undefined && existing.expiresAtMs > nowMs) {
      existing.count += 1;
      return { count: existing.count, ttlMs: existing.expiresAtMs - nowMs };
    }

    if (fallbackStore.size >= MAX_FALLBACK_ENTRIES) {
      for (const [k, entry] of fallbackStore.entries()) {
        if (entry.expiresAtMs <= nowMs) {
          fallbackStore.delete(k);
        }
      }
      if (fallbackStore.size >= MAX_FALLBACK_ENTRIES) {
        const oldestKey = fallbackStore.keys().next().value;
        if (oldestKey !== undefined) {
          fallbackStore.delete(oldestKey);
        }
      }
    }

    const expiresAtMs = nowMs + windowMs;
    fallbackStore.set(key, { count: 1, expiresAtMs });
    return { count: 1, ttlMs: windowMs };
  };

  const consume = async (
    key: string,
    windowMs: number,
  ): Promise<{ count: number; ttlMs: number }> => {
    if (redis !== undefined && redis.status !== 'end') {
      try {
        const raw = await redis.eval(RATE_LIMIT_LUA, 1, key, String(windowMs));
        if (Array.isArray(raw) && raw.length >= 2) {
          const count = Number(raw[0]);
          const ttlRaw = Number(raw[1]);
          const ttlMs = Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : windowMs;
          if (Number.isFinite(count) && count >= 1) {
            return { count, ttlMs };
          }
        }
      } catch {
        // Fall through cleanly to bounded in-memory limiter if Redis hiccups.
      }
    }
    return consumeFallback(key, windowMs);
  };

  const limit = (
    ruleName: string,
    config: RateLimitRuleConfig,
    keyExtractor: (request: FastifyRequest) => string,
  ): preHandlerAsyncHookHandler => {
    const safeMax = Math.max(1, Math.floor(config.max));
    const safeWindowMs = Math.max(100, Math.floor(config.windowMs));

    return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      if (disabled) {
        return;
      }

      const rawId = keyExtractor(request).trim().slice(0, 256) || request.ip;
      const key = `${keyPrefix}${ruleName}:${rawId}`;
      const { count, ttlMs } = await consume(key, safeWindowMs);
      const remaining = Math.max(0, safeMax - count);
      const resetEpochSeconds = Math.ceil((Date.now() + ttlMs) / 1000);

      reply.header('x-ratelimit-limit', String(safeMax));
      reply.header('x-ratelimit-remaining', String(remaining));
      reply.header('x-ratelimit-reset', String(resetEpochSeconds));

      if (count > safeMax) {
        const retryAfterSeconds = Math.max(1, Math.ceil(ttlMs / 1000));
        reply.header('retry-after', String(retryAfterSeconds));
        throw new AppError({
          statusCode: 429,
          code: 'RATE_LIMITED',
          message: `Too many requests for ${ruleName}; retry after ${String(retryAfterSeconds)}s`,
          expose: true,
        });
      }
    };
  };

  return { limit };
}
