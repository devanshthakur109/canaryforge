import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { apiErrorResponseSchema, secretMetadataSchema, type AppEnv } from '@canaryforge/shared';
import { loadEnv } from '@canaryforge/shared/env-loader';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createJwtService } from './auth/jwt.js';
import {
  AuditAction,
  UserRole,
  checkDatabaseHealth,
  connectDatabase,
  disconnectDatabase,
  getPrismaClient,
  type PrismaClient,
} from './db/prisma.js';
import { SecretDecryptionError, decryptSecret, encryptSecret } from './secrets/crypto.js';
import {
  createSecretsService,
  isForbiddenSecretKey,
  type SecretsService,
} from './secrets/service.js';

const repoRoot = resolve(import.meta.dirname, '../../..');

describe('AES-256-GCM secrets crypto unit tests', () => {
  const masterKey = 'k'.repeat(48);
  const altMasterKey = 'm'.repeat(48);
  const projectId = '11111111-1111-4111-8111-111111111111';
  const otherProjectId = '22222222-2222-4222-8222-222222222222';

  it('round-trips encryption/decryption and uses a fresh random IV on every write', () => {
    const plaintext = 'pg://user:p@ss🚀multiline\nline2';
    const first = encryptSecret(plaintext, masterKey, {
      projectId,
      key: 'DATABASE_URL',
      keyVersion: 1,
    });
    const second = encryptSecret(plaintext, masterKey, {
      projectId,
      key: 'DATABASE_URL',
      keyVersion: 1,
    });

    expect(first.iv).not.toBe(second.iv);
    expect(first.ciphertext).not.toBe(second.ciphertext);
    expect(Buffer.from(first.iv, 'base64')).toHaveLength(12);
    expect(Buffer.from(first.authTag, 'base64')).toHaveLength(16);

    expect(decryptSecret(first, masterKey, { projectId, key: 'DATABASE_URL' })).toBe(plaintext);
    expect(decryptSecret(second, masterKey, { projectId, key: 'DATABASE_URL' })).toBe(plaintext);
  });

  it('rejects tampered ciphertext, authTag, IV, wrong key, or swapped AAD context', () => {
    const encrypted = encryptSecret('top-secret-value', masterKey, {
      projectId,
      key: 'API_KEY',
      keyVersion: 1,
    });

    const flipFirstByte = (b64: string): string => {
      const buf = Buffer.from(b64, 'base64');
      buf[0] = (buf[0] ?? 0) ^ 0xff;
      return buf.toString('base64');
    };

    expect(() =>
      decryptSecret({ ...encrypted, ciphertext: flipFirstByte(encrypted.ciphertext) }, masterKey, {
        projectId,
        key: 'API_KEY',
      }),
    ).toThrow(SecretDecryptionError);

    expect(() =>
      decryptSecret({ ...encrypted, authTag: flipFirstByte(encrypted.authTag) }, masterKey, {
        projectId,
        key: 'API_KEY',
      }),
    ).toThrow(SecretDecryptionError);

    expect(() =>
      decryptSecret({ ...encrypted, iv: flipFirstByte(encrypted.iv) }, masterKey, {
        projectId,
        key: 'API_KEY',
      }),
    ).toThrow(SecretDecryptionError);

    expect(() => decryptSecret(encrypted, altMasterKey, { projectId, key: 'API_KEY' })).toThrow(
      SecretDecryptionError,
    );

    expect(() =>
      decryptSecret(encrypted, masterKey, { projectId: otherProjectId, key: 'API_KEY' }),
    ).toThrow(SecretDecryptionError);

    expect(() => decryptSecret(encrypted, masterKey, { projectId, key: 'DIFFERENT_KEY' })).toThrow(
      SecretDecryptionError,
    );

    expect(() =>
      decryptSecret({ ...encrypted, iv: Buffer.alloc(8).toString('base64') }, masterKey, {
        projectId,
        key: 'API_KEY',
      }),
    ).toThrow(SecretDecryptionError);
  });
});

