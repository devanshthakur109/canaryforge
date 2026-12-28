import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDemoServer, type DemoServiceInstance } from './server.js';

describe('demo-service HTTP & runtime chaos endpoints', () => {
  let instance: DemoServiceInstance;
  let baseUrl: string;

  beforeAll(async () => {
    instance = createDemoServer({ version: 'v2-test', project: 'orders-demo' });
    await new Promise<void>((resolve) => {
      instance.server.listen(0, '127.0.0.1', resolve);
    });
    const addr = instance.server.address();
    if (addr === null || typeof addr === 'string') {
      throw new Error('Failed to bind ephemeral port');
    }
    baseUrl = `http://127.0.0.1:${String(addr.port)}`;
  });

  afterAll(async () => {
    instance.resetChaos();
    await new Promise<void>((resolve, reject) => {
      instance.server.close((err) => {
        if (err !== undefined) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  });

  it('serves healthy /health, /, and /api/work responses with version header', async () => {
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('x-canaryforge-version')).toBe('v2-test');
    const health = (await healthRes.json()) as {
      status: string;
      version: string;
      instanceId: string;
      uptimeMs: number;
    };
    expect(health.status).toBe('ok');
    expect(health.version).toBe('v2-test');
    expect(health.instanceId).toBe(instance.instanceId);
    expect(health.uptimeMs).toBeGreaterThanOrEqual(0);

    const workRes = await fetch(`${baseUrl}/api/work`);
    expect(workRes.status).toBe(200);
    const work = (await workRes.json()) as {
      status: string;
      project: string;
      requestCount: number;
    };
    expect(work.status).toBe('ok');
    expect(work.project).toBe('orders-demo');
    expect(work.requestCount).toBe(1);

    const rootRes = await fetch(`${baseUrl}/`);
    expect(rootRes.status).toBe(200);

    const notFoundRes = await fetch(`${baseUrl}/missing`);
    expect(notFoundRes.status).toBe(404);
  });

  it('applies deterministic errorRate=1, latencyMs, memoryMb, failHealth, and recovers on /chaos/reset', async () => {
    const setChaosRes = await fetch(`${baseUrl}/chaos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        errorRate: 1,
        latencyMs: 120,
        memoryMb: 16,
        failHealth: true,
      }),
    });
    expect(setChaosRes.status).toBe(200);
    const setBody = (await setChaosRes.json()) as {
      chaos: {
        errorRate: number;
        latencyMs: number;
        memoryMb: number;
        allocatedMemoryMb: number;
        failHealth: boolean;
      };
    };
    expect(setBody.chaos).toMatchObject({
      errorRate: 1,
      latencyMs: 120,
      memoryMb: 16,
      allocatedMemoryMb: 16,
      failHealth: true,
    });

    const healthDown = await fetch(`${baseUrl}/health`);
    expect(healthDown.status).toBe(503);

    const startedAt = performance.now();
    const failWork = await fetch(`${baseUrl}/api/work`);
    const elapsedMs = performance.now() - startedAt;
    expect(failWork.status).toBe(500);
    expect(elapsedMs).toBeGreaterThanOrEqual(100);

    // /chaos stays responsive even while errorRate=1 and failHealth=true.
    const chaosGet = await fetch(`${baseUrl}/chaos`);
    expect(chaosGet.status).toBe(200);

    const resetRes = await fetch(`${baseUrl}/chaos/reset`, { method: 'POST' });
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as {
      reset: boolean;
      chaos: {
        errorRate: number;
        latencyMs: number;
        memoryMb: number;
        allocatedMemoryMb: number;
        failHealth: boolean;
      };
    };
    expect(resetBody.reset).toBe(true);
    expect(resetBody.chaos).toMatchObject({
      errorRate: 0,
      latencyMs: 0,
      memoryMb: 0,
      allocatedMemoryMb: 0,
      failHealth: false,
    });

    expect((await fetch(`${baseUrl}/health`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/work`)).status).toBe(200);
  });

  it('rejects invalid /chaos payloads with 400', async () => {
    const invalidBodies = [
      JSON.stringify({ errorRate: 1.5 }),
      JSON.stringify({ errorRate: -0.1 }),
      JSON.stringify({ latencyMs: 9_999 }),
      JSON.stringify({ latencyMs: 12.5 }),
      JSON.stringify({ memoryMb: 512 }),
      JSON.stringify({ failHealth: 'yes' }),
      JSON.stringify({ unexpected: true }),
      '{bad-json',
    ];

    for (const body of invalidBodies) {
      const res = await fetch(`${baseUrl}/chaos`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      expect(res.status, body).toBe(400);
    }
  });
});
