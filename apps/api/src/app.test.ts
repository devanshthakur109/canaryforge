import { Writable } from 'node:stream';
import { resolve } from 'node:path';
import { apiErrorResponseSchema, type AppEnv } from '@canaryforge/shared';
import { loadEnv } from '@canaryforge/shared/env-loader';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildApp, createLoggerOptions } from './app.js';
import {
  Prisma,
  checkDatabaseHealth,
  connectDatabase,
  disconnectDatabase,
  getPrismaClient,
  type PrismaClient,
} from './db/prisma.js';
import { checkRedisHealth, connectRedis, disconnectRedis, getRedisClient } from './db/redis.js';
import { AppError } from './errors/app-error.js';
import type { Redis } from 'ioredis';

const repoRoot = resolve(import.meta.dirname, '../../..');

describe('Fastify API server bootstrap', () => {
  let env: AppEnv;
  let prisma: PrismaClient;
  let redis: Redis;
  let liveApp: FastifyInstance;

  beforeAll(async () => {
    env = loadEnv({ dotenvPath: resolve(repoRoot, '.env') });
    prisma = getPrismaClient({ databaseUrl: env.DATABASE_URL });
    redis = getRedisClient({
      redisUrl: env.REDIS_URL,
      ...(env.REDIS_PASSWORD !== undefined ? { password: env.REDIS_PASSWORD } : {}),
    });
    await connectDatabase(prisma);
    await connectRedis(redis);

    liveApp = await buildApp({
      env,
      logger: false,
      checkDatabase: () => checkDatabaseHealth(prisma),
      checkRedis: () => checkRedisHealth(redis),
    });
    await liveApp.ready();
  });

  afterAll(async () => {
    await liveApp.close();
    await disconnectRedis(redis);
    await disconnectDatabase(prisma);
  });

  it('serves GET /health with liveness payload and request ID propagation', async () => {
    const res = await liveApp.inject({
      method: 'GET',
      url: '/health',
      headers: { 'x-request-id': 'req-health-001' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-request-id']).toBe('req-health-001');
    const body = res.json<{
      status: string;
      service: string;
      uptimeSeconds: number;
      timestamp: string;
    }>();
    expect(body.status).toBe('ok');
    expect(body.service).toBe('canaryforge-api');
    expect(body.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);
  });

  it('serves GET /ready 200 against live Postgres 16 and Redis 7', async () => {
    const res = await liveApp.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      status: string;
      checks: { database: { status: string }; redis: { status: string } };
    }>();
    expect(body.status).toBe('ready');
    expect(body.checks.database.status).toBe('up');
    expect(body.checks.redis.status).toBe('up');
  });

  it('returns 503 on GET /ready when a dependency is degraded or times out', async () => {
    const degradedApp = await buildApp({
      env,
      logger: false,
      readinessTimeoutMs: 100,
      checkDatabase: () =>
        Promise.resolve({
          ok: false,
          latencyMs: 5,
          error: 'postgresql://secret-user:secret-pass@db/canaryforge failed',
        }),
      checkRedis: async () =>
        await new Promise((resolvePromise) => {
          setTimeout(() => {
            resolvePromise({ ok: true, latencyMs: 500 });
          }, 500);
        }),
    });
    try {
      await degradedApp.ready();
      const res = await degradedApp.inject({ method: 'GET', url: '/ready' });
      expect(res.statusCode).toBe(503);
      const raw = res.body;
      expect(raw).not.toContain('secret-pass');
      const body = res.json<{
        status: string;
        checks: { database: { status: string }; redis: { status: string } };
      }>();
      expect(body.status).toBe('degraded');
      expect(body.checks.database.status).toBe('down');
      expect(body.checks.redis.status).toBe('down');
    } finally {
      await degradedApp.close();
    }
  });

  it('returns standardized 404 envelope without echoing query parameters', async () => {
    const res = await liveApp.inject({
      method: 'GET',
      url: '/nonexistent?token=super-secret-query-token',
    });
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('super-secret-query-token');
    const parsed = apiErrorResponseSchema.parse(res.json());
    expect(parsed.error.code).toBe('NOT_FOUND');
    expect(parsed.error.requestId.length).toBeGreaterThan(0);
  });

  it('maps AppError, ZodError, Prisma errors, and unexpected 500s safely', async () => {
    const app = await buildApp({
      env,
      logger: false,
      checkDatabase: () => Promise.resolve({ ok: true, latencyMs: 1 }),
      checkRedis: () => Promise.resolve({ ok: true, latencyMs: 1 }),
    });

    app.get('/__test/app-error', () => {
      throw AppError.conflict('Project slug already exists');
    });
    app.get('/__test/zod-error', () => {
      z.object({ count: z.number().int().min(1) }).parse({ count: 0 });
      return { ok: true };
    });
    app.get('/__test/prisma-p2002', () => {
      throw new Prisma.PrismaClientKnownRequestError('Unique failed', {
        code: 'P2002',
        clientVersion: '6.19.3',
        meta: { target: ['slug'] },
      });
    });
    app.get('/__test/prisma-p2025', () => {
      throw new Prisma.PrismaClientKnownRequestError('Missing row', {
        code: 'P2025',
        clientVersion: '6.19.3',
      });
    });
    app.get('/__test/unexpected', () => {
      throw new Error('Sensitive DB credential leaked xyz-999');
    });

    try {
      await app.ready();

      const rApp = await app.inject({ method: 'GET', url: '/__test/app-error' });
      expect(rApp.statusCode).toBe(409);
      expect(apiErrorResponseSchema.parse(rApp.json()).error.code).toBe('CONFLICT');

      const rZod = await app.inject({ method: 'GET', url: '/__test/zod-error' });
      expect(rZod.statusCode).toBe(400);
      const zodBody = apiErrorResponseSchema.parse(rZod.json());
      expect(zodBody.error.code).toBe('VALIDATION_ERROR');
      expect(zodBody.error.details?.[0]?.field).toBe('count');

      const rP2002 = await app.inject({ method: 'GET', url: '/__test/prisma-p2002' });
      expect(rP2002.statusCode).toBe(409);
      expect(apiErrorResponseSchema.parse(rP2002.json()).error.code).toBe('CONFLICT');

      const rP2025 = await app.inject({ method: 'GET', url: '/__test/prisma-p2025' });
      expect(rP2025.statusCode).toBe(404);
      expect(apiErrorResponseSchema.parse(rP2025.json()).error.code).toBe('NOT_FOUND');

      const r500 = await app.inject({ method: 'GET', url: '/__test/unexpected' });
      expect(r500.statusCode).toBe(500);
      expect(r500.body).not.toContain('xyz-999');
      const err500 = apiErrorResponseSchema.parse(r500.json());
      expect(err500.error.code).toBe('INTERNAL_ERROR');
      expect(err500.error.message).toBe('Internal server error');
    } finally {
      await app.close();
    }
  });

  it('sets CORS allow-origin for configured WEB_ORIGIN and redacts sensitive fields in Pino logs', async () => {
    const corsRes = await liveApp.inject({
      method: 'OPTIONS',
      url: '/health',
      headers: {
        origin: env.WEB_ORIGIN,
        'access-control-request-method': 'GET',
      },
    });
    expect(corsRes.headers['access-control-allow-origin']).toBe(env.WEB_ORIGIN);

    const chunks: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk.toString('utf8'));
        callback();
      },
    });

    const baseLoggerOptions = createLoggerOptions({ ...env, LOG_LEVEL: 'info' });
    const loggedApp = await buildApp({
      env: { ...env, LOG_LEVEL: 'info' },
      logger: { ...baseLoggerOptions, stream: sink },
      checkDatabase: () => Promise.resolve({ ok: true, latencyMs: 1 }),
      checkRedis: () => Promise.resolve({ ok: true, latencyMs: 1 }),
    });
    loggedApp.get('/__test/log', (req) => {
      req.log.info({ password: 'my-secret-password', token: 'my-jwt-token' }, 'redact-check');
      return { ok: true };
    });

    try {
      await loggedApp.ready();
      await loggedApp.inject({
        method: 'GET',
        url: '/__test/log',
        headers: {
          authorization: 'Bearer secret-bearer-token',
          cookie: 'session=secret-cookie',
        },
      });
      const logOutput = chunks.join('');
      expect(logOutput).not.toContain('my-secret-password');
      expect(logOutput).not.toContain('my-jwt-token');
      expect(logOutput).not.toContain('secret-bearer-token');
      expect(logOutput).not.toContain('secret-cookie');
      expect(logOutput).toContain('[REDACTED]');
    } finally {
      await loggedApp.close();
    }
  });
});
