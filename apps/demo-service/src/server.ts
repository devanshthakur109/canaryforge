import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';

export const MAX_LATENCY_MS = 5_000;
export const MAX_MEMORY_MB = 128;
const MAX_BODY_BYTES = 16_384;
const BYTES_PER_MB = 1024 * 1024;
const SHUTDOWN_TIMEOUT_MS = 5_000;

export interface ChaosState {
  errorRate: number;
  latencyMs: number;
  memoryMb: number;
  failHealth: boolean;
}

export interface DemoServiceOptions {
  readonly version?: string;
  readonly project?: string;
  readonly port?: number;
  readonly host?: string;
}

export interface DemoServiceInstance {
  readonly server: Server;
  readonly instanceId: string;
  readonly version: string;
  readonly project: string;
  getChaosSnapshot(): ChaosState & { readonly allocatedMemoryMb: number };
  resetChaos(): void;
}

const ALLOWED_CHAOS_KEYS = new Set(['errorRate', 'latencyMs', 'memoryMb', 'failHealth']);

function createDefaultChaos(): ChaosState {
  return {
    errorRate: 0,
    latencyMs: 0,
    memoryMb: 0,
    failHealth: false,
  };
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  version: string,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body, 'utf8'),
    'x-canaryforge-version': version,
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    };

    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        fail(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', fail);

    req.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (raw.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw) as unknown);
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
  });
}

function validateChaosPatch(
  raw: unknown,
):
  | { readonly ok: true; readonly patch: Partial<ChaosState> }
  | { readonly ok: false; readonly error: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: 'Chaos payload must be a JSON object' };
  }

  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_CHAOS_KEYS.has(key)) {
      return { ok: false, error: `Unknown chaos field: ${key}` };
    }
  }

  const patch: Partial<ChaosState> = {};

  if ('errorRate' in record) {
    const value = record['errorRate'];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
      return { ok: false, error: 'errorRate must be a finite number between 0 and 1' };
    }
    patch.errorRate = value;
  }

  if ('latencyMs' in record) {
    const value = record['latencyMs'];
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < 0 ||
      value > MAX_LATENCY_MS
    ) {
      return {
        ok: false,
        error: `latencyMs must be an integer between 0 and ${String(MAX_LATENCY_MS)}`,
      };
    }
    patch.latencyMs = value;
  }

  if ('memoryMb' in record) {
    const value = record['memoryMb'];
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < 0 ||
      value > MAX_MEMORY_MB
    ) {
      return {
        ok: false,
        error: `memoryMb must be an integer between 0 and ${String(MAX_MEMORY_MB)}`,
      };
    }
    patch.memoryMb = value;
  }

  if ('failHealth' in record) {
    const value = record['failHealth'];
    if (typeof value !== 'boolean') {
      return { ok: false, error: 'failHealth must be a boolean' };
    }
    patch.failHealth = value;
  }

  return { ok: true, patch };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

