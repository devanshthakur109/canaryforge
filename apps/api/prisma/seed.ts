import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canaryYamlSchema } from '@canaryforge/shared';
import { loadEnv } from '@canaryforge/shared/env-loader';
import { hashPassword } from '../src/auth/password.js';
import {
  AuditAction,
  CanaryState,
  ProjectStatus,
  ReleaseStatus,
  ReleaseTrack,
  TrafficRuleMode,
  UserRole,
  getPrismaClient,
  disconnectDatabase,
  type PrismaClient,
} from '../src/db/prisma.js';

const SEED_AUDIT_LOG_ID = '00000000-0000-4000-8000-000000000001';
const DEMO_PROJECT_SLUG = 'demo-service';
const DEMO_BASELINE_VERSION = 'v1.0.0';
const DEMO_CANARY_VERSION = 'v2.0.0';

const DEFAULT_CANARY_YAML = [
  'apiVersion: canaryforge.io/v1',
  'service:',
  '  name: demo-service',
  '  port: 3000',
  '  dockerfile: Dockerfile',
  '  context: apps/demo-service',
  'rollout:',
  '  autoPromote: true',
  '  autoRollback: true',
  '  steps:',
  '    - weight: 10',
  '      holdSeconds: 15',
  '    - weight: 25',
  '      holdSeconds: 15',
  '    - weight: 50',
  '      holdSeconds: 20',
  '    - weight: 100',
  '      holdSeconds: 10',
  'slo:',
  '  maxErrorRatePct: 5',
  '  maxErrorRateDeltaPct: 2',
  '  maxP95LatencyMs: 500',
  '  maxP95LatencyRatio: 2.5',
  '  maxMemoryPct: 90',
  '  maxCpuPct: 95',
  '  minSampleRequests: 5',
  '  consecutiveBreaches: 2',
].join('\n');

const DEFAULT_CANARY_CONFIG = canaryYamlSchema.parse({
  apiVersion: 'canaryforge.io/v1',
  service: {
    name: DEMO_PROJECT_SLUG,
    port: 3000,
    dockerfile: 'Dockerfile',
    context: 'apps/demo-service',
  },
  rollout: {
    autoPromote: true,
    autoRollback: true,
    steps: [
      { weight: 10, holdSeconds: 15 },
      { weight: 25, holdSeconds: 15 },
      { weight: 50, holdSeconds: 20 },
      { weight: 100, holdSeconds: 10 },
    ],
  },
  slo: {
    maxErrorRatePct: 5,
    maxErrorRateDeltaPct: 2,
    maxP95LatencyMs: 500,
    maxP95LatencyRatio: 2.5,
    maxMemoryPct: 90,
    maxCpuPct: 95,
    minSampleRequests: 5,
    consecutiveBreaches: 2,
  },
});

export interface SeedOptions {
  readonly adminEmail: string;
  readonly adminPassword?: string;
  readonly nodeEnv: 'development' | 'test' | 'production';
}

export interface SeedResult {
  readonly adminUserId: string;
  readonly adminCreatedPasswordGenerated: boolean;
  readonly demoProjectId: string;
  readonly baselineReleaseId: string;
  readonly canaryReleaseId: string;
}

