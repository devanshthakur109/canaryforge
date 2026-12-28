import { apiErrorResponseSchema } from '@canaryforge/shared';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PROXY_HEALTH_PATH,
  RoutingTableValidationError,
  createProxyServer,
  createRoutingTable,
  parseCookies,
  selectTargetVersion,
  type ProxyRequestTelemetryEvent,
  type ProxyServerInstance,
} from './index.js';

interface TestUpstream {
  readonly server: http.Server;
  readonly url: string;
  readonly close: () => Promise<void>;
}

interface HttpResult {
  readonly statusCode: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

const TEST_TIMESTAMP = '2026-12-28T06:30:00.000Z';

function startTestUpstream(
  label: 'v1' | 'v2',
  options: { readonly delayMs?: number } = {},
): Promise<TestUpstream> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const handle = (): void => {
        const bodyChunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => {
          bodyChunks.push(chunk);
        });
        req.on('end', () => {
          const payload = JSON.stringify({
            version: label,
            method: req.method ?? 'GET',
            url: req.url ?? '/',
            forwardedFor: req.headers['x-forwarded-for'] ?? null,
            forwardedHost: req.headers['x-forwarded-host'] ?? null,
            forwardedProto: req.headers['x-forwarded-proto'] ?? null,
            body: Buffer.concat(bodyChunks).toString('utf8'),
          });
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.setHeader('set-cookie', `upstream_sess=${label}-sess; Path=/`);
          res.setHeader('content-length', String(Buffer.byteLength(payload)));
          res.end(payload);
        });
      };

      const rawUrl = req.url ?? '/';
      const delayMatch = /[?&]delayMs=(\d+)/.exec(rawUrl);
      const parsedDelay = delayMatch?.[1] !== undefined ? Number.parseInt(delayMatch[1], 10) : 0;
      const delayMs = parsedDelay > 0 ? parsedDelay : (options.delayMs ?? 0);

      if (delayMs > 0) {
        const timer = setTimeout(handle, delayMs);
        res.on('close', () => {
          clearTimeout(timer);
        });
      } else {
        handle();
      }
    });

    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0, backlog: 2048 }, () => {
      const addr = server.address() as AddressInfo;
      const url = `http://127.0.0.1:${String(addr.port)}`;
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
      resolve({ server, url, close });
    });
  });
}

function httpRequest(
  baseUrl: string,
  path: string,
  options: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly agent?: http.Agent | false;
  } = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(baseUrl);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number.parseInt(parsed.port, 10),
        path,
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
        agent: options.agent ?? false,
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
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function extractCookieValue(
  setCookieHeader: string | string[] | undefined,
  name: string,
): string | undefined {
  if (setCookieHeader === undefined) {
    return undefined;
  }
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const entry of list) {
    const pair = entry.split(';')[0]?.trim();
    if (pair === undefined) {
      continue;
    }
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    if (pair.slice(0, eqIdx).trim() === name) {
      return pair.slice(eqIdx + 1).trim();
    }
  }
  return undefined;
}

