import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  authSessionResponseSchema,
  buildLogEventSchema,
  projectSchema,
  releaseSchema,
  type AppEnv,
} from '@canaryforge/shared';
import { loadEnv } from '@canaryforge/shared/env-loader';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runSeed } from '../prisma/seed.js';
import { buildApp } from './app.js';
import {
  ReleaseStatus,
  checkDatabaseHealth,
  connectDatabase,
  disconnectDatabase,
  getPrismaClient,
  type PrismaClient,
} from './db/prisma.js';
import { checkRedisHealth, connectRedis, disconnectRedis, getRedisClient } from './db/redis.js';
import { getBuildLogHistoryKey, getBuildLogSequenceKey } from './docker/build-logs.js';
import { getReleaseImageTag, removeImage } from './docker/builder.js';
import { getDockerClient } from './docker/client.js';
import type { StartedContainerResult } from './docker/lifecycle.js';
import { CANARYFORGE_PROJECT_LABEL, removeProjectNetwork } from './docker/network.js';

const repoRoot = resolve(import.meta.dirname, '../../..');

const CHECKPOINT_CANARY_YAML = [
  'apiVersion: canaryforge.io/v1',
  'service:',
  '  name: demo-service',
  '  port: 3000',
  '  dockerfile: Dockerfile',
  '  context: .',
  'healthcheck:',
  '  path: /health',
  '  intervalSeconds: 1',
  '  timeoutSeconds: 2',
  '  retries: 15',
  'rollout:',
  '  steps:',
  '    - weight: 10',
  '      holdSeconds: 5',
  '    - weight: 50',
  '      holdSeconds: 5',
  '    - weight: 100',
  '      holdSeconds: 5',
].join('\n');

async function readBuildSseUntilComplete(
  url: string,
  accessToken: string,
): Promise<{ readonly status: string; readonly logCount: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, 45_000);

  let logCount = 0;
  let terminalStatus = '';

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
      const chunk: unknown = readResult.value;
      if (!(chunk instanceof Uint8Array)) {
        continue;
      }
      buffer += decoder.decode(chunk, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';

      for (const block of blocks) {
        let eventName = 'message';
        const dataLines: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith(':')) {
            continue;
          }
          if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trim());
          }
        }
        if (dataLines.length === 0) {
          continue;
        }
        const parsedJson = JSON.parse(dataLines.join('\n')) as unknown;
        if (eventName === 'log') {
          buildLogEventSchema.parse(parsedJson);
          logCount += 1;
        } else if (eventName === 'complete') {
          terminalStatus = (parsedJson as { status: string }).status;
        }
      }
    }

    return { status: terminalStatus, logCount };
  } finally {
    clearTimeout(timer);
  }
}

