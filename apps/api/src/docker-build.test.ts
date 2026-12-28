import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { apiErrorResponseSchema, buildLogEventSchema, type AppEnv } from '@canaryforge/shared';
import { loadEnv } from '@canaryforge/shared/env-loader';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createJwtService } from './auth/jwt.js';
import {
  AuditAction,
  ReleaseStatus,
  ReleaseTrack,
  UserRole,
  checkDatabaseHealth,
  connectDatabase,
  disconnectDatabase,
  getPrismaClient,
  type PrismaClient,
} from './db/prisma.js';
import { checkRedisHealth, connectRedis, disconnectRedis, getRedisClient } from './db/redis.js';
import { getBuildLogHistoryKey, getBuildLogSequenceKey } from './docker/build-logs.js';
import { getReleaseImageTag, parseNdjsonLines, removeImage } from './docker/builder.js';

const repoRoot = resolve(import.meta.dirname, '../../..');

interface ParsedSseMessage {
  readonly event: string;
  readonly data: unknown;
}

async function readSseStream(url: string, accessToken: string): Promise<ParsedSseMessage[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort();
  }, 15_000);

  const messages: ParsedSseMessage[] = [];
  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');

    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    const decoder = new TextDecoder();
    let buffer = '';

    while (reader !== undefined) {
      const readResult = await reader.read();
      if (readResult.done) {
        break;
      }
      const value: unknown = readResult.value;
      if (!(value instanceof Uint8Array)) {
        continue;
      }
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';

      for (const block of blocks) {
        const lines = block.split('\n');
        let eventName = 'message';
        const dataLines: string[] = [];
        for (const line of lines) {
          if (line.startsWith(':')) {
            continue;
          }
          if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trim());
          }
        }
        if (dataLines.length > 0) {
          messages.push({
            event: eventName,
            data: JSON.parse(dataLines.join('\n')) as unknown,
          });
        }
      }
    }
    return messages;
  } finally {
    clearTimeout(timeout);
  }
}

