import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  apiErrorResponseSchema,
  authSessionResponseSchema,
  userPublicSchema,
  type AppEnv,
} from '@canaryforge/shared';
import { loadEnv } from '@canaryforge/shared/env-loader';
import type { FastifyInstance } from 'fastify';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runSeed } from '../prisma/seed.js';
import { buildApp } from './app.js';
import { createAuthGuards } from './auth/guards.js';
import { createJwtService, hashTokenSha256 } from './auth/jwt.js';
import { hashPassword, verifyPassword } from './auth/password.js';
import {
  AuditAction,
  UserRole,
  checkDatabaseHealth,
  connectDatabase,
  disconnectDatabase,
  getPrismaClient,
  type PrismaClient,
} from './db/prisma.js';
import { checkRedisHealth, connectRedis, createRedisClient, disconnectRedis } from './db/redis.js';
import type { Redis } from 'ioredis';

const repoRoot = resolve(import.meta.dirname, '../../..');

describe('Auth & RBAC', () => {
  let env: AppEnv;
  let prisma: PrismaClient;
  let redis: Redis;
  let app: FastifyInstance;
  const createdUserIds: string[] = [];
  const seededAdminEmail = `seed-admin-${randomUUID().slice(0, 8)}@canaryforge.local`;
  const seededAdminPassword = `AdminPass!${randomUUID().slice(0, 12)}`;

  beforeAll(async () => {
    env = loadEnv({ dotenvPath: resolve(repoRoot, '.env') });
    prisma = getPrismaClient({ databaseUrl: env.DATABASE_URL });
    redis = createRedisClient({
      redisUrl: env.REDIS_URL,
      ...(env.REDIS_PASSWORD !== undefined ? { password: env.REDIS_PASSWORD } : {}),
    });
    await connectDatabase(prisma);
    await connectRedis(redis);

    const seeded = await runSeed(prisma, {
      adminEmail: seededAdminEmail,
      adminPassword: seededAdminPassword,
      nodeEnv: 'test',
    });
    createdUserIds.push(seeded.adminUserId);

    app = await buildApp({
      env,
      prisma,
      redis,
      logger: false,
      checkDatabase: () => checkDatabaseHealth(prisma),
      checkRedis: () => checkRedisHealth(redis),
    });

    const authGuards = createAuthGuards(createJwtService(env), { redis });
    app.get(
      '/__test/rbac/admin-only',
      { preHandler: [authGuards.authenticate, authGuards.requireRoles(UserRole.ADMIN)] },
      () => ({ ok: true }),
    );
    app.get(
      '/__test/rbac/dev-or-admin',
      {
        preHandler: [
          authGuards.authenticate,
          authGuards.requireRoles(UserRole.ADMIN, UserRole.DEVELOPER),
        ],
      },
      () => ({ ok: true }),
    );
    app.get(
      '/__test/rbac/any-role',
      {
        preHandler: [
          authGuards.authenticate,
          authGuards.requireRoles(UserRole.ADMIN, UserRole.DEVELOPER, UserRole.VIEWER),
        ],
      },
      () => ({ ok: true }),
    );

    await app.ready();
  });

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await prisma.auditLog.deleteMany({
        where: { actorId: { in: createdUserIds } },
      });
      await prisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }
    await app.close();
    await disconnectRedis(redis);
    await disconnectDatabase(prisma);
  });

  it('hashes and verifies passwords with per-user scrypt salt and rejects malformed hashes', async () => {
    const hashA = await hashPassword('CorrectHorseBatteryStaple!');
    const hashB = await hashPassword('CorrectHorseBatteryStaple!');
    expect(hashA).not.toBe(hashB);
    expect(await verifyPassword('CorrectHorseBatteryStaple!', hashA)).toBe(true);
    expect(await verifyPassword('WrongPassword!', hashA)).toBe(false);
    expect(await verifyPassword('anything', 'invalid-hash-format')).toBe(false);
    expect(await verifyPassword('anything', 'scrypt$zz$00')).toBe(false);
  });

  it('logs in seeded admin via exact scrypt hasher and rejects wrong password with 401', async () => {
    const okRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: seededAdminEmail, password: seededAdminPassword },
    });
    expect(okRes.statusCode).toBe(200);
    const session = authSessionResponseSchema.parse(okRes.json());
    expect(session.user.role).toBe('ADMIN');
    expect(session.tokens.tokenType).toBe('Bearer');

    const badPassRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: seededAdminEmail, password: 'WrongPassword123!' },
    });
    expect(badPassRes.statusCode).toBe(401);
    expect(apiErrorResponseSchema.parse(badPassRes.json()).error.code).toBe('UNAUTHORIZED');

    const unknownUserRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'ghost@canaryforge.local', password: 'WrongPassword123!' },
    });
    expect(unknownUserRes.statusCode).toBe(401);

    const loginAudits = await prisma.auditLog.count({
      where: { actorId: session.user.id, action: AuditAction.AUTH_LOGIN },
    });
    expect(loginAudits).toBeGreaterThanOrEqual(1);
  });

  it('registers users as VIEWER, rejects duplicate emails with 409, and protects /me', async () => {
    const email = `viewer-${randomUUID().slice(0, 8)}@canaryforge.local`;
    const password = `ViewerPass!${randomUUID().slice(0, 12)}`;

    const regRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password, name: 'Test Viewer', role: 'ADMIN' },
    });
    expect(regRes.statusCode).toBe(201);
    const session = authSessionResponseSchema.parse(regRes.json());
    createdUserIds.push(session.user.id);
    // Client-supplied role must never escalate privileges.
    expect(session.user.role).toBe('VIEWER');

    const dupRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: email.toUpperCase(), password, name: 'Duplicate Viewer' },
    });
    expect(dupRes.statusCode).toBe(409);
    expect(apiErrorResponseSchema.parse(dupRes.json()).error.code).toBe('CONFLICT');

    const meOk = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${session.tokens.accessToken}` },
    });
    expect(meOk.statusCode).toBe(200);
    expect(userPublicSchema.parse(meOk.json<{ user: unknown }>().user).email).toBe(email);

    const meMissing = await app.inject({ method: 'GET', url: '/api/v1/auth/me' });
    expect(meMissing.statusCode).toBe(401);

    const meWithRefreshToken = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${session.tokens.refreshToken}` },
    });
    expect(meWithRefreshToken.statusCode).toBe(401);

    const expiredToken = await new SignJWT({
      email,
      role: 'VIEWER',
      type: 'access',
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(session.user.id)
      .setJti(randomUUID())
      .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(new TextEncoder().encode(env.JWT_ACCESS_SECRET));

    const meExpired = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${expiredToken}` },
    });
    expect(meExpired.statusCode).toBe(401);
  });

  it('rotates refresh tokens atomically, stores only SHA-256 hashes, and revokes all sessions on replay', async () => {
    const email = `rotate-${randomUUID().slice(0, 8)}@canaryforge.local`;
    const password = `RotatePass!${randomUUID().slice(0, 12)}`;

    const regRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password, name: 'Rotation Tester' },
    });
    const initial = authSessionResponseSchema.parse(regRes.json());
    createdUserIds.push(initial.user.id);

    const storedRow = await prisma.refreshToken.findUnique({
      where: { tokenHash: hashTokenSha256(initial.tokens.refreshToken) },
    });
    expect(storedRow).not.toBeNull();
    expect(storedRow?.tokenHash).not.toBe(initial.tokens.refreshToken);

    const rotateRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: initial.tokens.refreshToken },
    });
    expect(rotateRes.statusCode).toBe(200);
    const rotated = authSessionResponseSchema.parse(rotateRes.json());
    expect(rotated.tokens.refreshToken).not.toBe(initial.tokens.refreshToken);

    // Replaying the already-rotated refresh token must fail with 401 and revoke active sessions.
    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: initial.tokens.refreshToken },
    });
    expect(replayRes.statusCode).toBe(401);

    // Existing access token issued before replay MUST be rejected immediately (401).
    const meAfterReplay = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${rotated.tokens.accessToken}` },
    });
    expect(meAfterReplay.statusCode).toBe(401);

    // A brand-new login immediately after replay revocation MUST succeed.
    const freshLoginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password },
    });
    expect(freshLoginRes.statusCode).toBe(200);
    const freshSession = authSessionResponseSchema.parse(freshLoginRes.json());
    const meFresh = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${freshSession.tokens.accessToken}` },
    });
    expect(meFresh.statusCode).toBe(200);

    const followUpRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: rotated.tokens.refreshToken },
    });
    expect(followUpRes.statusCode).toBe(401);

    const activeCount = await prisma.refreshToken.count({
      where: { userId: initial.user.id, revokedAt: null },
    });
    expect(activeCount).toBe(0);

    const replayAudit = await prisma.auditLog.findFirst({
      where: { actorId: initial.user.id, action: AuditAction.AUTH_LOGOUT },
      orderBy: { createdAt: 'desc' },
    });
    expect(replayAudit).not.toBeNull();
    expect(JSON.stringify(replayAudit?.metadata)).toContain('refresh_token_reuse_detected');
  });

  it('revokes refresh tokens on logout and rejects subsequent refresh with 401', async () => {
    const email = `logout-${randomUUID().slice(0, 8)}@canaryforge.local`;
    const password = `LogoutPass!${randomUUID().slice(0, 12)}`;

    const regRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password, name: 'Logout Tester' },
    });
    const session = authSessionResponseSchema.parse(regRes.json());
    createdUserIds.push(session.user.id);

    const logoutRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { authorization: `Bearer ${session.tokens.accessToken}` },
      payload: { refreshToken: session.tokens.refreshToken },
    });
    expect(logoutRes.statusCode).toBe(200);

    const refreshAfterLogout = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: session.tokens.refreshToken },
    });
    expect(refreshAfterLogout.statusCode).toBe(401);

    // Single-session logout must immediately revoke the Bearer access token too (401).
    const meAfterLogout = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${session.tokens.accessToken}` },
    });
    expect(meAfterLogout.statusCode).toBe(401);

    // Subsequent fresh login works cleanly in the same second.
    const reloginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password },
    });
    expect(reloginRes.statusCode).toBe(200);
  });

  it('enforces RBAC role guards across ADMIN, DEVELOPER, and VIEWER', async () => {
    const jwtService = createJwtService(env);
    const makeToken = async (role: UserRole): Promise<string> => {
      const signed = await jwtService.signAccessToken({
        userId: randomUUID(),
        email: `${role.toLowerCase()}@canaryforge.local`,
        role,
      });
      return signed.token;
    };

    const [adminToken, devToken, viewerToken] = await Promise.all([
      makeToken(UserRole.ADMIN),
      makeToken(UserRole.DEVELOPER),
      makeToken(UserRole.VIEWER),
    ]);

    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/__test/rbac/admin-only',
          headers: { authorization: `Bearer ${adminToken}` },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/__test/rbac/admin-only',
          headers: { authorization: `Bearer ${devToken}` },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/__test/rbac/admin-only',
          headers: { authorization: `Bearer ${viewerToken}` },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/__test/rbac/dev-or-admin',
          headers: { authorization: `Bearer ${devToken}` },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/__test/rbac/dev-or-admin',
          headers: { authorization: `Bearer ${viewerToken}` },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/__test/rbac/any-role',
          headers: { authorization: `Bearer ${viewerToken}` },
        })
      ).statusCode,
    ).toBe(200);
  });
});
