import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { loadEnv } from '@canaryforge/shared/env-loader';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runSeed } from '../../prisma/seed.js';
import {
  Prisma,
  ReleaseTrack,
  checkDatabaseHealth,
  connectDatabase,
  disconnectDatabase,
  getPrismaClient,
  type PrismaClient,
} from './prisma.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

describe('Prisma database layer', () => {
  let prisma: PrismaClient;
  let adminEmail: string;
  const cleanupProjectSlugs: string[] = [];

  beforeAll(async () => {
    const env = loadEnv({ dotenvPath: resolve(repoRoot, '.env') });
    adminEmail = env.SEED_ADMIN_EMAIL;
    prisma = getPrismaClient({ databaseUrl: env.DATABASE_URL });
    await connectDatabase(prisma);
  });

  afterAll(async () => {
    if (cleanupProjectSlugs.length > 0) {
      await prisma.project.deleteMany({
        where: { slug: { in: cleanupProjectSlugs } },
      });
    }
    await disconnectDatabase(prisma);
  });

  it('reports healthy PostgreSQL connectivity', async () => {
    const health = await checkDatabaseHealth(prisma);
    expect(health.ok).toBe(true);
    expect(health.latencyMs).toBeGreaterThanOrEqual(0);
    expect(health.error).toBeUndefined();
  });

  it('runs seed idempotently without duplicating records', async () => {
    const first = await runSeed(prisma, {
      adminEmail,
      nodeEnv: 'test',
    });
    const countsAfterFirst = await Promise.all([
      prisma.user.count({ where: { email: adminEmail } }),
      prisma.project.count({ where: { slug: 'demo-service' } }),
      prisma.trafficRule.count({ where: { projectId: first.demoProjectId } }),
      prisma.release.count({ where: { projectId: first.demoProjectId } }),
      prisma.auditLog.count({ where: { id: '00000000-0000-4000-8000-000000000001' } }),
    ]);

    const second = await runSeed(prisma, {
      adminEmail,
      nodeEnv: 'test',
    });
    const countsAfterSecond = await Promise.all([
      prisma.user.count({ where: { email: adminEmail } }),
      prisma.project.count({ where: { slug: 'demo-service' } }),
      prisma.trafficRule.count({ where: { projectId: second.demoProjectId } }),
      prisma.release.count({ where: { projectId: second.demoProjectId } }),
      prisma.auditLog.count({ where: { id: '00000000-0000-4000-8000-000000000001' } }),
    ]);

    expect(second.adminUserId).toBe(first.adminUserId);
    expect(second.demoProjectId).toBe(first.demoProjectId);
    expect(second.baselineReleaseId).toBe(first.baselineReleaseId);
    expect(countsAfterSecond).toEqual(countsAfterFirst);
    expect(countsAfterSecond[4]).toBe(1);

    const demoProject = await prisma.project.findUniqueOrThrow({
      where: { slug: 'demo-service' },
      include: { trafficRule: true },
    });
    expect(demoProject.activeStableReleaseId).toBe(first.baselineReleaseId);
    expect(demoProject.trafficRule).not.toBeNull();
    expect(
      (demoProject.trafficRule?.stableWeight ?? 0) + (demoProject.trafficRule?.canaryWeight ?? 0),
    ).toBe(100);
  });

  it('enforces unique constraints on Project.slug, Release(projectId, version), and Secret(projectId, key)', async () => {
    const admin = await prisma.user.findUniqueOrThrow({ where: { email: adminEmail } });
    const slug = `test-uniq-${randomUUID().slice(0, 8)}`;
    cleanupProjectSlugs.push(slug);

    const project = await prisma.project.create({
      data: { name: 'Unique Test', slug },
    });

    await expect(
      prisma.project.create({
        data: { name: 'Duplicate Slug', slug },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });

    await prisma.release.create({
      data: {
        projectId: project.id,
        version: 'v1.0.0',
        track: ReleaseTrack.V1,
        createdById: admin.id,
      },
    });
    await expect(
      prisma.release.create({
        data: {
          projectId: project.id,
          version: 'v1.0.0',
          track: ReleaseTrack.V2,
          createdById: admin.id,
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });

    await prisma.secret.create({
      data: {
        projectId: project.id,
        key: 'API_KEY',
        ciphertext: 'enc-data',
        iv: 'iv-data',
        authTag: 'tag-data',
        createdById: admin.id,
      },
    });
    await expect(
      prisma.secret.create({
        data: {
          projectId: project.id,
          key: 'API_KEY',
          ciphertext: 'enc-data-2',
          iv: 'iv-data-2',
          authTag: 'tag-data-2',
          createdById: admin.id,
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('enforces foreign key constraints and weight-sum CHECK constraint in PostgreSQL', async () => {
    const admin = await prisma.user.findUniqueOrThrow({ where: { email: adminEmail } });
    const nonexistentProjectId = randomUUID();

    await expect(
      prisma.release.create({
        data: {
          projectId: nonexistentProjectId,
          version: 'v9.9.9',
          track: ReleaseTrack.V2,
          createdById: admin.id,
        },
      }),
    ).rejects.toMatchObject({ code: 'P2003' });

    const slug = `test-chk-${randomUUID().slice(0, 8)}`;
    cleanupProjectSlugs.push(slug);
    const project = await prisma.project.create({
      data: {
        name: 'Check Test',
        slug,
        trafficRule: {
          create: { stableWeight: 100, canaryWeight: 0 },
        },
      },
      include: { trafficRule: true },
    });

    await expect(
      prisma.$executeRaw(
        Prisma.sql`UPDATE "traffic_rules" SET "stable_weight" = 60, "canary_weight" = 60 WHERE "id" = ${project.trafficRule!.id}::uuid`,
      ),
    ).rejects.toThrow(/traffic_rules_weight_sum_chk|check constraint/i);
  });
});
