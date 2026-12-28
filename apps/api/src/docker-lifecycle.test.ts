import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AppEnv } from '@canaryforge/shared';
import { loadEnv } from '@canaryforge/shared/env-loader';
import type { FastifyInstance } from 'fastify';
import tar from 'tar-fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createJwtService } from './auth/jwt.js';
import {
  ReleaseStatus,
  ReleaseTrack,
  UserRole,
  checkDatabaseHealth,
  connectDatabase,
  disconnectDatabase,
  getPrismaClient,
  type PrismaClient,
} from './db/prisma.js';
import { removeImage } from './docker/builder.js';
import { getDockerClient } from './docker/client.js';
import {
  demuxDockerLogs,
  type OrphanCleanupResult,
  type StartedContainerResult,
} from './docker/lifecycle.js';
import {
  CANARYFORGE_MANAGED_LABEL,
  CANARYFORGE_PROJECT_LABEL,
  removeProjectNetwork,
} from './docker/network.js';

const repoRoot = resolve(import.meta.dirname, '../../..');

const TEST_SERVER_JS = [
  "import http from 'node:http';",
  "import { createHash } from 'node:crypto';",
  "if (process.env.CRASH_ON_BOOT === 'true') {",
  "  console.error('Simulated boot crash');",
  '  process.exit(1);',
  '}',
  'const port = Number(process.env.PORT || 3000);',
  'const server = http.createServer((req, res) => {',
  "  if (req.url === '/health') {",
  "    res.writeHead(200, { 'content-type': 'application/json' });",
  '    res.end(JSON.stringify({ ok: true, version: process.env.CANARYFORGE_VERSION }));',
  '    return;',
  '  }',
  "  if (req.url === '/secret-check') {",
  "    const secretVal = process.env.TEST_INJECTED_SECRET ?? '';",
  "    const hash = secretVal ? createHash('sha256').update(secretVal).digest('hex') : null;",
  "    res.writeHead(200, { 'content-type': 'application/json' });",
  '    res.end(JSON.stringify({ present: secretVal.length > 0, sha256: hash }));',
  '    return;',
  '  }',
  '  res.writeHead(404).end();',
  '});',
  "server.listen(port, '0.0.0.0', () => console.log('test-server-ready:' + port));",
].join('\n');

