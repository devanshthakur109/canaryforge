import type { ApiErrorCode, ApiErrorResponse } from '@canaryforge/shared';
import { randomUUID } from 'node:crypto';
import http, {
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import pino, { type Logger } from 'pino';
import {
  CANARY_PROJECT_HEADER,
  CANARY_VERSION_HEADER,
  formatStickyCookie,
  resolveProjectFromRequest,
  selectTargetVersion,
  type TargetVersion,
} from './router.js';
import { createRoutingTable, type RoutingTable } from './routing-table.js';
import type { RouteSyncStatusProvider } from './redis-sync.js';
import {
  createSlidingWindowMetrics,
  PROXY_TELEMETRY_PATH,
  type SlidingWindowMetrics,
} from './telemetry/sliding-window.js';

export const PROXY_HEALTH_PATH = '/__canaryforge/health';

const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000;
const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 10_000;
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_SOCKETS = 512;
const DEFAULT_MAX_FREE_SOCKETS = 128;
const DEFAULT_LISTEN_BACKLOG = 2048;

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export interface ProxyRequestTelemetryEvent {
  readonly projectSlug: string;
  readonly version: TargetVersion;
  readonly statusCode: number;
  readonly latencyMs: number;
  readonly method: string;
  readonly path: string;
  readonly timestamp: string;
}

export type OnRequestCompleteHook = (event: ProxyRequestTelemetryEvent) => void | Promise<void>;

export interface ProxyServerOptions {
  readonly routingTable?: RoutingTable;
  readonly logger?: Logger;
  readonly upstreamTimeoutMs?: number;
  readonly shutdownDrainTimeoutMs?: number;
  readonly keepAliveTimeoutMs?: number;
  readonly maxSockets?: number;
  readonly rng?: () => number;
  readonly onRequestComplete?: OnRequestCompleteHook;
  readonly routeSync?: RouteSyncStatusProvider;
  readonly telemetry?: SlidingWindowMetrics;
}

export interface ProxyListenAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface ProxyServerInstance {
  readonly server: http.Server;
  readonly routingTable: RoutingTable;
  readonly telemetry: SlidingWindowMetrics;
  readonly getActiveRequestCount: () => number;
  readonly isShuttingDown: () => boolean;
  readonly listen: (port?: number, host?: string) => Promise<ProxyListenAddress>;
  readonly close: () => Promise<void>;
}

function getRequestId(headers: IncomingHttpHeaders): string {
  const raw = headers['x-request-id'];
  if (typeof raw === 'string' && raw.trim() !== '' && raw.trim().length <= 128) {
    return raw.trim();
  }
  return randomUUID();
}

function getPathname(rawUrl: string): string {
  const queryIndex = rawUrl.indexOf('?');
  return queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
}

function isTlsRequest(req: IncomingMessage): boolean {
  return 'encrypted' in req.socket && Boolean(req.socket.encrypted);
}

function isForwardedProtoHttps(headers: IncomingHttpHeaders): boolean {
  const raw = headers['x-forwarded-proto'];
  const headerValue = Array.isArray(raw) ? raw[0] : raw;
  if (typeof headerValue !== 'string') {
    return false;
  }
  const firstToken = headerValue.split(',')[0]?.trim().toLowerCase();
  return firstToken === 'https';
}

function collectHopByHopHeaders(headers: IncomingHttpHeaders): Set<string> {
  const skip = new Set(HOP_BY_HOP_HEADERS);
  const connectionHeader = headers.connection;
  if (typeof connectionHeader === 'string') {
    for (const token of connectionHeader.split(',')) {
      const normalized = token.trim().toLowerCase();
      if (normalized !== '') {
        skip.add(normalized);
      }
    }
  }
  return skip;
}

function buildForwardedHeaders(
  req: IncomingMessage,
  targetUrl: URL,
  requestId: string,
  isSecure: boolean,
): OutgoingHttpHeaders {
  const skip = collectHopByHopHeaders(req.headers);
  const outgoing: OutgoingHttpHeaders = {};

  for (const [key, value] of Object.entries(req.headers)) {
    const lower = key.toLowerCase();
    if (value === undefined || skip.has(lower) || lower === 'host') {
      continue;
    }
    outgoing[lower] = value;
  }

  outgoing.host = targetUrl.host;
  outgoing['x-request-id'] = requestId;

  const remoteAddress = req.socket.remoteAddress;
  const existingXff = req.headers['x-forwarded-for'];
  const xffParts: string[] = [];
  if (typeof existingXff === 'string' && existingXff.trim() !== '') {
    xffParts.push(existingXff.trim());
  } else if (Array.isArray(existingXff)) {
    for (const entry of existingXff) {
      if (entry.trim() !== '') {
        xffParts.push(entry.trim());
      }
    }
  }
  if (remoteAddress !== undefined && remoteAddress !== '') {
    xffParts.push(remoteAddress);
  }
  if (xffParts.length > 0) {
    outgoing['x-forwarded-for'] = xffParts.join(', ');
  }

  const existingHost = req.headers['x-forwarded-host'];
  if (typeof existingHost === 'string' && existingHost.trim() !== '') {
    outgoing['x-forwarded-host'] = existingHost.trim();
  } else if (typeof req.headers.host === 'string' && req.headers.host.trim() !== '') {
    outgoing['x-forwarded-host'] = req.headers.host.trim();
  }

  const existingProto = req.headers['x-forwarded-proto'];
  if (typeof existingProto === 'string' && existingProto.trim() !== '') {
    outgoing['x-forwarded-proto'] = existingProto.trim();
  } else {
    outgoing['x-forwarded-proto'] = isSecure ? 'https' : 'http';
  }

  return outgoing;
}

function copyUpstreamResponseHeaders(
  upstreamHeaders: IncomingHttpHeaders,
  res: ServerResponse,
): void {
  const skip = collectHopByHopHeaders(upstreamHeaders);
  for (const [key, value] of Object.entries(upstreamHeaders)) {
    const lower = key.toLowerCase();
    if (value === undefined || skip.has(lower)) {
      continue;
    }
    res.setHeader(lower, value);
  }
}

function buildUpstreamPath(targetUrl: URL, forwardPath: string): string {
  const basePath = targetUrl.pathname.endsWith('/')
    ? targetUrl.pathname.slice(0, -1)
    : targetUrl.pathname;
  const safeForwardPath = forwardPath.startsWith('/') ? forwardPath : `/${forwardPath}`;
  if (basePath === '') {
    return safeForwardPath;
  }
  return `${basePath}${safeForwardPath}`;
}

function writeJsonResponse(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  shuttingDown: boolean,
  requestId?: string,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    return;
  }
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('content-length', String(Buffer.byteLength(payload)));
  if (requestId !== undefined) {
    res.setHeader('x-request-id', requestId);
  }
  if (extraHeaders !== undefined) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      res.setHeader(key, value);
    }
  }
  if (shuttingDown) {
    res.setHeader('connection', 'close');
  }
  res.end(payload);
}

