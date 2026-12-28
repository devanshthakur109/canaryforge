import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { AuthGuards } from '../auth/guards.js';

export const MOCK_WEBHOOK_PATH = '/api/v1/webhooks/mock-receiver';
export const DEFAULT_MOCK_WEBHOOK_MAX_DELIVERIES = 50;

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
  }) => MockWebhookDelivery;
  readonly list: () => readonly MockWebhookDelivery[];
  readonly clear: () => void;
  readonly size: () => number;
}

export function createMockWebhookStore(
  maxDeliveries: number = DEFAULT_MOCK_WEBHOOK_MAX_DELIVERIES,
): MockWebhookStore {
  const cap = Math.max(1, Math.min(500, Math.floor(maxDeliveries)));
  const deliveries: MockWebhookDelivery[] = [];

  return {
    record: ({ headers, signature, payload }) => {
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
      return entry;
    },
    list: () => [...deliveries],
    clear: () => {
      deliveries.length = 0;
    },
    size: () => deliveries.length,
  };
}

export interface RegisterMockWebhookRoutesOptions {
  readonly store: MockWebhookStore;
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

export function registerMockWebhookRoutes(
  app: FastifyInstance,
  options: RegisterMockWebhookRoutesOptions,
): void {
  const { store, authGuards } = options;

  app.post(MOCK_WEBHOOK_PATH, async (request, reply) => {
    const headers = pickStringHeaders(request.headers);
    const signature = headers['x-canaryforge-signature'] ?? null;
    const delivery = store.record({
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
    app.get(`${MOCK_WEBHOOK_PATH}/deliveries`, { preHandler: [authGuards.authenticate] }, () => ({
      data: store.list(),
    }));

    app.delete(
      `${MOCK_WEBHOOK_PATH}/deliveries`,
      { preHandler: [authGuards.authenticate, authGuards.requireRoles('ADMIN', 'DEVELOPER')] },
      () => {
        store.clear();
        return { data: { cleared: true } };
      },
    );
  }
}