export async function runSeed(prisma: PrismaClient, options: SeedOptions): Promise<SeedResult> {
  const normalizedEmail = options.adminEmail.trim().toLowerCase();
  const existingAdmin = await prisma.user.findUnique({
    where: { email: normalizedEmail },
    select: { id: true },
  });

  let adminCreatedPasswordGenerated = false;
  let adminUserId: string;

  if (existingAdmin !== null) {
    adminUserId = existingAdmin.id;
    if (options.adminPassword !== undefined && options.adminPassword.length > 0) {
      await prisma.user.update({
        where: { id: existingAdmin.id },
        data: { passwordHash: await hashPassword(options.adminPassword) },
      });
    }
  } else {
    let rawPassword = options.adminPassword;
    if (rawPassword === undefined || rawPassword.length === 0) {
      if (options.nodeEnv === 'production') {
        throw new Error('SEED_ADMIN_PASSWORD is required when seeding in production');
      }
      rawPassword = randomBytes(24).toString('base64url');
      adminCreatedPasswordGenerated = true;
    }

    const createdAdmin = await prisma.user.upsert({
      where: { email: normalizedEmail },
      update: {},
      create: {
        email: normalizedEmail,
        name: 'CanaryForge Admin',
        passwordHash: await hashPassword(rawPassword),
        role: UserRole.ADMIN,
      },
      select: { id: true },
    });
    adminUserId = createdAdmin.id;
  }

  const demoProject = await prisma.project.upsert({
    where: { slug: DEMO_PROJECT_SLUG },
    update: {},
    create: {
      name: 'Demo Microservice',
      slug: DEMO_PROJECT_SLUG,
      description: 'Built-in CanaryForge demo service with runtime chaos toggles',
      repoPath: 'apps/demo-service',
      containerPort: 3000,
      healthcheckPath: '/health',
      status: ProjectStatus.IDLE,
      canaryConfigYaml: DEFAULT_CANARY_YAML,
      canaryConfigJson: DEFAULT_CANARY_CONFIG,
    },
    select: { id: true },
  });

  await prisma.trafficRule.upsert({
    where: { projectId: demoProject.id },
    update: {},
    create: {
      projectId: demoProject.id,
      stableWeight: 100,
      canaryWeight: 0,
      mode: TrafficRuleMode.MANUAL,
      canaryState: CanaryState.IDLE,
      forceHeaderName: 'X-Canary-Force',
      stickyEnabled: true,
      stickyCookieName: 'cf_canary_track',
      stickyTtlSeconds: 3600,
      currentStepIndex: 0,
      configVersion: 1,
    },
  });

  const baselineRelease = await prisma.release.upsert({
    where: {
      projectId_version: {
        projectId: demoProject.id,
        version: DEMO_BASELINE_VERSION,
      },
    },
    update: {},
    create: {
      projectId: demoProject.id,
      version: DEMO_BASELINE_VERSION,
      track: ReleaseTrack.V1,
      status: ReleaseStatus.HEALTHY,
      imageTag: 'canaryforge/demo-service:v1.0.0',
      dockerfilePath: 'Dockerfile',
      buildContext: 'apps/demo-service',
      createdById: adminUserId,
    },
    select: { id: true },
  });

  const canaryRelease = await prisma.release.upsert({
    where: {
      projectId_version: {
        projectId: demoProject.id,
        version: DEMO_CANARY_VERSION,
      },
    },
    update: {},
    create: {
      projectId: demoProject.id,
      version: DEMO_CANARY_VERSION,
      track: ReleaseTrack.V2,
      status: ReleaseStatus.PENDING,
      imageTag: 'canaryforge/demo-service:v2.0.0',
      dockerfilePath: 'Dockerfile',
      buildContext: 'apps/demo-service',
      createdById: adminUserId,
    },
    select: { id: true },
  });

  await prisma.project.update({
    where: { id: demoProject.id },
    data: {
      activeStableReleaseId: baselineRelease.id,
    },
  });

  await prisma.auditLog.upsert({
    where: { id: SEED_AUDIT_LOG_ID },
    update: {},
    create: {
      id: SEED_AUDIT_LOG_ID,
      actorId: adminUserId,
      actorEmail: normalizedEmail,
      actorRole: UserRole.ADMIN,
      action: AuditAction.PROJECT_CREATED,
      resourceType: 'project',
      resourceId: demoProject.id,
      metadata: {
        source: 'prisma-seed',
        slug: DEMO_PROJECT_SLUG,
        baselineVersion: DEMO_BASELINE_VERSION,
      },
    },
  });

  return {
    adminUserId,
    adminCreatedPasswordGenerated,
    demoProjectId: demoProject.id,
    baselineReleaseId: baselineRelease.id,
    canaryReleaseId: canaryRelease.id,
  };
}

async function main(): Promise<void> {
  const repoRoot = resolve(import.meta.dirname, '../../..');
  const env = loadEnv({ dotenvPath: resolve(repoRoot, '.env') });
  const prisma = getPrismaClient({ databaseUrl: env.DATABASE_URL });

  try {
    const seedOptions: SeedOptions =
      env.SEED_ADMIN_PASSWORD !== undefined
        ? {
            adminEmail: env.SEED_ADMIN_EMAIL,
            adminPassword: env.SEED_ADMIN_PASSWORD,
            nodeEnv: env.NODE_ENV,
          }
        : {
            adminEmail: env.SEED_ADMIN_EMAIL,
            nodeEnv: env.NODE_ENV,
          };
    const result = await runSeed(prisma, seedOptions);
    const passwordNote = result.adminCreatedPasswordGenerated
      ? ' (generated ephemeral dev password; set SEED_ADMIN_PASSWORD in .env to customize)'
      : '';
    process.stdout.write(
      `Seed complete: admin=${result.adminUserId}${passwordNote} project=${result.demoProjectId} release=${result.baselineReleaseId}\n`,
    );
  } finally {
    await disconnectDatabase(prisma);
  }
}

const entryArg = process.argv[1];
if (entryArg !== undefined && import.meta.url === pathToFileURL(entryArg).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Seed failed: ${message}\n`);
    process.exitCode = 1;
  });
}