function writeErrorResponse(
  res: ServerResponse,
  statusCode: number,
  code: ApiErrorCode,
  message: string,
  requestId: string,
  shuttingDown: boolean,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  const payload: ApiErrorResponse = {
    error: {
      code,
      message,
      requestId,
      timestamp: new Date().toISOString(),
    },
  };
  writeJsonResponse(res, statusCode, payload, shuttingDown, requestId, extraHeaders);
}

function createDefaultLogger(): Logger {
  return pino({
    level: process.env['NODE_ENV'] === 'test' ? 'silent' : (process.env['LOG_LEVEL'] ?? 'info'),
    base: { service: 'canaryforge-proxy' },
  });
}

function formatHostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

export function createProxyServer(options: ProxyServerOptions = {}): ProxyServerInstance {
  const routingTable = options.routingTable ?? createRoutingTable();
  const logger = options.logger ?? createDefaultLogger();
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const shutdownDrainTimeoutMs =
    options.shutdownDrainTimeoutMs ?? DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;
  const keepAliveTimeoutMs = options.keepAliveTimeoutMs ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS;
  const maxSockets = options.maxSockets ?? DEFAULT_MAX_SOCKETS;
  const rng = options.rng ?? Math.random;
  const onRequestComplete = options.onRequestComplete;
  const routeSync = options.routeSync;
  const telemetry = options.telemetry ?? createSlidingWindowMetrics();
  const startedAtMs = Date.now();

  const httpAgent = new http.Agent({
    keepAlive: true,
    maxSockets,
    maxFreeSockets: Math.min(DEFAULT_MAX_FREE_SOCKETS, maxSockets),
  });
  const httpsAgent = new https.Agent({
    keepAlive: true,
    maxSockets,
    maxFreeSockets: Math.min(DEFAULT_MAX_FREE_SOCKETS, maxSockets),
  });

  let shuttingDown = false;
  let activeRequests = 0;
  let closePromise: Promise<void> | undefined;
  let drainWaiters: (() => void)[] = [];

  const notifyDrainWaitersIfIdle = (): void => {
    if (activeRequests === 0 && drainWaiters.length > 0) {
      const waiters = drainWaiters;
      drainWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
  };

  const emitTelemetry = (event: ProxyRequestTelemetryEvent): void => {
    if (onRequestComplete === undefined) {
      return;
    }
    try {
      const maybePromise = onRequestComplete(event);
      if (maybePromise !== undefined && typeof maybePromise.then === 'function') {
        void Promise.resolve(maybePromise).catch((error: unknown) => {
          logger.warn({ err: error, projectSlug: event.projectSlug }, 'Telemetry hook failed');
        });
      }
    } catch (error: unknown) {
      logger.warn({ err: error, projectSlug: event.projectSlug }, 'Telemetry hook threw');
    }
  };

  const server = http.createServer((req, res) => {
    activeRequests += 1;
    let requestReleased = false;
    const releaseRequest = (): void => {
      if (requestReleased) {
        return;
      }
      requestReleased = true;
      activeRequests = Math.max(0, activeRequests - 1);
      if (shuttingDown) {
        if (activeRequests === 0) {
          server.closeIdleConnections();
        }
        notifyDrainWaitersIfIdle();
      }
    };

    res.on('close', releaseRequest);
    req.on('error', (error: unknown) => {
      logger.debug({ err: error }, 'Client request stream error');
    });

    const rawUrl = req.url ?? '/';
    const pathname = getPathname(rawUrl);
    const method = req.method ?? 'GET';
    const requestId = getRequestId(req.headers);

    if (pathname === PROXY_HEALTH_PATH && (method === 'GET' || method === 'HEAD')) {
      const body = {
        status: shuttingDown ? 'draining' : 'ok',
        service: 'canaryforge-proxy',
        routesCount: routingTable.size,
        activeRequests,
        shuttingDown,
        uptimeSeconds: Math.round((Date.now() - startedAtMs) / 1000),
        timestamp: new Date().toISOString(),
        ...(routeSync !== undefined ? { routeSync: routeSync.getStatus() } : {}),
      };
      writeJsonResponse(res, shuttingDown ? 503 : 200, body, shuttingDown, requestId);
      return;
    }

    if (pathname === PROXY_TELEMETRY_PATH && (method === 'GET' || method === 'HEAD')) {
      const parsedReqUrl = new URL(rawUrl, 'http://localhost');
      const projectFilter = parsedReqUrl.searchParams.get('project');
      const nowMs = Date.now();
      const body =
        projectFilter !== null && projectFilter.trim() !== ''
          ? telemetry.getSnapshot(projectFilter.trim(), nowMs)
          : {
              service: 'canaryforge-proxy',
              windowSeconds: telemetry.windowSeconds,
              timestamp: new Date(nowMs).toISOString(),
              projects: telemetry.getAllSnapshots(nowMs),
            };
      writeJsonResponse(res, 200, body, shuttingDown, requestId);
      return;
    }

    const resolved = resolveProjectFromRequest(rawUrl, req.headers);
    if (resolved === null) {
      writeErrorResponse(
        res,
        404,
        'NOT_FOUND',
        'No matching CanaryForge project route for request path or header.',
        requestId,
        shuttingDown,
      );
      return;
    }

    const route = routingTable.getProjectRoute(resolved.projectSlug);
    if (route === undefined) {
      writeErrorResponse(
        res,
        404,
        'NOT_FOUND',
        `Project "${resolved.projectSlug}" is not registered in the routing table.`,
        requestId,
        shuttingDown,
      );
      return;
    }

    const decision = selectTargetVersion(route, { headers: req.headers }, rng);
    if (!decision.ok) {
      writeErrorResponse(
        res,
        decision.statusCode,
        decision.code,
        decision.message,
        requestId,
        shuttingDown,
        { [CANARY_PROJECT_HEADER]: route.projectSlug },
      );
      return;
    }

    let targetUrl: URL;
    try {
      targetUrl = new URL(decision.targetUrl);
    } catch (error: unknown) {
      logger.error(
        { err: error, projectSlug: route.projectSlug, targetUrl: decision.targetUrl },
        'Invalid target URL in routing snapshot',
      );
      writeErrorResponse(
        res,
        502,
        'DEPENDENCY_UNAVAILABLE',
        `Configured upstream URL for "${route.projectSlug}" (${decision.version}) is invalid.`,
        requestId,
        shuttingDown,
        {
          [CANARY_PROJECT_HEADER]: route.projectSlug,
          [CANARY_VERSION_HEADER]: decision.version,
        },
      );
      return;
    }

    const isSecureClient = isTlsRequest(req) || isForwardedProtoHttps(req.headers);
    const isHttpsUpstream = targetUrl.protocol === 'https:';
    const upstreamTransport = isHttpsUpstream ? https : http;
    const upstreamAgent = isHttpsUpstream ? httpsAgent : httpAgent;
    const upstreamPort =
      targetUrl.port !== '' ? Number.parseInt(targetUrl.port, 10) : isHttpsUpstream ? 443 : 80;
    const upstreamPath = buildUpstreamPath(targetUrl, resolved.forwardPath);
    const forwardedHeaders = buildForwardedHeaders(req, targetUrl, requestId, isSecureClient);

    const startNs = process.hrtime.bigint();
    let telemetryRecorded = false;
    let upstreamTimedOut = false;

    const recordOnce = (statusCode: number): void => {
      if (telemetryRecorded) {
        return;
      }
      telemetryRecorded = true;
      const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      const roundedLatencyMs = Math.round(elapsedMs * 100) / 100;
      const eventTimestamp = new Date().toISOString();
      telemetry.recordRequest({
        projectSlug: route.projectSlug,
        version: decision.version,
        statusCode,
        latencyMs: roundedLatencyMs,
        timestamp: eventTimestamp,
      });
      emitTelemetry({
        projectSlug: route.projectSlug,
        version: decision.version,
        statusCode,
        latencyMs: roundedLatencyMs,
        method,
        path: resolved.forwardPath,
        timestamp: eventTimestamp,
      });
    };

    const canaryResponseHeaders: Record<string, string> = {
      [CANARY_PROJECT_HEADER]: route.projectSlug,
      [CANARY_VERSION_HEADER]: decision.version,
    };

    const upstreamReq = upstreamTransport.request(
      {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: upstreamPort,
        method,
        path: upstreamPath,
        headers: forwardedHeaders,
        agent: upstreamAgent,
      },
      (upstreamRes) => {
        const statusCode = upstreamRes.statusCode ?? 502;
        res.statusCode = statusCode;
        if (upstreamRes.statusMessage !== undefined) {
          res.statusMessage = upstreamRes.statusMessage;
        }

        copyUpstreamResponseHeaders(upstreamRes.headers, res);
        res.setHeader(CANARY_PROJECT_HEADER, route.projectSlug);
        res.setHeader(CANARY_VERSION_HEADER, decision.version);
        res.setHeader('x-request-id', requestId);

        if (decision.setStickyCookie) {
          const existingSetCookie = upstreamRes.headers['set-cookie'];
          const cookieList = Array.isArray(existingSetCookie)
            ? [...existingSetCookie]
            : typeof existingSetCookie === 'string'
              ? [existingSetCookie]
              : [];
          cookieList.push(
            formatStickyCookie(
              decision.cookieName,
              decision.version,
              decision.cookieTtlSeconds,
              isSecureClient,
            ),
          );
          res.setHeader('set-cookie', cookieList);
        }

        if (shuttingDown) {
          res.setHeader('connection', 'close');
        }

        upstreamRes.on('error', (error: unknown) => {
          logger.warn(
            { err: error, projectSlug: route.projectSlug, version: decision.version },
            'Upstream response stream error',
          );
          recordOnce(statusCode);
          if (!res.headersSent) {
            writeErrorResponse(
              res,
              502,
              'DEPENDENCY_UNAVAILABLE',
              `Upstream error for project "${route.projectSlug}" (${decision.version}).`,
              requestId,
              shuttingDown,
              canaryResponseHeaders,
            );
          } else if (!res.destroyed) {
            res.destroy();
          }
        });

        upstreamRes.on('end', () => {
          recordOnce(statusCode);
        });

        upstreamRes.pipe(res);
      },
    );

    upstreamReq.setTimeout(upstreamTimeoutMs, () => {
      upstreamTimedOut = true;
      upstreamReq.destroy(
        new Error(`Upstream request timed out after ${String(upstreamTimeoutMs)}ms`),
      );
    });

    upstreamReq.on('error', (error: NodeJS.ErrnoException) => {
      const statusCode = upstreamTimedOut || error.code === 'ETIMEDOUT' ? 504 : 502;
      const errorMessage = upstreamTimedOut
        ? `Upstream "${route.projectSlug}" (${decision.version}) timed out after ${String(upstreamTimeoutMs)}ms.`
        : `Upstream "${route.projectSlug}" (${decision.version}) is unreachable (${error.code ?? 'UPSTREAM_ERROR'}).`;

      logger.warn(
        {
          err: error,
          projectSlug: route.projectSlug,
          version: decision.version,
          target: decision.targetUrl,
          statusCode,
        },
        'Proxy upstream failure',
      );

      recordOnce(statusCode);

      if (!res.headersSent) {
        writeErrorResponse(
          res,
          statusCode,
          'DEPENDENCY_UNAVAILABLE',
          errorMessage,
          requestId,
          shuttingDown,
          canaryResponseHeaders,
        );
      } else if (!res.destroyed) {
        res.destroy();
      }
    });

    res.on('close', () => {
      if (!res.writableEnded && !upstreamReq.destroyed) {
        upstreamReq.destroy();
      }
    });

    req.on('aborted', () => {
      if (!upstreamReq.destroyed) {
        upstreamReq.destroy();
      }
    });

    req.pipe(upstreamReq);
  });

  server.keepAliveTimeout = keepAliveTimeoutMs;
  server.headersTimeout = keepAliveTimeoutMs + 1000;

  const listen = async (port = 0, host = '127.0.0.1'): Promise<ProxyListenAddress> => {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen({ port, host, backlog: DEFAULT_LISTEN_BACKLOG });
    });

    const addr = server.address() as AddressInfo | null;
    if (addr === null) {
      throw new Error('Proxy server failed to bind to a TCP address');
    }
    const urlHost = formatHostForUrl(addr.address === '0.0.0.0' ? '127.0.0.1' : addr.address);
    return {
      host: addr.address,
      port: addr.port,
      url: `http://${urlHost}:${String(addr.port)}`,
    };
  };

  const close = (): Promise<void> => {
    if (closePromise !== undefined) {
      return closePromise;
    }

    shuttingDown = true;
    closePromise = (async () => {
      if (!server.listening) {
        httpAgent.destroy();
        httpsAgent.destroy();
        return;
      }

      const serverClosed = new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      });

      server.closeIdleConnections();

      if (activeRequests > 0) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          new Promise<void>((resolve) => {
            drainWaiters.push(resolve);
          }),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              logger.warn(
                { activeRequests, shutdownDrainTimeoutMs },
                'Proxy graceful shutdown drain timeout reached; forcing socket close',
              );
              server.closeAllConnections();
              resolve();
            }, shutdownDrainTimeoutMs);
            timer.unref();
          }),
        ]);
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }

      server.closeIdleConnections();
      await serverClosed;
      httpAgent.destroy();
      httpsAgent.destroy();
    })();

    return closePromise;
  };

  return {
    server,
    routingTable,
    telemetry,
    getActiveRequestCount: () => activeRequests,
    isShuttingDown: () => shuttingDown,
    listen,
    close,
  };
}
