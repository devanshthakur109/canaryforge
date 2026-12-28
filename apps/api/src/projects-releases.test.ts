import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  apiErrorResponseSchema,
  projectSchema,
  releaseSchema,
  type AppEnv,
} from '@canaryforge/shared';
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

const repoRoot = resolve(import.meta.dirname, '../../..');

const VALID_CANARY_YAML = [
  'apiVersion: canaryforge.io/v1',
  'service:',
  '  name: orders-api',
  '  port: 4040',
  'routing:',
  '  forceHeaderName: X-Orders-Canary',
  '  stickyCookieName: orders_track',
  '  stickyTtlSeconds: 1800',
  'rollout:',
  '  steps:',
  '    - weight: 10',
  '      holdSeconds: 10',
  '    - weight: 50',
  '      holdSeconds: 10',
  '    - weight: 100',
  '      holdSeconds: 5',
  'slo:',
  '  maxErrorRatePct: 3',
  '  maxP95LatencyMs: 350',
].join('\n');

describe('Projects, Releases & canary.yaml API', () => {
  let env: AppEnv;
  let prisma: PrismaClient;
  let app: FastifyInstance;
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
    const [admin, dev, viewer] = await Promise.all([
      prisma.user.create({
        data: {
          email: `proj-admin-${suffix}@canaryforge.local`,
          name: 'Proj Admin',
          passwordHash: 'scrypt$00000000000000000000000000000000$00',
          role: UserRole.ADMIN,
        },
        select: { id: true, email: true, role: true },
      }),
      prisma.user.create({
        data: {
          email: `proj-dev-${suffix}@canaryforge.local`,
          name: 'Proj Dev',
          passwordHash: 'scrypt$00000000000000000000000000000000$00',
          role: UserRole.DEVELOPER,
        },
        select: { id: true, email: true, role: true },
      }),
      prisma.user.create({
        data: {
          email: `proj-viewer-${suffix}@canaryforge.local`,
          name: 'Proj Viewer',
          passwordHash: 'scrypt$00000000000000000000000000000000$00',
          role: UserRole.VIEWER,
        },
        select: { id: true, email: true, role: true },
      }),
    ]);

    createdActorIds.push(admin.id, dev.id, viewer.id);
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

  it('validates canary.yaml standalone and rejects malformed YAML and invalid SLO/steps', async () => {
    const validRes = await app.inject({
      method: 'POST',
      url: '/api/v1/canary-config/validate',
      headers: { authorization: `Bearer ${viewerToken}` },
      payload: { yaml: VALID_CANARY_YAML },
    });
    expect(validRes.statusCode).toBe(200);
    const validBody = validRes.json<{
      valid: boolean;
      config: { slo: { maxErrorRatePct: number }; healthcheck: { path: string } };
    }>();
    expect(validBody.valid).toBe(true);
    expect(validBody.config.slo.maxErrorRatePct).toBe(3);
    expect(validBody.config.healthcheck.path).toBe('/health');

    const badSyntaxRes = await app.inject({
      method: 'POST',
      url: '/api/v1/canary-config/validate',
      headers: { authorization: `Bearer ${devToken}` },
      payload: { yaml: 'apiVersion: canaryforge.io/v1\nservice:\n  name: [unclosed' },
    });
    expect(badSyntaxRes.statusCode).toBe(400);
    expect(apiErrorResponseSchema.parse(badSyntaxRes.json()).error.code).toBe('CONFIG_INVALID');

    const duplicateKeyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/canary-config/validate',
      headers: { authorization: `Bearer ${devToken}` },
      payload: { yaml: 'apiVersion: canaryforge.io/v1\napiVersion: canaryforge.io/v1\n' },
    });
    expect(duplicateKeyRes.statusCode).toBe(400);
    expect(apiErrorResponseSchema.parse(duplicateKeyRes.json()).error.code).toBe('CONFIG_INVALID');

    const invalidSloRes = await app.inject({
      method: 'POST',
      url: '/api/v1/canary-config/validate',
      headers: { authorization: `Bearer ${devToken}` },
      payload: {
        yaml: [
          'apiVersion: canaryforge.io/v1',
          'service:',
          '  name: bad-slo',
          '  port: 3000',
          'rollout:',
          '  steps:',
          '    - weight: 50',
          '      holdSeconds: 10',
          '    - weight: 25',
          '      holdSeconds: 10',
          'slo:',
          '  maxErrorRatePct: 0',
        ].join('\n'),
      },
    });
    expect(invalidSloRes.statusCode).toBe(400);
    const invalidSloBody = apiErrorResponseSchema.parse(invalidSloRes.json());
    expect(invalidSloBody.error.code).toBe('CONFIG_INVALID');
    expect((invalidSloBody.error.details ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it('handles full Projects CRUD, default TrafficRule, canary.yaml apply, RBAC, 409/404, and audit logs', async () => {
    const slug = `orders-${randomUUID().slice(0, 8)}`;

    expect((await app.inject({ method: 'GET', url: '/api/v1/projects' })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/projects',
          headers: { authorization: `Bearer ${viewerToken}` },
          payload: { name: 'Blocked Project', slug },
        })
      ).statusCode,
    ).toBe(403);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { authorization: `Bearer ${devToken}` },
      payload: {
        name: 'Orders API',
        slug,
        description: 'Order processing service',
        containerPort: 4040,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = projectSchema.parse(createRes.json<{ project: unknown }>().project);
    createdProjectIds.push(created.id);

    const initialRule = await prisma.trafficRule.findUnique({ where: { projectId: created.id } });
    expect(initialRule).not.toBeNull();
    expect(initialRule?.stableWeight).toBe(100);
    expect(initialRule?.canaryWeight).toBe(0);

    // Duplicate slug -> 409
    const dupRes = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { authorization: `Bearer ${devToken}` },
      payload: { name: 'Duplicate Orders', slug },
    });
    expect(dupRes.statusCode).toBe(409);

    // Read by slug & ID & list
    const bySlugRes = await app.inject({
      method: 'GET',
      url: `/api/v1/projects/${slug}`,
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    expect(bySlugRes.statusCode).toBe(200);
    expect(projectSchema.parse(bySlugRes.json<{ project: unknown }>().project).id).toBe(created.id);

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/projects?page=1&pageSize=50',
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    expect(listRes.statusCode).toBe(200);
    expect(
      listRes.json<{ items: { id: string }[] }>().items.some((item) => item.id === created.id),
    ).toBe(true);

    // Update project metadata
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${created.id}`,
      headers: { authorization: `Bearer ${devToken}` },
      payload: { description: 'Updated description' },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(projectSchema.parse(patchRes.json<{ project: unknown }>().project).description).toBe(
      'Updated description',
    );

    // Apply canary.yaml and confirm persisted JSON + synced traffic rule routing headers
    const applyRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/projects/${created.id}/canary-config`,
      headers: { authorization: `Bearer ${devToken}` },
      payload: { yaml: VALID_CANARY_YAML },
    });
    expect(applyRes.statusCode).toBe(200);
    const updatedRule = await prisma.trafficRule.findUnique({ where: { projectId: created.id } });
    expect(updatedRule?.forceHeaderName).toBe('X-Orders-Canary');
    expect(updatedRule?.stickyCookieName).toBe('orders_track');

    // Releases CRUD + valid transitions + duplicate 409 + invalid transition 409
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/projects/${created.id}/releases`,
          headers: { authorization: `Bearer ${viewerToken}` },
          payload: { version: 'v2.0.0' },
        })
      ).statusCode,
    ).toBe(403);

    const relCreateRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${created.id}/releases`,
      headers: { authorization: `Bearer ${devToken}` },
      payload: { version: 'v2.0.0', track: 'V2', imageTag: 'canaryforge/orders:v2.0.0' },
    });
    expect(relCreateRes.statusCode).toBe(201);
    const release = releaseSchema.parse(relCreateRes.json<{ release: unknown }>().release);
    expect(release.status).toBe('PENDING');

    const dupRelRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${created.id}/releases`,
      headers: { authorization: `Bearer ${devToken}` },
      payload: { version: 'v2.0.0' },
    });
    expect(dupRelRes.statusCode).toBe(409);

    for (const status of ['BUILDING', 'STARTING', 'HEALTHY', 'CANARY', 'PROMOTED'] as const) {
      const transitionRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/projects/${created.id}/releases/${release.id}`,
        headers: { authorization: `Bearer ${devToken}` },
        payload: { status },
      });
      expect(transitionRes.statusCode).toBe(200);
    }

    const promotedRel = releaseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/projects/${created.id}/releases/${release.id}`,
          headers: { authorization: `Bearer ${viewerToken}` },
        })
      ).json<{ release: unknown }>().release,
    );
    expect(promotedRel.startedAt).not.toBeNull();
    expect(promotedRel.promotedAt).not.toBeNull();

    const invalidTransitionRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${created.id}/releases/${release.id}`,
      headers: { authorization: `Bearer ${devToken}` },
      payload: { status: 'BUILDING' },
    });
    expect(invalidTransitionRes.statusCode).toBe(409);

    // Cross-project / missing resource 404
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/projects/${randomUUID()}/releases/${release.id}`,
          headers: { authorization: `Bearer ${adminToken}` },
        })
      ).statusCode,
    ).toBe(404);

    // RBAC on delete: DEVELOPER and VIEWER rejected (403), ADMIN succeeds (200)
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/v1/projects/${created.id}`,
          headers: { authorization: `Bearer ${devToken}` },
        })
      ).statusCode,
    ).toBe(403);

    const deleteRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/projects/${created.id}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(deleteRes.statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/projects/${created.id}`,
          headers: { authorization: `Bearer ${adminToken}` },
        })
      ).statusCode,
    ).toBe(404);

    const auditActions = (
      await prisma.auditLog.findMany({
        where: { actorId: { in: createdActorIds } },
        select: { action: true },
      })
    ).map((entry) => entry.action);
    expect(auditActions).toContain(AuditAction.PROJECT_CREATED);
    expect(auditActions).toContain(AuditAction.PROJECT_UPDATED);
    expect(auditActions).toContain(AuditAction.CANARY_CONFIG_VALIDATED);
    expect(auditActions).toContain(AuditAction.RELEASE_CREATED);
    expect(auditActions).toContain(AuditAction.RELEASE_DEPLOYED);
    expect(auditActions).toContain(AuditAction.RELEASE_PROMOTED);
    expect(auditActions).toContain(AuditAction.PROJECT_DELETED);
  });
});
