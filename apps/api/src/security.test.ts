import { parseDotEnv, parseEnv } from '@canaryforge/shared';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createMockWebhookStore, MOCK_WEBHOOK_PATH } from './canary/mock-webhook.js';
import { computeWebhookSignature } from './canary/rollback-engine.js';
import { disconnectDatabase, getPrismaClient } from './db/prisma.js';
import { connectRedis, createRedisClient, disconnectRedis } from './db/redis.js';
import { resolveWebhookSigningSecret } from './secrets/crypto.js';
import { assertSafeEgressUrl, assertSafeEgressUrlSync } from './security/ssrf.js';
import { createLoadGenerator } from './simulator/load-generator.js';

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

function buildTestEnv(overrides: Readonly<Record<string, string | undefined>> = {}) {
  return parseEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL:
      process.env['DATABASE_URL'] ??
      'postgresql://canaryforge:canaryforge_local_dev@127.0.0.1:5432/canaryforge',
    REDIS_URL: process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379',
    JWT_ACCESS_SECRET: 'security-test-access-secret-at-least-32-chars',
    JWT_REFRESH_SECRET: 'security-test-refresh-secret-at-least-32-chars',
    SECRETS_MASTER_KEY: 'security-test-master-secret-at-least-32-chars',
    ...overrides,
  });
}