describe('Docker image builder & Redis->SSE log streamer', () => {
  let env: AppEnv;
  let prisma: PrismaClient;
  let redis: Redis;
  let app: FastifyInstance;
  let baseUrl: string;
  let tempRoot: string;
  let projectId: string;
  let projectSlug: string;
  let devId: string;
  let devToken: string;
  let viewerToken: string;
  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];
  const createdReleaseIds: string[] = [];
  const builtImageTags: string[] = [];

  beforeAll(async () => {
    env = loadEnv({ dotenvPath: resolve(repoRoot, '.env') });
    prisma = getPrismaClient({ databaseUrl: env.DATABASE_URL });
    redis = getRedisClient({
      redisUrl: env.REDIS_URL,
      ...(env.REDIS_PASSWORD !== undefined ? { password: env.REDIS_PASSWORD } : {}),
    });
    await connectDatabase(prisma);
    await connectRedis(redis);

    tempRoot = mkdtempSync(join(tmpdir(), 'canaryforge-build-'));
    mkdirSync(join(tempRoot, 'good-app'));
    writeFileSync(join(tempRoot, 'good-app', 'hello.txt'), 'canaryforge-offline-build\n', 'utf8');
    writeFileSync(
      join(tempRoot, 'good-app', 'Dockerfile'),
      ['FROM scratch', 'COPY hello.txt /hello.txt', 'LABEL canaryforge.test="true"'].join('\n'),
      'utf8',
    );
    mkdirSync(join(tempRoot, 'bad-app'));
    writeFileSync(
      join(tempRoot, 'bad-app', 'Dockerfile'),
      ['FROM scratch', 'COPY does-not-exist.txt /missing.txt'].join('\n'),
      'utf8',
    );

    const suffix = randomUUID().slice(0, 8);
    projectSlug = `build-test-${suffix}`;
    const [dev, viewer, project] = await Promise.all([
      prisma.user.create({
        data: {
          email: `build-dev-${suffix}@canaryforge.local`,
          name: 'Build Dev',
          passwordHash: 'scrypt$00000000000000000000000000000000$00',
          role: UserRole.DEVELOPER,
        },
        select: { id: true, email: true, role: true },
      }),
      prisma.user.create({
        data: {
          email: `build-viewer-${suffix}@canaryforge.local`,
          name: 'Build Viewer',
          passwordHash: 'scrypt$00000000000000000000000000000000$00',
          role: UserRole.VIEWER,
        },
        select: { id: true, email: true, role: true },
      }),
      prisma.project.create({
        data: {
          name: 'Build Test Project',
          slug: projectSlug,
          repoPath: '.',
        },
        select: { id: true },
      }),
    ]);

    devId = dev.id;
    projectId = project.id;
    createdUserIds.push(dev.id, viewer.id);
    createdProjectIds.push(project.id);

    const jwtService = createJwtService(env);
    [devToken, viewerToken] = await Promise.all([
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
      redis,
      allowedBuildRoots: [tempRoot],
      logger: false,
      checkDatabase: () => checkDatabaseHealth(prisma),
      checkRedis: () => checkRedisHealth(redis),
    });

    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Failed to bind ephemeral port for SSE test server');
    }
    baseUrl = `http://127.0.0.1:${String(address.port)}`;
  });

  afterAll(async () => {
    for (const tag of builtImageTags) {
      await removeImage(tag).catch(() => undefined);
    }
    for (const releaseId of createdReleaseIds) {
      await redis
        .del(getBuildLogHistoryKey(releaseId), getBuildLogSequenceKey(releaseId))
        .catch(() => undefined);
    }
    if (createdUserIds.length > 0) {
      await prisma.auditLog.deleteMany({ where: { actorId: { in: createdUserIds } } });
    }
    if (createdProjectIds.length > 0) {
      await prisma.project.deleteMany({ where: { id: { in: createdProjectIds } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    rmSync(tempRoot, { recursive: true, force: true });
    await app.close();
    await disconnectRedis(redis);
    await disconnectDatabase(prisma);
  });

  it('line-buffers fragmented Docker NDJSON build chunks properly', () => {
    const part1 = parseNdjsonLines('', '{"stream":"Step 1/2 : FROM ');
    expect(part1.events).toHaveLength(0);
    const part2 = parseNdjsonLines(
      part1.remainder,
      'scratch\\n"}\n{"errorDetail":{"message":"boom"}}\n',
    );
    expect(part2.events).toHaveLength(2);
    expect(part2.events[0]?.stream).toBe('Step 1/2 : FROM scratch\n');
    expect(part2.events[1]?.errorDetail?.message).toBe('boom');
    expect(part2.remainder).toBe('');
  });

  it('enforces RBAC (401/403), 404, and rejects path traversal with 400', async () => {
    const release = await prisma.release.create({
      data: {
        projectId,
        version: 'v0.0.1',
        track: ReleaseTrack.V1,
        status: ReleaseStatus.PENDING,
        createdById: devId,
      },
      select: { id: true },
    });
    createdReleaseIds.push(release.id);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/projects/${projectId}/releases/${release.id}/build`,
        })
      ).statusCode,
    ).toBe(401);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/projects/${projectId}/releases/${release.id}/build`,
          headers: { authorization: `Bearer ${viewerToken}` },
          payload: { buildContext: 'good-app' },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/projects/${projectId}/releases/${release.id}/build/logs`,
        })
      ).statusCode,
    ).toBe(401);

    const traversalRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/releases/${release.id}/build`,
      headers: { authorization: `Bearer ${devToken}` },
      payload: { buildContext: '../outside' },
    });
    expect(traversalRes.statusCode).toBe(400);
    expect(apiErrorResponseSchema.parse(traversalRes.json()).error.code).toBe('BAD_REQUEST');

    const badDockerfileRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/releases/${release.id}/build`,
      headers: { authorization: `Bearer ${devToken}` },
      payload: { buildContext: 'good-app', dockerfilePath: '../bad-app/Dockerfile' },
    });
    expect(badDockerfileRes.statusCode).toBe(400);

    const notFoundRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/releases/${randomUUID()}/build`,
      headers: { authorization: `Bearer ${devToken}` },
    });
    expect(notFoundRes.statusCode).toBe(404);
  });

  it('builds a real offline FROM scratch image, streams live SSE logs, replays history, and sets BUILT status', async () => {
    const version = 'v1.0.0';
    const imageTag = getReleaseImageTag(projectSlug, version);
    builtImageTags.push(imageTag);

    const release = await prisma.release.create({
      data: {
        projectId,
        version,
        track: ReleaseTrack.V1,
        status: ReleaseStatus.PENDING,
        createdById: devId,
      },
      select: { id: true },
    });
    createdReleaseIds.push(release.id);

    const triggerRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/releases/${release.id}/build`,
      headers: { authorization: `Bearer ${devToken}` },
      payload: { buildContext: 'good-app', dockerfilePath: 'Dockerfile' },
    });
    expect(triggerRes.statusCode).toBe(202);
    expect(triggerRes.json<{ imageTag: string }>().imageTag).toBe(imageTag);

    // Subscribe over real HTTP SSE (replays start + streams live Docker chunks until complete).
    const liveMessages = await readSseStream(
      `${baseUrl}/api/v1/projects/${projectId}/releases/${release.id}/build/logs`,
      viewerToken,
    );
    const completeMsg = liveMessages.find((m) => m.event === 'complete');
    expect(completeMsg?.data).toMatchObject({ releaseId: release.id, status: 'SUCCEEDED' });

    const logEvents = liveMessages
      .filter((m) => m.event === 'log')
      .map((m) => buildLogEventSchema.parse(m.data));
    expect(logEvents.some((e) => e.line.includes('FROM scratch'))).toBe(true);
    expect(logEvents.some((e) => e.line.includes('Build succeeded'))).toBe(true);

    // Late-joining subscriber must replay buffered Redis history identically.
    const replayMessages = await readSseStream(
      `${baseUrl}/api/v1/projects/${projectId}/releases/${release.id}/build/logs`,
      viewerToken,
    );
    expect(replayMessages.length).toBe(liveMessages.length);

    const updated = await prisma.release.findUniqueOrThrow({ where: { id: release.id } });
    expect(updated.status).toBe(ReleaseStatus.BUILT);
    expect(updated.imageTag).toBe(imageTag);

    const audits = await prisma.auditLog.findMany({
      where: { resourceId: release.id, action: AuditAction.RELEASE_DEPLOYED },
    });
    expect(audits.length).toBeGreaterThanOrEqual(2);
  });

  it('detects Docker in-stream errorDetail, sets FAILED status, and emits error log event', async () => {
    const version = 'v2.0.0-bad';
    const release = await prisma.release.create({
      data: {
        projectId,
        version,
        track: ReleaseTrack.V2,
        status: ReleaseStatus.PENDING,
        createdById: devId,
      },
      select: { id: true },
    });
    createdReleaseIds.push(release.id);

    const triggerRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/releases/${release.id}/build`,
      headers: { authorization: `Bearer ${devToken}` },
      payload: { buildContext: 'bad-app', dockerfilePath: 'Dockerfile' },
    });
    expect(triggerRes.statusCode).toBe(202);

    const messages = await readSseStream(
      `${baseUrl}/api/v1/projects/${projectId}/releases/${release.id}/build/logs`,
      devToken,
    );
    const completeMsg = messages.find((m) => m.event === 'complete');
    expect(completeMsg?.data).toMatchObject({ releaseId: release.id, status: 'FAILED' });

    const logEvents = messages
      .filter((m) => m.event === 'log')
      .map((m) => buildLogEventSchema.parse(m.data));
    expect(logEvents.some((e) => e.level === 'error')).toBe(true);

    const updated = await prisma.release.findUniqueOrThrow({ where: { id: release.id } });
    expect(updated.status).toBe(ReleaseStatus.FAILED);
    expect(updated.errorMessage).not.toBeNull();
  });
});