export function createDemoServer(options: DemoServiceOptions = {}): DemoServiceInstance {
  const version = options.version ?? process.env['CANARYFORGE_VERSION'] ?? 'v1';
  const project = options.project ?? process.env['CANARYFORGE_PROJECT'] ?? 'demo-service';
  const instanceId = randomUUID().slice(0, 12);
  const startedAtMs = Date.now();

  let chaos: ChaosState = createDefaultChaos();
  let memoryChunks: Buffer[] = [];
  let requestCount = 0;

  const setMemoryAllocation = (targetMb: number): void => {
    if (targetMb === 0) {
      memoryChunks = [];
      return;
    }
    const nextChunks: Buffer[] = [];
    for (let i = 0; i < targetMb; i += 1) {
      // Fill with non-zero byte so physical pages are committed and visible in docker stats.
      nextChunks.push(Buffer.alloc(BYTES_PER_MB, 0x42));
    }
    memoryChunks = nextChunks;
  };

  const getChaosSnapshot = (): ChaosState & { readonly allocatedMemoryMb: number } => ({
    ...chaos,
    allocatedMemoryMb: memoryChunks.length,
  });

  const resetChaos = (): void => {
    chaos = createDefaultChaos();
    setMemoryAllocation(0);
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    const path = rawUrl.split('?')[0] ?? '/';

    // Chaos control endpoints ALWAYS remain responsive regardless of active fault flags.
    if (path === '/chaos' && method === 'GET') {
      sendJson(res, 200, { chaos: getChaosSnapshot(), version, project, instanceId }, version);
      return;
    }

    if (path === '/chaos' && method === 'POST') {
      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch (error: unknown) {
        const isTooLarge = error instanceof Error && error.message === 'PAYLOAD_TOO_LARGE';
        sendJson(
          res,
          isTooLarge ? 413 : 400,
          { error: isTooLarge ? 'Payload too large' : 'Malformed JSON body' },
          version,
        );
        return;
      }

      const validated = validateChaosPatch(body);
      if (!validated.ok) {
        sendJson(res, 400, { error: validated.error }, version);
        return;
      }

      if (validated.patch.memoryMb !== undefined && validated.patch.memoryMb !== chaos.memoryMb) {
        setMemoryAllocation(validated.patch.memoryMb);
      }
      chaos = { ...chaos, ...validated.patch };
      sendJson(res, 200, { chaos: getChaosSnapshot(), version, project, instanceId }, version);
      return;
    }

    if (path === '/chaos/reset' && method === 'POST') {
      resetChaos();
      sendJson(res, 200, { reset: true, chaos: getChaosSnapshot(), version, project }, version);
      return;
    }

    if (path === '/health' && method === 'GET') {
      const healthy = !chaos.failHealth;
      sendJson(
        res,
        healthy ? 200 : 503,
        {
          status: healthy ? 'ok' : 'unhealthy',
          version,
          project,
          instanceId,
          uptimeMs: Date.now() - startedAtMs,
          chaos: getChaosSnapshot(),
        },
        version,
      );
      return;
    }

    if ((path === '/' || path === '/api/work') && method === 'GET') {
      requestCount += 1;
      const reqSeq = requestCount;
      const activeLatencyMs = chaos.latencyMs;
      const activeErrorRate = chaos.errorRate;
      const workStart = performance.now();

      if (activeLatencyMs > 0) {
        await delay(activeLatencyMs);
      }

      const elapsedMs = Math.round((performance.now() - workStart) * 100) / 100;
      const shouldFail =
        activeErrorRate >= 1 || (activeErrorRate > 0 && Math.random() < activeErrorRate);

      if (shouldFail) {
        sendJson(
          res,
          500,
          {
            status: 'error',
            error: 'Injected chaos failure',
            version,
            project,
            instanceId,
            requestCount: reqSeq,
            latencyMs: elapsedMs,
            timestamp: new Date().toISOString(),
          },
          version,
        );
        return;
      }

      sendJson(
        res,
        200,
        {
          status: 'ok',
          version,
          project,
          instanceId,
          requestCount: reqSeq,
          latencyMs: elapsedMs,
          timestamp: new Date().toISOString(),
        },
        version,
      );
      return;
    }

    sendJson(res, 404, { status: 'not_found', path, version }, version);
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'Unexpected server error';
      if (!res.headersSent) {
        sendJson(res, 500, { status: 'error', error: message, version }, version);
      } else {
        res.destroy();
      }
    });
  });

  return {
    server,
    instanceId,
    version,
    project,
    getChaosSnapshot,
    resetChaos,
  };
}

function startCli(): void {
  const rawPort = process.env['PORT'] ?? '3000';
  const parsedPort = Number.parseInt(rawPort, 10);
  const port =
    Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65_535 ? parsedPort : 3000;
  const host = '0.0.0.0';

  const instance = createDemoServer({ port, host });
  let shuttingDown = false;

  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.stdout.write(`demo-service shutting down (${signal})\n`);
    const forceTimer = setTimeout(() => {
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceTimer.unref();

    instance.resetChaos();
    instance.server.close(() => {
      clearTimeout(forceTimer);
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });

  instance.server.listen(port, host, () => {
    process.stdout.write(
      `demo-service listening on http://${host}:${String(port)} version=${instance.version} project=${instance.project} instance=${instance.instanceId}\n`,
    );
  });
}

const entryArg = process.argv[1];
if (entryArg !== undefined && import.meta.url === pathToFileURL(entryArg).href) {
  startCli();
}