describe('Dynamic Edge Reverse Proxy (@canaryforge/proxy)', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn !== undefined) {
        await fn();
      }
    }
  });

  async function setupPair(options?: {
    readonly upstreamTimeoutMs?: number;
    readonly shutdownDrainTimeoutMs?: number;
    readonly onRequestComplete?: (event: ProxyRequestTelemetryEvent) => void | Promise<void>;
  }): Promise<{
    readonly v1: TestUpstream;
    readonly v2: TestUpstream;
    readonly proxy: ProxyServerInstance;
    readonly proxyUrl: string;
  }> {
    const v1 = await startTestUpstream('v1');
    cleanups.push(v1.close);
    const v2 = await startTestUpstream('v2');
    cleanups.push(v2.close);

    const proxy = createProxyServer({
      ...(options?.upstreamTimeoutMs !== undefined
        ? { upstreamTimeoutMs: options.upstreamTimeoutMs }
        : {}),
      ...(options?.shutdownDrainTimeoutMs !== undefined
        ? { shutdownDrainTimeoutMs: options.shutdownDrainTimeoutMs }
        : {}),
      ...(options?.onRequestComplete !== undefined
        ? { onRequestComplete: options.onRequestComplete }
        : {}),
    });
    const addr = await proxy.listen(0, '127.0.0.1');
    cleanups.push(proxy.close);

    return { v1, v2, proxy, proxyUrl: addr.url };
  }

  it('validates routing table atomically and rejects invalid weights or duplicate slugs', () => {
    const table = createRoutingTable();
    const initial = table.setProjectRoute({
      projectSlug: 'billing-api',
      v1Target: 'http://127.0.0.1:4101',
      v2Target: 'http://127.0.0.1:4102',
      v1Weight: 90,
      v2Weight: 10,
      stickySessions: true,
      version: 1,
      updatedAt: TEST_TIMESTAMP,
    });

    expect(Object.isFrozen(initial)).toBe(true);
    expect(initial.stickyCookieName).toBe('cf_canary_route_billing-api');

    expect(() =>
      table.setProjectRoute({
        projectSlug: 'billing-api',
        v1Target: 'http://127.0.0.1:4101',
        v2Target: 'http://127.0.0.1:4102',
        v1Weight: 80,
        v2Weight: 30,
        version: 2,
        updatedAt: TEST_TIMESTAMP,
      }),
    ).toThrow(RoutingTableValidationError);

    expect(() =>
      table.replaceAllRoutes([
        {
          projectSlug: 'svc-a',
          v1Target: 'http://127.0.0.1:4201',
          v2Target: null,
          v1Weight: 100,
          v2Weight: 0,
          version: 1,
          updatedAt: TEST_TIMESTAMP,
        },
        {
          projectSlug: 'svc-a',
          v1Target: 'http://127.0.0.1:4202',
          v2Target: null,
          v1Weight: 100,
          v2Weight: 0,
          version: 2,
          updatedAt: TEST_TIMESTAMP,
        },
      ]),
    ).toThrow(RoutingTableValidationError);

    // Original snapshot remains intact after failed replaceAllRoutes
    expect(table.size).toBe(1);
    expect(table.getProjectRoute('billing-api')?.v1Weight).toBe(90);
    expect(table.removeProjectRoute('billing-api')).toBe(true);
    expect(table.getProjectRoute('billing-api')).toBeUndefined();
  });

  it('serves /__canaryforge/health without colliding with proxied /health and preserves X-Forwarded-* headers', async () => {
    const { v1, proxy, proxyUrl } = await setupPair();
    proxy.routingTable.setProjectRoute({
      projectSlug: 'demo-app',
      v1Target: v1.url,
      v2Target: null,
      v1Weight: 100,
      v2Weight: 0,
      version: 1,
      updatedAt: TEST_TIMESTAMP,
    });

    const proxyHealth = await httpRequest(proxyUrl, PROXY_HEALTH_PATH);
    expect(proxyHealth.statusCode).toBe(200);
    const healthJson = JSON.parse(proxyHealth.body) as { status: string; routesCount: number };
    expect(healthJson.status).toBe('ok');
    expect(healthJson.routesCount).toBe(1);

    const proxiedByPath = await httpRequest(proxyUrl, '/p/demo-app/health?probe=1', {
      headers: {
        'x-forwarded-for': '203.0.113.9',
        'x-forwarded-host': 'edge.canaryforge.local',
        'x-forwarded-proto': 'https',
      },
    });
    expect(proxiedByPath.statusCode).toBe(200);
    expect(proxiedByPath.headers['x-canary-version']).toBe('v1');
    expect(proxiedByPath.headers['x-canary-project']).toBe('demo-app');
    const pathBody = JSON.parse(proxiedByPath.body) as {
      version: string;
      url: string;
      forwardedFor: string;
      forwardedHost: string;
      forwardedProto: string;
    };
    expect(pathBody.version).toBe('v1');
    expect(pathBody.url).toBe('/health?probe=1');
    expect(pathBody.forwardedFor).toContain('203.0.113.9');
    expect(pathBody.forwardedHost).toBe('edge.canaryforge.local');
    expect(pathBody.forwardedProto).toBe('https');

    const proxiedByHeader = await httpRequest(proxyUrl, '/api/items?limit=5', {
      headers: { 'X-Canary-Project': 'demo-app' },
    });
    expect(proxiedByHeader.statusCode).toBe(200);
    expect(proxiedByHeader.headers['x-canary-version']).toBe('v1');
    const headerBody = JSON.parse(proxiedByHeader.body) as { url: string };
    expect(headerBody.url).toBe('/api/items?limit=5');
  });

  it('handles 500 concurrent requests on a 90/10 split with 0 failures and records telemetry', async () => {
    const telemetry: ProxyRequestTelemetryEvent[] = [];
    const { v1, v2, proxy, proxyUrl } = await setupPair({
      onRequestComplete: (event) => {
        telemetry.push(event);
      },
    });

    proxy.routingTable.setProjectRoute({
      projectSlug: 'checkout',
      v1Target: v1.url,
      v2Target: v2.url,
      v1Weight: 90,
      v2Weight: 10,
      stickySessions: false,
      version: 1,
      updatedAt: TEST_TIMESTAMP,
    });

    const clientAgent = new http.Agent({ keepAlive: true, maxSockets: 100 });
    cleanups.push(() => {
      clientAgent.destroy();
      return Promise.resolve();
    });

    const total = 500;
    const results = await Promise.all(
      Array.from({ length: total }, () =>
        httpRequest(proxyUrl, '/p/checkout/api/work', { agent: clientAgent }),
      ),
    );

    let v1Count = 0;
    let v2Count = 0;
    for (const res of results) {
      expect(res.statusCode).toBe(200);
      const headerVersion = res.headers['x-canary-version'];
      const parsed = JSON.parse(res.body) as { version: string };
      expect(headerVersion).toBe(parsed.version);
      expect(res.headers['x-canary-project']).toBe('checkout');
      if (headerVersion === 'v1') {
        v1Count += 1;
      } else if (headerVersion === 'v2') {
        v2Count += 1;
      }
    }

    expect(v1Count + v2Count).toBe(total);
    // For N=500, p=0.10, std dev ~ 6.7 -> [15, 85] is >5 sigma (effectively zero flake risk)
    expect(v2Count).toBeGreaterThanOrEqual(15);
    expect(v2Count).toBeLessThanOrEqual(85);
    expect(v1Count).toBeGreaterThanOrEqual(415);
    expect(v1Count).toBeLessThanOrEqual(485);

    expect(telemetry).toHaveLength(total);
    const telemetryV2 = telemetry.filter((e) => e.version === 'v2').length;
    expect(telemetryV2).toBe(v2Count);
    for (const event of telemetry) {
      expect(event.projectSlug).toBe('checkout');
      expect(event.statusCode).toBe(200);
      expect(event.method).toBe('GET');
      expect(event.path).toBe('/api/work');
      expect(event.latencyMs).toBeGreaterThanOrEqual(0);
      expect(Number.isNaN(Date.parse(event.timestamp))).toBe(false);
    }
  });

  it('enforces X-Canary-Force overrides (v1, v2, true) and returns 503 if forced target is unavailable', async () => {
    const { v1, v2, proxy, proxyUrl } = await setupPair();
    proxy.routingTable.setProjectRoute({
      projectSlug: 'search',
      v1Target: v1.url,
      v2Target: v2.url,
      v1Weight: 100,
      v2Weight: 0,
      stickySessions: true,
      version: 1,
      updatedAt: TEST_TIMESTAMP,
    });

    const forcedV2 = await Promise.all(
      Array.from({ length: 10 }, () =>
        httpRequest(proxyUrl, '/p/search/q', { headers: { 'X-Canary-Force': 'v2' } }),
      ),
    );
    for (const res of forcedV2) {
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-canary-version']).toBe('v2');
    }

    const forcedTrue = await httpRequest(proxyUrl, '/p/search/q', {
      headers: { 'X-Canary-Force': 'true' },
    });
    expect(forcedTrue.statusCode).toBe(200);
    expect(forcedTrue.headers['x-canary-version']).toBe('v2');

    const forcedV1 = await httpRequest(proxyUrl, '/p/search/q', {
      headers: { 'X-Canary-Force': 'v1' },
    });
    expect(forcedV1.statusCode).toBe(200);
    expect(forcedV1.headers['x-canary-version']).toBe('v1');

    // Remove v2 target -> X-Canary-Force: v2 / true must return clean 503
    proxy.routingTable.setProjectRoute({
      projectSlug: 'search',
      v1Target: v1.url,
      v2Target: null,
      v1Weight: 100,
      v2Weight: 0,
      stickySessions: true,
      version: 2,
      updatedAt: TEST_TIMESTAMP,
    });

    const unavailable = await httpRequest(proxyUrl, '/p/search/q', {
      headers: { 'X-Canary-Force': 'true' },
    });
    expect(unavailable.statusCode).toBe(503);
    const parsedErr = apiErrorResponseSchema.parse(JSON.parse(unavailable.body));
    expect(parsedErr.error.code).toBe('SERVICE_UNAVAILABLE');
  });

  it('keeps sticky sessions pinned and immediately overrides stale v2 cookies after rollback to 100/0', async () => {
    const { v1, v2, proxy, proxyUrl } = await setupPair();
    const cookieName = 'cf_canary_route_orders';

    const routeV1 = proxy.routingTable.setProjectRoute({
      projectSlug: 'orders',
      v1Target: v1.url,
      v2Target: v2.url,
      v1Weight: 50,
      v2Weight: 50,
      stickySessions: true,
      version: 1,
      updatedAt: TEST_TIMESTAMP,
    });

    // Deterministic unit check on selectTargetVersion
    expect(
      selectTargetVersion(routeV1, { headers: { cookie: `${cookieName}=v2` } }, () => 0.01),
    ).toMatchObject({ ok: true, version: 'v2', reason: 'sticky_cookie', setStickyCookie: false });

    // Live sticky pin via proxy (preserves upstream Set-Cookie too)
    const first = await httpRequest(proxyUrl, '/p/orders/cart');
    expect(first.statusCode).toBe(200);
    const assigned = extractCookieValue(first.headers['set-cookie'], cookieName);
    expect(assigned === 'v1' || assigned === 'v2').toBe(true);
    expect(extractCookieValue(first.headers['set-cookie'], 'upstream_sess')).toBe(
      `${assigned!}-sess`,
    );

    const rawSetCookie = Array.isArray(first.headers['set-cookie'])
      ? first.headers['set-cookie'].find((c) => c.startsWith(`${cookieName}=`))
      : first.headers['set-cookie'];
    expect(rawSetCookie).toContain('HttpOnly');
    expect(rawSetCookie).toContain('SameSite=Lax');
    expect(rawSetCookie).toContain('Path=/');
    expect(rawSetCookie).not.toContain('Secure');

    // Behind TLS-terminating proxy: X-Forwarded-Proto: https emits `; Secure`
    const httpsRes = await httpRequest(proxyUrl, '/p/orders/cart', {
      headers: { 'x-forwarded-proto': 'https, http' },
    });
    expect(httpsRes.statusCode).toBe(200);
    const httpsSetCookie = Array.isArray(httpsRes.headers['set-cookie'])
      ? httpsRes.headers['set-cookie'].find((c) => c.startsWith(`${cookieName}=`))
      : httpsRes.headers['set-cookie'];
    expect(httpsSetCookie).toContain('Secure');

    for (let i = 0; i < 15; i += 1) {
      const pinned = await httpRequest(proxyUrl, '/p/orders/cart', {
        headers: { cookie: `${cookieName}=v2` },
      });
      expect(pinned.statusCode).toBe(200);
      expect(pinned.headers['x-canary-version']).toBe('v2');
    }

    // Atomic rollback to 100/0 -> stale v2 cookie MUST immediately route to v1 and refresh cookie
    proxy.routingTable.setProjectRoute({
      projectSlug: 'orders',
      v1Target: v1.url,
      v2Target: v2.url,
      v1Weight: 100,
      v2Weight: 0,
      stickySessions: true,
      version: 2,
      updatedAt: TEST_TIMESTAMP,
    });

    const rolledBack = await httpRequest(proxyUrl, '/p/orders/cart', {
      headers: { cookie: `${cookieName}=v2` },
    });
    expect(rolledBack.statusCode).toBe(200);
    expect(rolledBack.headers['x-canary-version']).toBe('v1');
    const refreshed = extractCookieValue(rolledBack.headers['set-cookie'], cookieName);
    expect(refreshed).toBe('v1');
    expect(parseCookies(`${cookieName}=v2`).get(cookieName)).toBe('v2');
  });

  it('drops zero active connections during live atomic weight swaps and graceful shutdown', async () => {
    const { v1, v2, proxy, proxyUrl } = await setupPair({
      shutdownDrainTimeoutMs: 5_000,
    });

    proxy.routingTable.setProjectRoute({
      projectSlug: 'payments',
      v1Target: v1.url,
      v2Target: v2.url,
      v1Weight: 80,
      v2Weight: 20,
      version: 1,
      updatedAt: TEST_TIMESTAMP,
    });

    // Launch slow requests + trigger atomic swaps mid-flight
    const swapRequests = Array.from({ length: 40 }, (_, idx) =>
      httpRequest(proxyUrl, `/p/payments/charge?idx=${String(idx)}&delayMs=60`),
    );

    await new Promise((resolve) => setTimeout(resolve, 15));
    proxy.routingTable.setProjectRoute({
      projectSlug: 'payments',
      v1Target: v1.url,
      v2Target: v2.url,
      v1Weight: 20,
      v2Weight: 80,
      version: 2,
      updatedAt: TEST_TIMESTAMP,
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    proxy.routingTable.setProjectRoute({
      projectSlug: 'payments',
      v1Target: v1.url,
      v2Target: v2.url,
      v1Weight: 100,
      v2Weight: 0,
      version: 3,
      updatedAt: TEST_TIMESTAMP,
    });

    const swapResults = await Promise.all(swapRequests);
    for (const res of swapResults) {
      expect(res.statusCode).toBe(200);
    }

    // Start a slow request and initiate graceful shutdown while it is still in-flight
    const inFlightPromise = httpRequest(proxyUrl, '/p/payments/settle?delayMs=180');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(proxy.getActiveRequestCount()).toBe(1);

    const closeStart = Date.now();
    const closePromise = proxy.close();
    expect(proxy.isShuttingDown()).toBe(true);

    const [inFlightRes] = await Promise.all([inFlightPromise, closePromise]);
    const closeElapsedMs = Date.now() - closeStart;
    expect(inFlightRes.statusCode).toBe(200);
    expect(inFlightRes.headers['x-canary-version']).toBe('v1');
    expect(closeElapsedMs).toBeGreaterThanOrEqual(100);
    expect(proxy.getActiveRequestCount()).toBe(0);
  });

  it('returns clean 404 for unknown project, 502 for unreachable upstream, and 504 on timeout without crashing', async () => {
    const telemetry: ProxyRequestTelemetryEvent[] = [];
    const { v1, v2, proxy, proxyUrl } = await setupPair({
      upstreamTimeoutMs: 120,
      onRequestComplete: (event) => {
        telemetry.push(event);
      },
    });

    // Reserve and immediately close an ephemeral port so connections get ECONNREFUSED
    const deadUpstream = await startTestUpstream('v1');
    const deadUrl = deadUpstream.url;
    await deadUpstream.close();

    proxy.routingTable.setProjectRoute({
      projectSlug: 'broken-app',
      v1Target: deadUrl,
      v2Target: v2.url,
      v1Weight: 100,
      v2Weight: 0,
      version: 1,
      updatedAt: TEST_TIMESTAMP,
    });
    proxy.routingTable.setProjectRoute({
      projectSlug: 'healthy-app',
      v1Target: v1.url,
      v2Target: null,
      v1Weight: 100,
      v2Weight: 0,
      version: 1,
      updatedAt: TEST_TIMESTAMP,
    });

    const unknownRes = await httpRequest(proxyUrl, '/p/does-not-exist/hello');
    expect(unknownRes.statusCode).toBe(404);
    expect(apiErrorResponseSchema.parse(JSON.parse(unknownRes.body)).error.code).toBe('NOT_FOUND');

    const refusedRes = await httpRequest(proxyUrl, '/p/broken-app/hello');
    expect(refusedRes.statusCode).toBe(502);
    expect(refusedRes.headers['x-canary-version']).toBe('v1');
    expect(apiErrorResponseSchema.parse(JSON.parse(refusedRes.body)).error.code).toBe(
      'DEPENDENCY_UNAVAILABLE',
    );

    const timeoutRes = await httpRequest(proxyUrl, '/p/healthy-app/slow?delayMs=400');
    expect(timeoutRes.statusCode).toBe(504);
    expect(apiErrorResponseSchema.parse(JSON.parse(timeoutRes.body)).error.code).toBe(
      'DEPENDENCY_UNAVAILABLE',
    );

    // Proxy must stay alive and keep serving healthy requests cleanly
    const healthyRes = await httpRequest(proxyUrl, '/p/healthy-app/ok');
    expect(healthyRes.statusCode).toBe(200);
    expect(healthyRes.headers['x-canary-version']).toBe('v1');

    expect(telemetry.some((e) => e.projectSlug === 'broken-app' && e.statusCode === 502)).toBe(
      true,
    );
    expect(telemetry.some((e) => e.projectSlug === 'healthy-app' && e.statusCode === 504)).toBe(
      true,
    );
    expect(telemetry.some((e) => e.projectSlug === 'healthy-app' && e.statusCode === 200)).toBe(
      true,
    );
  });
});
