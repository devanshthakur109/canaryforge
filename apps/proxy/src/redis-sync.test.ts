import { parseDotEnv, type ProxyRoutingConfig } from '@canaryforge/shared';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { Redis } from 'ioredis';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PROXY_HEALTH_PATH,
  PROXY_ROUTE_EVENTS_CHANNEL,
  PROXY_ROUTES_HASH_KEY,
  createProxyServer,
  createRedisRouteSync,
  createRoutingTable,
  type RouteSyncStatus,
} from './index.js';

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

interface TestUpstream {
  readonly url: string;
  readonly close: () => Promise<void>;
}

interface HttpResult {
  readonly statusCode: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

interface TcpRelay {
  readonly port: number;
  readonly redisUrl: string;
  readonly cut: () => Promise<void>;
  readonly restore: () => Promise<void>;
  readonly close: () => Promise<void>;
}

function startTestUpstream(label: 'v1' | 'v2'): Promise<TestUpstream> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const payload = JSON.stringify({ version: label, url: req.url ?? '/' });
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.setHeader('content-length', String(Buffer.byteLength(payload)));
      res.end(payload);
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
      resolve({ url: `http://127.0.0.1:${String(addr.port)}`, close });
    });
  });
}

function httpRequest(
  baseUrl: string,
  reqPath: string,
  agent?: http.Agent | false,
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(baseUrl);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number.parseInt(parsed.port, 10),
        path: reqPath,
        method: 'GET',
        agent: agent ?? false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function startTcpRelay(targetHost: string, targetPort: number): Promise<TcpRelay> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((clientSocket) => {
    const upstreamSocket = net.createConnection({ host: targetHost, port: targetPort });
    sockets.add(clientSocket);
    sockets.add(upstreamSocket);

    const dropBoth = (): void => {
      sockets.delete(clientSocket);
      sockets.delete(upstreamSocket);
      clientSocket.destroy();
      upstreamSocket.destroy();
    };

    clientSocket.on('error', dropBoth);
    upstreamSocket.on('error', dropBoth);
    clientSocket.on('close', dropBoth);
    upstreamSocket.on('close', dropBoth);

    clientSocket.pipe(upstreamSocket);
    upstreamSocket.pipe(clientSocket);
  });

  const listenOnPort = (port: number): Promise<number> =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port }, () => {
        server.off('error', reject);
        const addr = server.address() as AddressInfo;
        resolve(addr.port);
      });
    });

  const port = await listenOnPort(0);

  const cut = async (): Promise<void> => {
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  };

  const restore = async (): Promise<void> => {
    if (!server.listening) {
      await listenOnPort(port);
    }
  };

  const close = async (): Promise<void> => {
    await cut();
  };

  return {
    port,
    redisUrl: `redis://127.0.0.1:${String(port)}`,
    cut,
    restore,
    close,
  };
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  label = 'condition',
  pollMs = 5,
): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  throw new Error(`Timed out waiting for ${label} after ${String(timeoutMs)}ms`);
}

function buildConfig(
  projectSlug: string,
  v1Url: string,
  v2Url: string,
  stableWeight: number,
  canaryWeight: number,
  configVersion: number,
): ProxyRoutingConfig {
  return {
    configVersion,
    projectId: randomUUID(),
    projectSlug,
    updatedAt: new Date().toISOString(),
    stable: {
      releaseId: randomUUID(),
      version: 'v1.0.0',
      track: 'V1',
      url: v1Url,
      healthy: true,
    },
    canary: {
      releaseId: randomUUID(),
      version: 'v2.0.0',
      track: 'V2',
      url: v2Url,
      healthy: true,
    },
    stableWeight,
    canaryWeight,
    forceHeaderName: 'X-Canary-Force',
    stickySession: {
      enabled: false,
      cookieName: 'cf_canary_track',
      ttlSeconds: 3600,
    },
    mode: 'MANUAL',
  };
}

