import { parseDotEnv, parseEnv } from '@canaryforge/shared';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createJwtService } from './auth/jwt.js';
import {
  AuditAction,
  disconnectDatabase,
  getPrismaClient,
  ReleaseStatus,
  ReleaseTrack,
} from './db/prisma.js';
import { createLoadGenerator, type LoadSessionSnapshot } from './simulator/load-generator.js';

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

function buildTestEnv() {
  return parseEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL:
      process.env['DATABASE_URL'] ??
      'postgresql://canaryforge:canaryforge_local_dev@127.0.0.1:5432/canaryforge',
    REDIS_URL: process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379',
    JWT_ACCESS_SECRET: 'test-sim-access-secret-key-at-least-32-chars-long',
    JWT_REFRESH_SECRET: 'test-sim-refresh-secret-key-at-least-32-chars-long',
    SECRETS_MASTER_KEY: 'test-sim-secrets-master-key-at-least-32-chars-long',
  });
}

function startMockEdgeProxy(): Promise<{
  readonly url: string;
  readonly getRequestCount: () => number;
  readonly getLastForceHeader: () => string | undefined;
  readonly close: () => Promise<void>;
}> {
  let count = 0;
  let lastForce: string | undefined;

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      count += 1;
      const force = req.headers['x-canary-force'];
      lastForce = typeof force === 'string' ? force : undefined;
      // Return 500 on every 3rd request, 200 otherwise
      const status = count % 3 === 0 ? 500 : 200;
      const body = JSON.stringify({ status, count });
      res.statusCode = status;
      res.setHeader('content-type', 'application/json');
      res.setHeader('content-length', String(Buffer.byteLength(body)));
      res.end(body);
    });
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0, backlog: 512 }, () => {
      const addr = server.address() as AddressInfo;
      const close = async (): Promise<void> => {
        server.closeAllConnections();
        await new Promise<void>((res, rej) => {
          server.close((err) => {
            if (err) {
              rej(err);
            } else {
              res();
            }
          });
        });
      };
      resolve({
        url: `http://127.0.0.1:${String(addr.port)}`,
        getRequestCount: () => count,
        getLastForceHeader: () => lastForce,
        close,
      });
    });
  });
}

function startMockChaosContainer(): Promise<{
  readonly port: number;
  readonly close: () => Promise<void>;
}> {
  let chaosState = { errorRate: 0, latencyMs: 0, memoryMb: 0, failHealth: false };

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/chaos' && req.method === 'GET') {
        const body = JSON.stringify(chaosState);
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(body);
        return;
      }
      if (req.url === '/chaos' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        req.on('end', () => {
          chaosState = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof chaosState;
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(chaosState));
        });
        return;
      }
      if (req.url === '/chaos/reset' && req.method === 'POST') {
        chaosState = { errorRate: 0, latencyMs: 0, memoryMb: 0, failHealth: false };
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(chaosState));
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      const addr = server.address() as AddressInfo;
      const close = async (): Promise<void> => {
        server.closeAllConnections();
        await new Promise<void>((res, rej) => {
          server.close((err) => {
            if (err) {
              rej(err);
            } else {
              res();
            }
          });
        });
      };
      resolve({ port: addr.port, close });
    });
  });
}