describe('Secrets Vault API & persistence integration', () => {
  let env: AppEnv;
  let prisma: PrismaClient;
  let app: FastifyInstance;
  let secretsService: SecretsService;

  let projectId: string;
  let adminId: string;
  let devId: string;
  let adminToken: string;
  let devToken: string;
  let viewerToken: string;
  const createdActorIds: string[] = [];
  const createdProjectIds: string[] = [];

  beforeAll(async () => {
    env = loadEnv({ dotenvPath: resolve(repoRoot, '.env') });
    prisma = getPrismaClient({ databaseUrl: env.DATABASE_URL });
    await connectDatabase(prisma);

    const suffix = randomUUID().slice(0, 8);
    const [admin, dev, viewer, project] = await Promise.all([
      prisma.user.create({
        data: {
          email: `vault-admin-${suffix}@canaryforge.local`,
          name: 'Vault Admin',
          passwordHash: 'scrypt$00000000000000000000000000000000$00',
          role: UserRole.ADMIN,
        },
        select: { id: true, email: true, role: true },
      }),
      prisma.user.create({
        data: {
          email: `vault-dev-${suffix}@canaryforge.local`,
          name: 'Vault Dev',
          passwordHash: 'scrypt$00000000000000000000000000000000$00',
          role: UserRole.DEVELOPER,
        },
        select: { id: true, email: true, role: true },
      }),
      prisma.user.create({
        data: {
          email: `vault-viewer-${suffix}@canaryforge.local`,
          name: 'Vault Viewer',
          passwordHash: 'scrypt$00000000000000000000000000000000$00',
          role: UserRole.VIEWER,
        },
        select: { id: true, email: true, role: true },
      }),
      prisma.project.create({
        data: {
          name: 'Vault Test Project',
          slug: `vault-test-${suffix}`,
        },
        select: { id: true },
      }),
    ]);

    adminId = admin.id;
    devId = dev.id;
    projectId = project.id;
    createdActorIds.push(admin.id, dev.id, viewer.id);
    createdProjectIds.push(project.id);

    const jwtService = createJwtService(env);
    [adminToken, devToken, viewerToken] = await Promise.all([
      jwtService
        .signAccessToken({ userId: admin.id, email: admin.email, role: admin.role })
        .then((t) => t.token),
      jwtService
        .signAccessToken({ userId: dev.id, email: dev.email, role: dev.role })
        .then((t) => t.token),
      jwtService
        .signAccessToken({ userId: viewer.id, email: viewer.email, role: viewer.role })
        .then((t) => t.token),
    ]);

    secretsService = createSecretsService({
      prisma,
      masterKey: env.SECRETS_MASTER_KEY,
    });

    app = await buildApp({
      env,
      prisma,
      logger: false,
      checkDatabase: () => checkDatabaseHealth(prisma),
      checkRedis: () => Promise.resolve({ ok: true, latencyMs: 1 }),
    });
    await app.ready();
  });

  afterAll(async () => {
    if (createdActorIds.length > 0) {
      await prisma.auditLog.deleteMany({ where: { actorId: { in: createdActorIds } } });
    }
    if (createdProjectIds.length > 0) {
      await prisma.project.deleteMany({ where: { id: { in: createdProjectIds } } });
    }
    if (createdActorIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdActorIds } } });
    }
    await app.close();
    await disconnectDatabase(prisma);
  });

  it('enforces auth (401), RBAC (403 for VIEWER), and 404 on unknown project', async () => {
    const missingProjectId = randomUUID();

    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/secrets` }))
        .statusCode,
    ).toBe(401);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/projects/${projectId}/secrets`,
          headers: { authorization: `Bearer ${viewerToken}` },
          payload: { key: 'BLOCKED_KEY', value: 'nope' },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/v1/projects/${projectId}/secrets/BLOCKED_KEY`,
          headers: { authorization: `Bearer ${viewerToken}` },
          payload: { value: 'nope' },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/v1/projects/${projectId}/secrets/BLOCKED_KEY`,
          headers: { authorization: `Bearer ${viewerToken}` },
        })
      ).statusCode,
    ).toBe(403);

    const notFoundRes = await app.inject({
      method: 'GET',
      url: `/api/v1/projects/${missingProjectId}/secrets`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(notFoundRes.statusCode).toBe(404);
    expect(apiErrorResponseSchema.parse(notFoundRes.json()).error.code).toBe('NOT_FOUND');
  });

  it('creates, rotates, lists metadata only, decrypts internally, deletes, and never logs plaintext', async () => {
    const v1Plain = 'super-sensitive-db-secret-v1-xyz';
    const v2Plain = 'rotated-db-secret-v2-abc';

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/secrets`,
      headers: { authorization: `Bearer ${devToken}` },
      payload: {
        key: 'STRIPE_WEBHOOK_SECRET',
        value: v1Plain,
        description: 'Local mock webhook secret',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const createdMeta = secretMetadataSchema.parse(createRes.json<{ secret: unknown }>().secret);
    expect(createdMeta.version).toBe(1);
    expect(createRes.body).not.toContain(v1Plain);

    const storedV1 = await prisma.secret.findUniqueOrThrow({
      where: { projectId_key: { projectId, key: 'STRIPE_WEBHOOK_SECRET' } },
    });
    expect(storedV1.ciphertext).not.toContain(v1Plain);
    expect(Buffer.from(storedV1.iv, 'base64')).toHaveLength(12);
    expect(Buffer.from(storedV1.authTag, 'base64')).toHaveLength(16);

    // Rotate via PUT as ADMIN and verify version bump + fresh IV.
    const rotateRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/projects/${projectId}/secrets/STRIPE_WEBHOOK_SECRET`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { value: v2Plain },
    });
    expect(rotateRes.statusCode).toBe(200);
    const rotatedMeta = secretMetadataSchema.parse(rotateRes.json<{ secret: unknown }>().secret);
    expect(rotatedMeta.version).toBe(2);
    expect(rotatedMeta.description).toBe('Local mock webhook secret');

    const storedV2 = await prisma.secret.findUniqueOrThrow({
      where: { projectId_key: { projectId, key: 'STRIPE_WEBHOOK_SECRET' } },
    });
    expect(storedV2.iv).not.toBe(storedV1.iv);
    expect(storedV2.ciphertext).not.toContain(v2Plain);

    // VIEWER can list strictly metadata only.
    const listRes = await app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/secrets`,
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).not.toContain(v1Plain);
    expect(listRes.body).not.toContain(v2Plain);
    expect(listRes.body).not.toContain('ciphertext');
    expect(listRes.body).not.toContain('authTag');
    const listed = listRes.json<{ secrets: unknown[] }>().secrets;
    expect(listed).toHaveLength(1);
    expect(secretMetadataSchema.parse(listed[0]).key).toBe('STRIPE_WEBHOOK_SECRET');

    // Internal decryption helper returns exact plaintext map for Part 11 container injection.
    const decryptedMap = await secretsService.getDecryptedSecretsMap(projectId);
    expect(decryptedMap).toEqual({ STRIPE_WEBHOOK_SECRET: v2Plain });

    // Delete as ADMIN and verify removal + 404 on repeat delete.
    const deleteRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/projects/${projectId}/secrets/STRIPE_WEBHOOK_SECRET`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(deleteRes.statusCode).toBe(200);
    expect(await secretsService.getDecryptedSecretsMap(projectId)).toEqual({});

    const deleteAgainRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/projects/${projectId}/secrets/STRIPE_WEBHOOK_SECRET`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(deleteAgainRes.statusCode).toBe(404);

    // Audit logs record CREATE, UPDATE, DELETE with zero plaintext leakage.
    const logs = await prisma.auditLog.findMany({
      where: {
        actorId: { in: [adminId, devId] },
        action: {
          in: [AuditAction.SECRET_CREATED, AuditAction.SECRET_UPDATED, AuditAction.SECRET_DELETED],
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    expect(logs.map((l) => l.action)).toEqual([
      AuditAction.SECRET_CREATED,
      AuditAction.SECRET_UPDATED,
      AuditAction.SECRET_DELETED,
    ]);
    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain(v1Plain);
    expect(serializedLogs).not.toContain(v2Plain);
    expect(serializedLogs).not.toContain(storedV1.ciphertext);
    expect(serializedLogs).not.toContain(storedV2.ciphertext);
  });

  it('rejects forbidden container runtime env-var keys with 400 Bad Request', async () => {
    expect(isForbiddenSecretKey('LD_PRELOAD')).toBe(true);
    expect(isForbiddenSecretKey('node_options')).toBe(true);
    expect(isForbiddenSecretKey('DYLD_INSERT_LIBRARIES')).toBe(true);
    expect(isForbiddenSecretKey('CANARYFORGE_INTERNAL')).toBe(true);
    expect(isForbiddenSecretKey('STRIPE_API_KEY')).toBe(false);

    for (const forbiddenKey of ['LD_PRELOAD', 'NODE_OPTIONS', 'PATH']) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${projectId}/secrets`,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { key: forbiddenKey, value: 'malicious-value' },
      });
      expect(res.statusCode).toBe(400);
    }
  });
});