async function buildInlineNodeTestImage(imageTag: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'cf-lifecycle-img-'));
  try {
    writeFileSync(join(dir, 'server.mjs'), TEST_SERVER_JS, 'utf8');
    writeFileSync(
      join(dir, 'Dockerfile'),
      [
        'FROM node:22-alpine',
        'WORKDIR /app',
        'COPY server.mjs ./server.mjs',
        'EXPOSE 3000',
        'CMD ["node", "server.mjs"]',
      ].join('\n'),
      'utf8',
    );
    const docker = getDockerClient();
    const stream = await docker.buildImage(tar.pack(dir), { t: imageTag });
    await new Promise<void>((resolveStream, rejectStream) => {
      docker.modem.followProgress(stream, (err: Error | null) => {
        if (err !== null) {
          rejectStream(err);
          return;
        }
        resolveStream();
      });
    });
    return dir;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Container Lifecycle Manager (live Docker)', () => {
  let env: AppEnv;
  let prisma: PrismaClient;
  let app: FastifyInstance;
  let projectId: string;
  let projectSlug: string;
  let adminToken: string;
  let devToken: string;
  let viewerToken: string;
  let devId: string;
  let imageTag: string;
  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];
  const manualContainerIds: string[] = [];

  beforeAll(async () => {
    env = loadEnv({ dotenvPath: resolve(repoRoot, '.env') });
    prisma = getPrismaClient({ databaseUrl: env.DATABASE_URL });
    await connectDatabase(prisma);

    const suffix = randomUUID().slice(0, 8);
    projectSlug = `cf-lc-${suffix}`;
    imageTag = `canaryforge/${projectSlug}:test`;
    await buildInlineNodeTestImage(imageTag);

    const [admin, dev, viewer, project] = await Promise.all([
      prisma.user.create({
        data: {
          email: `lc-admin-${suffix}@canaryforge.local`,
          name: 'LC Admin',
          passwordHash: 'scrypt$00000000000000000000000000000000$00',
          role: UserRole.ADMIN,
        },
        select: { id: true, email: true, role: true },
      }),
      prisma.user.create({
        data: {
          email: `lc-dev-${suffix}@canaryforge.local`,
          name: 'LC Dev',
          passwordHash: 'scrypt$00000000000000000000000000000000$00',
          role: UserRole.DEVELOPER,
        },
        select: { id: true, email: true, role: true },
      }),
      prisma.user.create({
        data: {
          email: `lc-viewer-${suffix}@canaryforge.local`,
          name: 'LC Viewer',
          passwordHash: 'scrypt$00000000000000000000000000000000$00',
          role: UserRole.VIEWER,
        },
        select: { id: true, email: true, role: true },
      }),
      prisma.project.create({
        data: {
          name: 'Lifecycle Test Project',
          slug: projectSlug,
          containerPort: 3000,
          healthcheckPath: '/health',
        },
        select: { id: true },
      }),
    ]);

    devId = dev.id;
    projectId = project.id;
    createdUserIds.push(admin.id, dev.id, viewer.id);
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

    app = await buildApp({
      env,
      prisma,
      logger: false,
      checkDatabase: () => checkDatabaseHealth(prisma),
      checkRedis: () => Promise.resolve({ ok: true, latencyMs: 1 }),
    });
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    const docker = getDockerClient();
    for (const id of manualContainerIds) {
      await docker
        .getContainer(id)
        .remove({ force: true })
        .catch(() => undefined);
    }

    const leftovers = await docker
      .listContainers({
        all: true,
        filters: { label: [`${CANARYFORGE_PROJECT_LABEL}=${projectSlug}`] },
      })
      .catch(() => []);
    for (const info of leftovers) {
      await docker
        .getContainer(info.Id)
        .remove({ force: true })
        .catch(() => undefined);
    }

    await removeProjectNetwork(projectSlug).catch(() => undefined);
    await removeImage(imageTag).catch(() => undefined);

    if (createdUserIds.length > 0) {
      await prisma.auditLog.deleteMany({ where: { actorId: { in: createdUserIds } } });
    }
    if (createdProjectIds.length > 0) {
      await prisma.project.deleteMany({ where: { id: { in: createdProjectIds } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await app.close();
    await disconnectDatabase(prisma);
  });

  it('demuxes Docker stdout/stderr multiplexed frames accurately', () => {
    const makeFrame = (streamType: 1 | 2, text: string): Buffer => {
      const payload = Buffer.from(text, 'utf8');
      const header = Buffer.alloc(8);
      header[0] = streamType;
      header.writeUInt32BE(payload.length, 4);
      return Buffer.concat([header, payload]);
    };
    const combined = Buffer.concat([makeFrame(1, 'hello stdout\n'), makeFrame(2, 'oops stderr\n')]);
    expect(demuxDockerLogs(combined)).toEqual([
      { stream: 'stdout', message: 'hello stdout' },
      { stream: 'stderr', message: 'oops stderr' },
    ]);
  });

  it('enforces RBAC (401/403) and 404 across lifecycle routes', async () => {
    const missingId = randomUUID();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/projects/${projectId}/releases/${missingId}/start`,
        })
      ).statusCode,
    ).toBe(401);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/projects/${projectId}/releases/${missingId}/start`,
          headers: { authorization: `Bearer ${viewerToken}` },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/admin/docker/cleanup-orphans',
          headers: { authorization: `Bearer ${devToken}` },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/projects/${projectId}/releases/${missingId}/start`,
          headers: { authorization: `Bearer ${devToken}` },
        })
      ).statusCode,
    ).toBe(404);
  });

  it('starts container with dynamic port + injected secret, reads logs/status, fails fast on crash, and stops idempotently', async () => {
    const secretPlain = `injected-${randomUUID()}`;
    const expectedHash = createHash('sha256').update(secretPlain).digest('hex');

    await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/secrets`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { key: 'TEST_INJECTED_SECRET', value: secretPlain },
    });

    const healthyRelease = await prisma.release.create({
      data: {
        projectId,
        version: 'v1.0.0',
        track: ReleaseTrack.V1,
        status: ReleaseStatus.BUILT,
        imageTag,
        createdById: devId,
      },
      select: { id: true },
    });

    const startRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/releases/${healthyRelease.id}/start`,
      headers: { authorization: `Bearer ${devToken}` },
      payload: {
        healthcheck: { path: '/health', intervalMs: 150, timeoutMs: 1_500, retries: 20 },
      },
    });
    expect(startRes.statusCode).toBe(200);
    const started = startRes.json<{ container: StartedContainerResult }>().container;
    expect(started.status).toBe('HEALTHY');
    expect(started.hostPort).toBeGreaterThan(0);

    // Verify decrypted secret was injected without exposing raw value in response/logs.
    const secretRes = await fetch(`${started.internalUrl}/secret-check`);
    const secretBody = (await secretRes.json()) as { present: boolean; sha256: string | null };
    expect(secretBody).toEqual({ present: true, sha256: expectedHash });

    const statusRes = await app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/releases/${healthyRelease.id}/container`,
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json<{ container: { running: boolean } }>().container.running).toBe(true);

    const logsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/releases/${healthyRelease.id}/logs?tail=20`,
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    expect(logsRes.statusCode).toBe(200);
    const logEntries = logsRes.json<{ entries: { message: string }[] }>().entries;
    expect(logEntries.some((e) => e.message.includes('test-server-ready'))).toBe(true);
    expect(logsRes.body).not.toContain(secretPlain);

    // Crash-on-boot release must fail fast, clean up container, and set FAILED in DB.
    const crashRelease = await prisma.release.create({
      data: {
        projectId,
        version: 'v2.0.0-crash',
        track: ReleaseTrack.V2,
        status: ReleaseStatus.BUILT,
        imageTag,
        createdById: devId,
      },
      select: { id: true },
    });

    const crashRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/releases/${crashRelease.id}/start`,
      headers: { authorization: `Bearer ${devToken}` },
      payload: {
        healthcheck: { path: '/health', intervalMs: 150, timeoutMs: 1_000, retries: 20 },
        extraEnv: { CRASH_ON_BOOT: 'true' },
      },
    });
    expect(crashRes.statusCode).toBe(502);
    const crashRow = await prisma.release.findUniqueOrThrow({ where: { id: crashRelease.id } });
    expect(crashRow.status).toBe(ReleaseStatus.FAILED);
    expect(crashRow.containerId).toBeNull();
    expect(crashRow.errorMessage).toContain('Simulated boot crash');

    // Orphan cleanup: spawn a labeled orphan container AND confirm active healthy release is preserved!
    const docker = getDockerClient();
    const orphanContainer = await docker.createContainer({
      Image: imageTag,
      name: `canaryforge-orphan-${projectSlug}`,
      Labels: {
        [CANARYFORGE_MANAGED_LABEL]: 'true',
        [CANARYFORGE_PROJECT_LABEL]: projectSlug,
        'canaryforge.releaseId': randomUUID(),
      },
    });
    manualContainerIds.push(orphanContainer.id);
    await orphanContainer.start();

    const cleanupRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/docker/cleanup-orphans',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(cleanupRes.statusCode).toBe(200);
    const cleanup = cleanupRes.json<{ result: OrphanCleanupResult }>().result;
    expect(cleanup.removed.some((c) => c.id === orphanContainer.id)).toBe(true);
    expect(cleanup.preserved).toBeGreaterThanOrEqual(1);

    // Confirm healthy container is still running, then stop it idempotently twice.
    const stillRunning = await app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/releases/${healthyRelease.id}/container`,
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    expect(stillRunning.json<{ container: { running: boolean } }>().container.running).toBe(true);

    const stopFirst = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/releases/${healthyRelease.id}/stop`,
      headers: { authorization: `Bearer ${devToken}` },
    });
    expect(stopFirst.statusCode).toBe(200);
    expect(stopFirst.json<{ removed: boolean }>().removed).toBe(true);

    const stopSecond = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/releases/${healthyRelease.id}/stop`,
      headers: { authorization: `Bearer ${devToken}` },
    });
    expect(stopSecond.statusCode).toBe(200);
    expect(stopSecond.json<{ removed: boolean }>().removed).toBe(false);

    // Zero leaked secrets in audit logs.
    const audits = await prisma.auditLog.findMany({ where: { actorId: { in: createdUserIds } } });
    expect(JSON.stringify(audits)).not.toContain(secretPlain);
  }, 60_000);
});
