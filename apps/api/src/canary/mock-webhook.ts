import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { AuthGuards } from '../auth/guards.js';
import { AppError } from '../errors/app-error.js';
import { computeWebhookSignature } from './rollback-engine.js';

export const MOCK_WEBHOOK_PATH = '/api/v1/webhooks/mock-receiver';
export const MOCK_WEBHOOK_REDIS_KEY = 'canaryforge:mock-webhook:deliveries';
export const DEFAULT_MOCK_WEBHOOK_MAX_DELIVERIES = 50;
const MOCK_WEBHOOK_TTL_SECONDS = 3_600;

export interface MockWebhookDelivery {
  readonly id: string;
  readonly receivedAt: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly signature: string | null;
  readonly payload: unknown;
}

export interface MockWebhookStore {
  readonly record: (input: {
    readonly headers: Readonly<Record<string, string>>;
    readonly signature: string | null;
    readonly payload: unknown;
  }) => Promise<MockWebhookDelivery>;
  readonly list: () => Promise<readonly MockWebhookDelivery[]>;
  readonly clear: () => Promise<void>;
  readonly size: () => number;
}

export interface CreateMockWebhookStoreOptions {
  readonly maxDeliveries?: number;
  readonly redis?: Redis;
  readonly redisKey?: string;
}

export function createMockWebhookStore(
  maxDeliveriesOrOptions:
    number | CreateMockWebhookStoreOptions = DEFAULT_MOCK_WEBHOOK_MAX_DELIVERIES,
): MockWebhookStore {
  const opts: CreateMockWebhookStoreOptions =
    typeof maxDeliveriesOrOptions === 'number'
      ? { maxDeliveries: maxDeliveriesOrOptions }
      : maxDeliveriesOrOptions;
  const cap = Math.max(
    1,
    Math.min(500, Math.floor(opts.maxDeliveries ?? DEFAULT_MOCK_WEBHOOK_MAX_DELIVERIES)),
  );
  const redis = opts.redis;
  const redisKey = opts.redisKey ?? MOCK_WEBHOOK_REDIS_KEY;
  const deliveries: MockWebhookDelivery[] = [];

  const syncInMemory = (items: readonly MockWebhookDelivery[]): void => {
    deliveries.length = 0;
    deliveries.push(...items.slice(0, cap));
  };

  return {
    record: async ({ headers, signature, payload }) => {
      const entry: MockWebhookDelivery = {
        id: randomUUID(),
        receivedAt: new Date().toISOString(),
        headers,
        signature,
        payload,
      };
      deliveries.unshift(entry);
      if (deliveries.length > cap) {
        deliveries.length = cap;
      }
      if (redis !== undefined && redis.status !== 'end') {
        try {
          const pipeline = redis.pipeline();
          pipeline.lpush(redisKey, JSON.stringify(entry));
          pipeline.ltrim(redisKey, 0, cap - 1);
          pipeline.expire(redisKey, MOCK_WEBHOOK_TTL_SECONDS);
          await pipeline.exec();
        } catch {
          // Keep in-memory ring buffer fallback on transient Redis failure.
        }
      }
      return entry;
    },
    list: async () => {
      if (redis !== undefined && redis.status !== 'end') {
        try {
          const rawItems = await redis.lrange(redisKey, 0, cap - 1);
          const parsed: MockWebhookDelivery[] = [];
          for (const raw of rawItems) {
            try {
              parsed.push(JSON.parse(raw) as MockWebhookDelivery);
            } catch {
              // Skip corrupt entry
            }
          }
          syncInMemory(parsed);
          return parsed;
        } catch {
          // Fall back to in-memory copy
        }
      }
      return [...deliveries];
    },
    clear: async () => {
      deliveries.length = 0;
      if (redis !== undefined && redis.status !== 'end') {
        try {
          await redis.del(redisKey);
        } catch {
          // Ignore Redis cleanup failure in fallback mode.
        }
      }
    },
    size: () => deliveries.length,
  };
}

export interface RegisterMockWebhookRoutesOptions {
  readonly store: MockWebhookStore;
  readonly webhookSigningSecret: string;
  readonly authGuards?: AuthGuards;
}

function pickStringHeaders(raw: Readonly<Record<string, unknown>>): Record<string, string> {
  const selected: Record<string, string> = {};
  const allowedKeys = [
    'content-type',
    'x-canaryforge-signature',
    'x-canaryforge-event',
    'x-canaryforge-attempt',
  ];
  for (const key of allowedKeys) {
    const value = raw[key];
    if (typeof value === 'string') {
      selected[key] = value;
    }
  }
  return selected;
}

function verifySignatureConstantTime(
  secret: string,
  rawBody: string,
  providedHeader: string | null,
): boolean {
  if (providedHeader === null || providedHeader.trim() === '') {
    return false;
  }
  const expected = computeWebhookSignature(secret, rawBody);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(providedHeader.trim(), 'utf8');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, providedBuf);
}

export function registerMockWebhookRoutes(
  app: FastifyInstance,
  options: RegisterMockWebhookRoutesOptions,
): void {
  const { store, webhookSigningSecret, authGuards } = options;

  // Encapsulate raw-body JSON parsing so HMAC-SHA256 verifies exact wire bytes without
  // altering body parsing for any other route.
  void app.register(async (scope) => {
    await Promise.resolve();
    const rawBodies = new WeakMap<object, string>();

    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
      const raw = typeof body === 'string' ? body : body.toString('utf8');
      rawBodies.set(request, raw);
      if (raw.trim() === '') {
        done(null, {});
        return;
      }
      try {
        done(null, JSON.parse(raw) as unknown);
      } catch (error: unknown) {
        done(error instanceof Error ? error : new Error('Invalid JSON payload'));
      }
    });

    scope.post(MOCK_WEBHOOK_PATH, async (request, reply) => {
      const headers = pickStringHeaders(request.headers);
      const signature = headers['x-canaryforge-signature'] ?? null;
      const rawBody =
        rawBodies.get(request) ??
        (typeof request.body === 'string' ? request.body : JSON.stringify(request.body ?? {}));

      if (!verifySignatureConstantTime(webhookSigningSecret, rawBody, signature)) {
        throw AppError.unauthorized('Missing or invalid X-CanaryForge-Signature header');
      }

      const delivery = await store.record({
        headers,
        signature,
        payload: request.body,
      });
      return reply.code(202).send({
        accepted: true,
        deliveryId: delivery.id,
        receivedAt: delivery.receivedAt,
      });
    });

    if (authGuards !== undefined) {
      scope.get(
        `${MOCK_WEBHOOK_PATH}/deliveries`,
        { preHandler: [authGuards.authenticate] },
        async () => ({
          data: await store.list(),
        }),
      );

      scope.delete(
        `${MOCK_WEBHOOK_PATH}/deliveries`,
        { preHandler: [authGuards.authenticate, authGuards.requireRoles('ADMIN', 'DEVELOPER')] },
        async () => {
          await store.clear();
          return { data: { cleared: true } };
        },
      );
    }
  });
}