describe('[CHECKPOINT 1] End-to-End Phase A-C Orchestration', () => {
  let env: AppEnv;
  let prisma: PrismaClient;
  let redis: Redis;
  let app: FastifyInstance;
  let baseUrl: string;
  let projectSlug: string;
  const adminEmail = `cp1-admin-${randomUUID().slice(0, 8)}@canaryforge.local`;
  const adminPassword = `Cp1Admin!${randomUUID().slice(0, 12)}`;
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

    const seeded = await runSeed(prisma, {
      adminEmail,
      adminPassword,
      nodeEnv: 'test',
    });
    createdUserIds.push(seeded.adminUserId);

    app = await buildApp({
      env,
      prisma,
      redis,
      allowedBuildRoots: [repoRoot],
      logger: false,
      checkDatabase: () => checkDatabaseHealth(prisma),
      checkRedis: () => checkRedisHealth(redis),
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address();
    if (addr === null || typeof addr === 'string') {
      throw new Error('Failed to bind ephemeral API port');
    }
    baseUrl = `http://127.0.0.1:${String(addr.port)}`;
    projectSlug = `cp1-demo-${randomUUID().slice(0, 8)}`;
  }, 30_000);

  afterAll(async () => {
    const docker = getDockerClient();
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
    for (const tag of builtImageTags) {
      await removeImage(tag).catch(() => undefined);
    }
    await removeProjectNetwork(projectSlug).catch(() => undefined);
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
    await app.close();
    await disconnectRedis(redis);
    await disconnectDatabase(prisma);
  });

  it('executes Login -> Project/YAML/Secret -> Build v1/v2 (SSE) -> Start v1/v2 -> Chaos v2 -> Reset -> Stop with zero leaks', async () => {
    // 1. Authenticate as seeded admin.
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: adminEmail, password: adminPassword },
    });
    expect(loginRes.statusCode).toBe(200);
    const session = authSessionResponseSchema.parse(loginRes.json());
    const authHeader = { authorization: `Bearer ${session.tokens.accessToken}` };

    // 2. Create project, apply canary.yaml, store encrypted secret.
    const createProjectRes = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: authHeader,
      payload: {
        name: 'Checkpoint 1 Demo Service',
        slug: projectSlug,
        repoPath: 'apps/demo-service',
        containerPort: 3000,
        healthcheckPath: '/health',
      },
    });
    expect(createProjectRes.statusCode).toBe(201);
    const project = projectSchema.parse(createProjectRes.json<{ project: unknown }>().project);
    createdProjectIds.push(project.id);

    const yamlRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/projects/${project.id}/canary-config`,
      headers: authHeader,
      payload: { yaml: CHECKPOINT_CANARY_YAML },
    });
    expect(yamlRes.statusCode).toBe(200);

    const secretValue = `cp1-secret-${randomUUID()}`;
    const secretRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/secrets`,
      headers: authHeader,
      payload: { key: 'SERVICE_SIGNING_KEY', value: secretValue },
    });
    expect(secretRes.statusCode).toBe(201);
    expect(secretRes.body).not.toContain(secretValue);

    // 3. Create v1 and v2 releases targeting apps/demo-service.
    const relV1 = releaseSchema.parse(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/projects/${project.id}/releases`,
          headers: authHeader,
          payload: { version: 'v1', track: 'V1' },
        })
      ).json<{ release: unknown }>().release,
    );
    const relV2 = releaseSchema.parse(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/projects/${project.id}/releases`,
          headers: authHeader,
          payload: { version: 'v2', track: 'V2' },
        })
      ).json<{ release: unknown }>().release,
    );
    createdReleaseIds.push(relV1.id, relV2.id);
    builtImageTags.push(
      getReleaseImageTag(projectSlug, 'v1'),
      getReleaseImageTag(projectSlug, 'v2'),
    );

    // 4. Build both v1 and v2 with live SSE log delivery and verify BUILT status.
    for (const rel of [relV1, relV2]) {
      const buildRes = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${project.id}/releases/${rel.id}/build`,
        headers: authHeader,
        payload: { buildContext: '.', dockerfilePath: 'Dockerfile' },
      });
      expect(buildRes.statusCode).toBe(202);

      const streamResult = await readBuildSseUntilComplete(
        `${baseUrl}/api/v1/projects/${project.id}/releases/${rel.id}/build/logs`,
        session.tokens.accessToken,
      );
      expect(streamResult.status).toBe('SUCCEEDED');
      expect(streamResult.logCount).toBeGreaterThan(0);

      const row = await prisma.release.findUniqueOrThrow({ where: { id: rel.id } });
      expect(row.status).toBe(ReleaseStatus.BUILT);
    }

    // 5. Start both containers and verify distinct dynamic ports & versions.
    const startV1 = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/releases/${relV1.id}/start`,
      headers: authHeader,
      payload: { healthcheck: { path: '/health', intervalMs: 150, timeoutMs: 1_500, retries: 20 } },
    });
    const startV2 = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/releases/${relV2.id}/start`,
      headers: authHeader,
      payload: { healthcheck: { path: '/health', intervalMs: 150, timeoutMs: 1_500, retries: 20 } },
    });
    expect(startV1.statusCode).toBe(200);
    expect(startV2.statusCode).toBe(200);

    const cV1 = startV1.json<{ container: StartedContainerResult }>().container;
    const cV2 = startV2.json<{ container: StartedContainerResult }>().container;
    expect(cV1.hostPort).not.toBe(cV2.hostPort);

    const hV1 = (await (await fetch(`${cV1.internalUrl}/health`)).json()) as {
      status: string;
      version: string;
    };
    const hV2 = (await (await fetch(`${cV2.internalUrl}/health`)).json()) as {
      status: string;
      version: string;
    };
    expect(hV1).toMatchObject({ status: 'ok', version: 'v1' });
    expect(hV2).toMatchObject({ status: 'ok', version: 'v2' });

    // 6. Toggle chaos on v2 -> verify 500 + latency while v1 stays 200 OK -> reset v2 -> recovers.
    const chaosRes = await fetch(`${cV2.internalUrl}/chaos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ errorRate: 1, latencyMs: 120, memoryMb: 16 }),
    });
    expect(chaosRes.status).toBe(200);

    const v2FailStart = performance.now();
    const v2FailRes = await fetch(`${cV2.internalUrl}/api/work`);
    const v2FailElapsed = performance.now() - v2FailStart;
    expect(v2FailRes.status).toBe(500);
    expect(v2FailElapsed).toBeGreaterThanOrEqual(100);

    const v1HealthyRes = await fetch(`${cV1.internalUrl}/api/work`);
    expect(v1HealthyRes.status).toBe(200);

    const resetRes = await fetch(`${cV2.internalUrl}/chaos/reset`, { method: 'POST' });
    expect(resetRes.status).toBe(200);

    const v2RecoveredRes = await fetch(`${cV2.internalUrl}/api/work`);
    expect(v2RecoveredRes.status).toBe(200);

    // 7. Stop both containers and verify zero leaked containers remain.
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/projects/${project.id}/releases/${relV1.id}/stop`,
          headers: authHeader,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/projects/${project.id}/releases/${relV2.id}/stop`,
          headers: authHeader,
        })
      ).statusCode,
    ).toBe(200);

    const remaining = await getDockerClient().listContainers({
      all: true,
      filters: { label: [`${CANARYFORGE_PROJECT_LABEL}=${projectSlug}`] },
    });
    expect(remaining).toHaveLength(0);
  }, 90_000);
});