describe('Traffic/Load Generator & Chaos Control API (apps/api/src/simulator)', () => {
  const env = buildTestEnv();
  const prisma = getPrismaClient();
  const jwtService = createJwtService(env);

  const createdProjectIds: string[] = [];
  const createdUserIds: string[] = [];

  afterEach(async () => {
    for (const projectId of createdProjectIds.splice(0)) {
      await prisma.auditLog.deleteMany({
        where: {
          OR: [{ resourceId: projectId }, { metadata: { path: ['projectId'], equals: projectId } }],
        },
      });
      await prisma.project.deleteMany({ where: { id: projectId } });
    }
    for (const userId of createdUserIds.splice(0)) {
      await prisma.user.deleteMany({ where: { id: userId } });
    }
  });

  afterAll(async () => {
    await disconnectDatabase(prisma);
  });

  async function seedProjectFixture(options?: {
    readonly v2Running?: boolean;
    readonly v2Port?: number;
  }) {
    const suffix = randomUUID().slice(0, 8);
    const admin = await prisma.user.create({
      data: {
        email: `sim-admin-${suffix}@canaryforge.local`,
        name: 'Simulator Admin',
        passwordHash: 'test-hash',
        role: 'ADMIN',
      },
    });
    const viewer = await prisma.user.create({
      data: {
        email: `sim-viewer-${suffix}@canaryforge.local`,
        name: 'Simulator Viewer',
        passwordHash: 'test-hash',
        role: 'VIEWER',
      },
    });
    createdUserIds.push(admin.id, viewer.id);

    const project = await prisma.project.create({
      data: {
        name: `Sim Project ${suffix}`,
        slug: `sim-proj-${suffix}`,
        containerPort: 3000,
      },
    });
    createdProjectIds.push(project.id);

    const v2Running = options?.v2Running ?? false;
    const v2 = await prisma.release.create({
      data: {
        projectId: project.id,
        version: 'v2.0.0',
        track: ReleaseTrack.V2,
        status: v2Running ? ReleaseStatus.CANARY : ReleaseStatus.STOPPED,
        hostPort: v2Running ? (options?.v2Port ?? 46102) : null,
        internalUrl:
          v2Running && options?.v2Port !== undefined
            ? `http://127.0.0.1:${String(options.v2Port)}`
            : null,
        createdById: admin.id,
        startedAt: v2Running ? new Date() : null,
      },
    });

    if (v2Running) {
      await prisma.project.update({
        where: { id: project.id },
        data: { activeCanaryReleaseId: v2.id },
      });
    }

    const adminToken = (
      await jwtService.signAccessToken({ userId: admin.id, email: admin.email, role: 'ADMIN' })
    ).token;
    const viewerToken = (
      await jwtService.signAccessToken({ userId: viewer.id, email: viewer.email, role: 'VIEWER' })
    ).token;

    return { projectId: project.id, v2Id: v2.id, adminToken, viewerToken };
  }

  it('runs concurrent load bursts, records 2xx/5xx + latency stats, blocks duplicates (409), and stops cleanly', async () => {
    const mockProxy = await startMockEdgeProxy();
    const loadGenerator = createLoadGenerator({ defaultProxyBaseUrl: mockProxy.url });
    const fixture = await seedProjectFixture();
    const app = await buildApp({
      env,
      prisma,
      loadGenerator,
      checkDatabase: () => Promise.resolve({ ok: true, latencyMs: 1 }),
      checkRedis: () => Promise.resolve({ ok: true, latencyMs: 1 }),
    });

    try {
      // Unauthenticated -> 401; VIEWER start -> 403; invalid Zod payload -> 400; missing project -> 404
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/v1/projects/${fixture.projectId}/simulator/load`,
          })
        ).statusCode,
      ).toBe(401);

      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/projects/${fixture.projectId}/simulator/load/start`,
            headers: { Authorization: `Bearer ${fixture.viewerToken}` },
            payload: { durationSeconds: 2, rps: 20, concurrency: 5 },
          })
        ).statusCode,
      ).toBe(403);

      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/projects/${fixture.projectId}/simulator/load/start`,
            headers: { Authorization: `Bearer ${fixture.adminToken}` },
            payload: { rps: 500, path: 'no-slash' },
          })
        ).statusCode,
      ).toBe(400);

      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/v1/projects/${randomUUID()}/simulator/load`,
            headers: { Authorization: `Bearer ${fixture.adminToken}` },
          })
        ).statusCode,
      ).toBe(404);

      // Start valid load burst forcing v2
      const startRes = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${fixture.projectId}/simulator/load/start`,
        headers: { Authorization: `Bearer ${fixture.adminToken}` },
        payload: {
          targetBaseUrl: mockProxy.url,
          path: '/api/work',
          durationSeconds: 3,
          rps: 30,
          concurrency: 5,
          forceVersion: 'v2',
        },
      });
      expect(startRes.statusCode).toBe(200);

      // Duplicate concurrent start must fail with 409
      const dupRes = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${fixture.projectId}/simulator/load/start`,
        headers: { Authorization: `Bearer ${fixture.adminToken}` },
        payload: { durationSeconds: 2, rps: 10, concurrency: 2 },
      });
      expect(dupRes.statusCode).toBe(409);

      await new Promise((resolve) => setTimeout(resolve, 450));

      const stopRes = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${fixture.projectId}/simulator/load/stop`,
        headers: { Authorization: `Bearer ${fixture.adminToken}` },
      });
      expect(stopRes.statusCode).toBe(200);

      const statusRes = await app.inject({
        method: 'GET',
        url: `/api/v1/projects/${fixture.projectId}/simulator/load`,
        headers: { Authorization: `Bearer ${fixture.viewerToken}` },
      });
      expect(statusRes.statusCode).toBe(200);
      const snap = (JSON.parse(statusRes.body) as { data: LoadSessionSnapshot }).data;
      expect(snap.running).toBe(false);
      expect(snap.completedRequests).toBeGreaterThanOrEqual(5);
      expect(snap.status2xx).toBeGreaterThan(0);
      expect(snap.status5xx).toBeGreaterThan(0);
      expect(snap.p95LatencyMs).toBeGreaterThanOrEqual(0);
      expect(mockProxy.getLastForceHeader()).toBe('v2');
      expect(mockProxy.getRequestCount()).toBeGreaterThanOrEqual(5);
    } finally {
      loadGenerator.stopAllLoadGenerators();
      await app.close();
      await mockProxy.close();
    }
  });

  it('proxies chaos get/set/reset to running container, audits mutations, and returns 409 when stopped', async () => {
    const chaosServer = await startMockChaosContainer();
    const loadGenerator = createLoadGenerator({ defaultProxyBaseUrl: 'http://127.0.0.1:8080' });
    const app = await buildApp({
      env,
      prisma,
      loadGenerator,
      checkDatabase: () => Promise.resolve({ ok: true, latencyMs: 1 }),
      checkRedis: () => Promise.resolve({ ok: true, latencyMs: 1 }),
    });

    try {
      // Stopped release -> 409 Conflict
      const stoppedFixture = await seedProjectFixture({ v2Running: false });
      const stoppedRes = await app.inject({
        method: 'GET',
        url: `/api/v1/projects/${stoppedFixture.projectId}/simulator/chaos?version=v2`,
        headers: { Authorization: `Bearer ${stoppedFixture.viewerToken}` },
      });
      expect(stoppedRes.statusCode).toBe(409);

      // Running release -> full chaos get/set/reset + RBAC + validation
      const runningFixture = await seedProjectFixture({
        v2Running: true,
        v2Port: chaosServer.port,
      });

      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/projects/${runningFixture.projectId}/simulator/chaos`,
            headers: { Authorization: `Bearer ${runningFixture.viewerToken}` },
            payload: { version: 'v2', errorRate: 0.5 },
          })
        ).statusCode,
      ).toBe(403);

      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/projects/${runningFixture.projectId}/simulator/chaos`,
            headers: { Authorization: `Bearer ${runningFixture.adminToken}` },
            payload: { version: 'v2', errorRate: 2.5 },
          })
        ).statusCode,
      ).toBe(400);

      const setRes = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${runningFixture.projectId}/simulator/chaos`,
        headers: { Authorization: `Bearer ${runningFixture.adminToken}` },
        payload: {
          version: 'v2',
          errorRate: 0.6,
          latencyMs: 250,
          memoryMb: 16,
          failHealth: true,
        },
      });
      expect(setRes.statusCode).toBe(200);
      const setChaos = (
        JSON.parse(setRes.body) as {
          data: { chaos: { errorRate: number; latencyMs: number; failHealth: boolean } };
        }
      ).data.chaos;
      expect(setChaos).toEqual({
        errorRate: 0.6,
        latencyMs: 250,
        memoryMb: 16,
        failHealth: true,
      });

      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/projects/${runningFixture.projectId}/simulator/chaos?version=v2`,
        headers: { Authorization: `Bearer ${runningFixture.viewerToken}` },
      });
      expect(getRes.statusCode).toBe(200);
      expect(
        (JSON.parse(getRes.body) as { data: { chaos: { errorRate: number } } }).data.chaos
          .errorRate,
      ).toBe(0.6);

      const resetRes = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${runningFixture.projectId}/simulator/chaos/reset`,
        headers: { Authorization: `Bearer ${runningFixture.adminToken}` },
        payload: { version: 'v2' },
      });
      expect(resetRes.statusCode).toBe(200);
      expect(
        (JSON.parse(resetRes.body) as { data: { chaos: { errorRate: number } } }).data.chaos
          .errorRate,
      ).toBe(0);

      const chaosAudits = await prisma.auditLog.count({
        where: { resourceId: runningFixture.v2Id, action: AuditAction.CHAOS_UPDATED },
      });
      expect(chaosAudits).toBe(2);
    } finally {
      loadGenerator.stopAllLoadGenerators();
      await app.close();
      await chaosServer.close();
    }
  });
});