describe('v3.0 Security Hardening Suite', () => {
  const env = buildTestEnv();
  const prisma = getPrismaClient();
  const redis = createRedisClient({
    redisUrl: env.REDIS_URL,
    ...(env.REDIS_PASSWORD !== undefined ? { password: env.REDIS_PASSWORD } : {}),
  });

  afterAll(async () => {
    await disconnectRedis(redis);
    await disconnectDatabase(prisma);
  });

  it('blocks SSRF targets across IPv4/IPv6 metadata, RFC1918, mapped IPv6, DNS rebinding, and loopback when disallowed', async () => {
    const blockedUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/internal',
      'http://192.168.1.5/admin',
      'http://172.16.0.10:8080/hook',
      'http://100.64.0.1/cgnat',
      'http://[::ffff:169.254.169.254]/meta',
      'http://[::ffff:10.0.0.1]/priv',
      'http://[fd00:ec2::254]/aws-v6',
      'http://[fe80::1]/ll',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://user:pass@example.com/hook',
      'file:///etc/passwd',
    ];

    for (const url of blockedUrls) {
      await expect(assertSafeEgressUrl(url, { allowLoopback: true })).rejects.toMatchObject({
        statusCode: 400,
      });
    }

    await expect(
      assertSafeEgressUrl('http://127.0.0.1:4000/hook', { allowLoopback: false }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      assertSafeEgressUrl('http://[::1]:4000/hook', { allowLoopback: false }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      assertSafeEgressUrl('http://localhost:4000/hook', { allowLoopback: false }),
    ).rejects.toMatchObject({ statusCode: 400 });

    // DNS-resolved private IP must be rejected even with public-looking hostname
    await expect(
      assertSafeEgressUrl('https://evil.example.com/hook', {
        allowLoopback: false,
        dnsLookup: () => Promise.resolve([{ address: '10.0.0.2', family: 4 }]),
      }),
    ).rejects.toMatchObject({ statusCode: 400 });

    // Public DNS result passes cleanly
    const safe = await assertSafeEgressUrl('https://hooks.example.com/canary', {
      allowLoopback: false,
      dnsLookup: () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
    });
    expect(safe.hostname).toBe('hooks.example.com');

    // Sync guard used by load generator blocks metadata IPs directly
    expect(() =>
      assertSafeEgressUrlSync('http://169.254.169.254/meta', { allowLoopback: true }),
    ).toThrow(/restricted|blocked/i);
    const loadGen = createLoadGenerator({
      defaultProxyBaseUrl: 'http://127.0.0.1:8080',
      allowLoopback: true,
    });
    expect(() =>
      loadGen.startLoadBurst(randomUUID(), 'demo', {
        targetBaseUrl: 'http://169.254.169.254',
      }),
    ).toThrow(/restricted|blocked/i);
    loadGen.stopAllLoadGenerators();
  });

  it('derives an isolated deterministic webhook signing key instead of reusing SECRETS_MASTER_KEY', () => {
    const derivedA = resolveWebhookSigningSecret({ SECRETS_MASTER_KEY: env.SECRETS_MASTER_KEY });
    const derivedB = resolveWebhookSigningSecret({ SECRETS_MASTER_KEY: env.SECRETS_MASTER_KEY });
    expect(derivedA).toBe(derivedB);
    expect(derivedA).not.toBe(env.SECRETS_MASTER_KEY);
    expect(derivedA).toMatch(/^[a-f0-9]{64}$/);

    const explicitSecret = 'explicit-dedicated-webhook-signing-secret-32chars';
    expect(
      resolveWebhookSigningSecret({
        SECRETS_MASTER_KEY: env.SECRETS_MASTER_KEY,
        WEBHOOK_SIGNING_SECRET: explicitSecret,
      }),
    ).toBe(explicitSecret);
  });

  it('enforces atomic Redis rate limiting with 429 and Retry-After headers', async () => {
    await connectRedis(redis);
    const app = await buildApp({
      env,
      prisma,
      redis,
      rateLimitConfig: { login: { max: 2, windowMs: 30_000 } },
      checkDatabase: () => Promise.resolve({ ok: true, latencyMs: 1 }),
      checkRedis: () => Promise.resolve({ ok: true, latencyMs: 1 }),
    });

    const uniqueEmail = `rl-${randomUUID().slice(0, 8)}@canaryforge.local`;
    try {
      const r1 = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: uniqueEmail, password: 'WrongPassword123!' },
      });
      expect(r1.statusCode).toBe(401);
      expect(r1.headers['x-ratelimit-limit']).toBe('2');
      expect(r1.headers['x-ratelimit-remaining']).toBe('1');

      const r2 = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: uniqueEmail, password: 'WrongPassword123!' },
      });
      expect(r2.statusCode).toBe(401);
      expect(r2.headers['x-ratelimit-remaining']).toBe('0');

      const r3 = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: uniqueEmail, password: 'WrongPassword123!' },
      });
      expect(r3.statusCode).toBe(429);
      expect(r3.headers['retry-after']).toBeDefined();
      expect(JSON.parse(r3.body)).toMatchObject({
        error: { code: 'RATE_LIMITED' },
      });
    } finally {
      await redis.del(`canaryforge:rl:login:127.0.0.1:${uniqueEmail}`);
      await app.close();
    }
  });

  it('verifies HMAC signatures on mock webhook receiver and hides it in production', async () => {
    await connectRedis(redis);
    const signingSecret = resolveWebhookSigningSecret(env);
    const storeKey = `canaryforge:test:mock-wh:${randomUUID().slice(0, 8)}`;
    const store = createMockWebhookStore({ maxDeliveries: 10, redis, redisKey: storeKey });
    const app = await buildApp({
      env,
      prisma,
      redis,
      mockWebhookStore: store,
      checkDatabase: () => Promise.resolve({ ok: true, latencyMs: 1 }),
      checkRedis: () => Promise.resolve({ ok: true, latencyMs: 1 }),
    });

    const prodEnv = buildTestEnv({
      NODE_ENV: 'production',
      POSTGRES_PASSWORD: 'strong-ci-prod-password-1234',
      JWT_ACCESS_SECRET: 'prod-unique-access-secret-key-at-least-32-chars',
      JWT_REFRESH_SECRET: 'prod-unique-refresh-secret-key-at-least-32-chars',
      SECRETS_MASTER_KEY: 'prod-unique-master-secret-key-at-least-32-chars',
      WEBHOOK_SIGNING_SECRET: 'prod-unique-webhook-secret-key-at-least-32-chars',
    });
    const prodApp = await buildApp({
      env: prodEnv,
      prisma,
      redis,
      checkDatabase: () => Promise.resolve({ ok: true, latencyMs: 1 }),
      checkRedis: () => Promise.resolve({ ok: true, latencyMs: 1 }),
    });

    try {
      const payload = JSON.stringify({ event: 'canary.rollback', incidentId: 'inc-1' });

      // Missing signature -> 401
      const unsigned = await app.inject({
        method: 'POST',
        url: MOCK_WEBHOOK_PATH,
        headers: { 'content-type': 'application/json' },
        payload,
      });
      expect(unsigned.statusCode).toBe(401);

      // Tampered signature -> 401
      const tampered = await app.inject({
        method: 'POST',
        url: MOCK_WEBHOOK_PATH,
        headers: {
          'content-type': 'application/json',
          'x-canaryforge-signature': computeWebhookSignature(signingSecret, '{"tampered":true}'),
        },
        payload,
      });
      expect(tampered.statusCode).toBe(401);

      // Valid signature -> 202 and persisted in Redis
      const valid = await app.inject({
        method: 'POST',
        url: MOCK_WEBHOOK_PATH,
        headers: {
          'content-type': 'application/json',
          'x-canaryforge-signature': computeWebhookSignature(signingSecret, payload),
        },
        payload,
      });
      expect(valid.statusCode).toBe(202);
      const list = await store.list();
      expect(list).toHaveLength(1);

      // Disabled entirely in production -> 404
      const prodRes = await prodApp.inject({
        method: 'POST',
        url: MOCK_WEBHOOK_PATH,
        headers: { 'content-type': 'application/json' },
        payload,
      });
      expect(prodRes.statusCode).toBe(404);
    } finally {
      await store.clear();
      await app.close();
      await prodApp.close();
    }
  });
});