describe('Proxy Redis Hot-Reload & Safe Fallback Cache (@canaryforge/proxy)', () => {
  const baseRedisUrl = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
  const redisPassword = process.env['REDIS_PASSWORD'];
  const parsedRedisUrl = new URL(baseRedisUrl);
  const redisHost = parsedRedisUrl.hostname;
  const redisPort = parsedRedisUrl.port !== '' ? Number.parseInt(parsedRedisUrl.port, 10) : 6379;

  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn !== undefined) {
        await fn();
      }
    }
  });

  function createPublisherClient(): Redis {
    const client = new Redis(baseRedisUrl, {
      ...(redisPassword !== undefined && redisPassword !== '' ? { password: redisPassword } : {}),
    });
    cleanups.push(async () => {
      if (client.status !== 'end') {
        await client.quit();
      }
    });
    return client;
  }

  it('hydrates on bootstrap, swaps 90/10 -> 100/0 in <100ms with 0 drops, and handles REMOVE', async () => {
    const publisher = createPublisherClient();
    const v1 = await startTestUpstream('v1');
    cleanups.push(v1.close);
    const v2 = await startTestUpstream('v2');
    cleanups.push(v2.close);

    const slug = `hotreload-${randomUUID().slice(0, 8)}`;
    const corruptSlug = `corrupt-${randomUUID().slice(0, 8)}`;
    cleanups.push(async () => {
      await publisher.hdel(PROXY_ROUTES_HASH_KEY, slug, corruptSlug);
    });

    const initialConfig = buildConfig(slug, v1.url, v2.url, 90, 10, 1);
    await publisher.hset(PROXY_ROUTES_HASH_KEY, slug, JSON.stringify(initialConfig));
    await publisher.hset(PROXY_ROUTES_HASH_KEY, corruptSlug, '{not-valid-json');

    const routingTable = createRoutingTable();
    const routeSync = createRedisRouteSync({
      redisUrl: baseRedisUrl,
      ...(redisPassword !== undefined && redisPassword !== '' ? { redisPassword } : {}),
      routingTable,
    });
    cleanups.push(routeSync.close);

    const proxy = createProxyServer({ routingTable, routeSync });
    const addr = await proxy.listen(0, '127.0.0.1');
    cleanups.push(proxy.close);

    const bootstrap = await routeSync.start();
    expect(bootstrap.ok).toBe(true);
    expect(bootstrap.skippedCount).toBeGreaterThanOrEqual(1);
    expect(routingTable.getProjectRoute(slug)?.v1Weight).toBe(90);
    expect(routingTable.getProjectRoute(slug)?.v2Weight).toBe(10);

    // Health reports live connected non-stale sync state
    const healthRes = await httpRequest(addr.url, PROXY_HEALTH_PATH);
    expect(healthRes.statusCode).toBe(200);
    const healthJson = JSON.parse(healthRes.body) as { routeSync: RouteSyncStatus };
    expect(healthJson.routeSync.connected).toBe(true);
    expect(healthJson.routeSync.stale).toBe(false);

    // Verify 90/10 split active + zero dropped requests during live rollback swap to 100/0
    const agent = new http.Agent({ keepAlive: true, maxSockets: 16 });
    cleanups.push(() => {
      agent.destroy();
      return Promise.resolve();
    });

    const preRollback = await httpRequest(addr.url, `/p/${slug}/check`, agent);
    expect(preRollback.statusCode).toBe(200);

    const rollbackConfig = buildConfig(slug, v1.url, v2.url, 100, 0, 2);

    const concurrentTraffic = Promise.all(
      Array.from({ length: 60 }, () => httpRequest(addr.url, `/p/${slug}/api`, agent)),
    );

    await publisher.hset(PROXY_ROUTES_HASH_KEY, slug, JSON.stringify(rollbackConfig));
    const swapStartMs = performance.now();
    await publisher.publish(
      PROXY_ROUTE_EVENTS_CHANNEL,
      JSON.stringify({ type: 'UPSERT', projectSlug: slug, timestamp: new Date().toISOString() }),
    );

    let swapLatencyMs: number | undefined;
    try {
      await waitForCondition(
        () => routingTable.getProjectRoute(slug)?.v1Weight === 100,
        1_000,
        '100/0 rollback swap',
        2,
      );
      swapLatencyMs = performance.now() - swapStartMs;
    } finally {
      const trafficResults = await concurrentTraffic;
      for (const res of trafficResults) {
        expect(res.statusCode).toBe(200);
      }
    }
    expect(swapLatencyMs).toBeDefined();
    expect(swapLatencyMs).toBeLessThan(100);

    const postRollback = await Promise.all(
      Array.from({ length: 20 }, () => httpRequest(addr.url, `/p/${slug}/after`, agent)),
    );
    for (const res of postRollback) {
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-canary-version']).toBe('v1');
    }

    // REMOVE event deletes route -> next request returns 404
    await publisher.hdel(PROXY_ROUTES_HASH_KEY, slug);
    await publisher.publish(
      PROXY_ROUTE_EVENTS_CHANNEL,
      JSON.stringify({ type: 'REMOVE', projectSlug: slug, timestamp: new Date().toISOString() }),
    );
    await waitForCondition(
      () => routingTable.getProjectRoute(slug) === undefined,
      1_000,
      'route removal',
    );

    const removedRes = await httpRequest(addr.url, `/p/${slug}/after`, agent);
    expect(removedRes.statusCode).toBe(404);
  });

  it('serves cached routes safely during Redis outage (stale: true) and resyncs missed updates on reconnect', async () => {
    const publisher = createPublisherClient();
    const relay = await startTcpRelay(redisHost, redisPort);
    cleanups.push(relay.close);

    const v1 = await startTestUpstream('v1');
    cleanups.push(v1.close);
    const v2 = await startTestUpstream('v2');
    cleanups.push(v2.close);

    const slug = `fallback-${randomUUID().slice(0, 8)}`;
    cleanups.push(async () => {
      await publisher.hdel(PROXY_ROUTES_HASH_KEY, slug);
    });

    const initialConfig = buildConfig(slug, v1.url, v2.url, 100, 0, 1);
    await publisher.hset(PROXY_ROUTES_HASH_KEY, slug, JSON.stringify(initialConfig));

    const routingTable = createRoutingTable();
    const routeSync = createRedisRouteSync({
      redisUrl: relay.redisUrl,
      ...(redisPassword !== undefined && redisPassword !== '' ? { redisPassword } : {}),
      routingTable,
      connectTimeoutMs: 500,
      commandTimeoutMs: 500,
      maxRetryDelayMs: 200,
    });
    cleanups.push(routeSync.close);

    const proxy = createProxyServer({ routingTable, routeSync });
    const addr = await proxy.listen(0, '127.0.0.1');
    cleanups.push(proxy.close);

    const bootstrap = await routeSync.start();
    expect(bootstrap.ok).toBe(true);

    const beforeOutage = await httpRequest(addr.url, `/p/${slug}/ping`);
    expect(beforeOutage.statusCode).toBe(200);
    expect(beforeOutage.headers['x-canary-version']).toBe('v1');

    // Cut the Redis TCP connection to simulate a real Redis outage
    await relay.cut();
    await waitForCondition(() => routeSync.getStatus().stale, 3_000, 'stale status on outage');

    const healthDuringOutage = await httpRequest(addr.url, PROXY_HEALTH_PATH);
    expect(healthDuringOutage.statusCode).toBe(200);
    const healthOutageJson = JSON.parse(healthDuringOutage.body) as { routeSync: RouteSyncStatus };
    expect(healthOutageJson.routeSync.connected).toBe(false);
    expect(healthOutageJson.routeSync.stale).toBe(true);

    // Cached routes MUST keep serving 200 OK uninterrupted during the outage
    const duringOutage = await Promise.all(
      Array.from({ length: 15 }, () => httpRequest(addr.url, `/p/${slug}/still-alive`)),
    );
    for (const res of duringOutage) {
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-canary-version']).toBe('v1');
    }

    // Write a missed update directly to Redis while proxy is disconnected
    const missedUpdate = buildConfig(slug, v1.url, v2.url, 0, 100, 2);
    await publisher.hset(PROXY_ROUTES_HASH_KEY, slug, JSON.stringify(missedUpdate));

    // Restore Redis connectivity -> auto-reconnect must rehydrate the missed update
    await relay.restore();
    await waitForCondition(
      () => {
        const status = routeSync.getStatus();
        return (
          status.connected && !status.stale && routingTable.getProjectRoute(slug)?.v2Weight === 100
        );
      },
      5_000,
      'auto-reconnect and missed update resync',
    );

    const afterReconnect = await httpRequest(addr.url, `/p/${slug}/post-heal`);
    expect(afterReconnect.statusCode).toBe(200);
    expect(afterReconnect.headers['x-canary-version']).toBe('v2');
  });
});
