import { httpUrlSchema } from '@canaryforge/shared';
import http from 'node:http';
import https from 'node:https';
import { z } from 'zod';
import { AppError } from '../errors/app-error.js';
import { assertSafeEgressUrlSync } from '../security/ssrf.js';

export const DEFAULT_LOAD_PATH = '/api/work';
export const DEFAULT_DURATION_SECONDS = 10;
export const DEFAULT_RPS = 20;
export const DEFAULT_CONCURRENCY = 5;
const DEFAULT_MAX_LATENCY_SAMPLES = 500;
const REQUEST_TIMEOUT_MS = 5_000;
const SCHEDULER_TICK_MS = 20;
const COMPLETED_SESSION_TTL_MS = 15 * 60_000;
const MAX_COMPLETED_SESSIONS = 50;

export const startLoadBurstSchema = z.object({
  targetBaseUrl: httpUrlSchema.optional(),
  path: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .refine((value) => value.startsWith('/') && !/\s/.test(value), {
      error: 'path must start with "/" and contain no whitespace',
    })
    .default(DEFAULT_LOAD_PATH),
  durationSeconds: z.number().int().min(1).max(60).default(DEFAULT_DURATION_SECONDS),
  rps: z.number().int().min(1).max(100).default(DEFAULT_RPS),
  concurrency: z.number().int().min(1).max(25).default(DEFAULT_CONCURRENCY),
  forceVersion: z.enum(['auto', 'v1', 'v2']).default('auto'),
});

export type StartLoadBurstInput = z.infer<typeof startLoadBurstSchema>;
export type StartLoadBurstRawInput = z.input<typeof startLoadBurstSchema>;

export interface LoadSessionSnapshot {
  readonly running: boolean;
  readonly projectId: string;
  readonly projectSlug: string;
  readonly targetUrl: string;
  readonly forceVersion: 'auto' | 'v1' | 'v2';
  readonly startedAt: string;
  readonly endsAt: string;
  readonly durationSeconds: number;
  readonly targetRps: number;
  readonly concurrency: number;
  readonly sentRequests: number;
  readonly completedRequests: number;
  readonly status2xx: number;
  readonly status4xx: number;
  readonly status5xx: number;
  readonly networkErrors: number;
  readonly avgLatencyMs: number;
  readonly p95LatencyMs: number;
}

export interface LoadGeneratorOptions {
  readonly defaultProxyBaseUrl: string;
  readonly requestTimeoutMs?: number;
  readonly maxLatencySamples?: number;
  readonly allowLoopback?: boolean;
}

export interface LoadGeneratorInstance {
  readonly startLoadBurst: (
    projectId: string,
    projectSlug: string,
    input: StartLoadBurstRawInput,
  ) => LoadSessionSnapshot;
  readonly getLoadStatus: (projectId: string) => LoadSessionSnapshot | null;
  readonly stopLoadBurst: (projectId: string) => LoadSessionSnapshot | null;
  readonly stopAllLoadGenerators: () => void;
}

interface ActiveSession {
  readonly projectId: string;
  readonly projectSlug: string;
  readonly targetUrl: string;
  readonly parsedUrl: URL;
  readonly forceVersion: 'auto' | 'v1' | 'v2';
  readonly startedAt: string;
  readonly endsAt: string;
  readonly startedPerfMs: number;
  readonly endsAtMs: number;
  readonly durationSeconds: number;
  readonly targetRps: number;
  readonly concurrency: number;
  readonly maxTotalRequests: number;
  readonly abortController: AbortController;
  readonly latencySamples: number[];
  running: boolean;
  sentRequests: number;
  completedRequests: number;
  inFlight: number;
  status2xx: number;
  status4xx: number;
  status5xx: number;
  networkErrors: number;
  latencySumMs: number;
  tickTimer: NodeJS.Timeout | undefined;
  endTimer: NodeJS.Timeout | undefined;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function computeP95(samples: readonly number[]): number {
  if (samples.length === 0) {
    return 0;
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
  return round2(sorted[idx] ?? 0);
}

function buildTargetUrl(baseUrl: string, path: string): string {
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  return `${normalizedBase}${path}`;
}

function toSnapshot(session: ActiveSession): LoadSessionSnapshot {
  return {
    running: session.running,
    projectId: session.projectId,
    projectSlug: session.projectSlug,
    targetUrl: session.targetUrl,
    forceVersion: session.forceVersion,
    startedAt: session.startedAt,
    endsAt: session.endsAt,
    durationSeconds: session.durationSeconds,
    targetRps: session.targetRps,
    concurrency: session.concurrency,
    sentRequests: session.sentRequests,
    completedRequests: session.completedRequests,
    status2xx: session.status2xx,
    status4xx: session.status4xx,
    status5xx: session.status5xx,
    networkErrors: session.networkErrors,
    avgLatencyMs:
      session.completedRequests > 0 ? round2(session.latencySumMs / session.completedRequests) : 0,
    p95LatencyMs: computeP95(session.latencySamples),
  };
}

export function createLoadGenerator(options: LoadGeneratorOptions): LoadGeneratorInstance {
  const defaultProxyBaseUrl = options.defaultProxyBaseUrl;
  const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const maxLatencySamples = options.maxLatencySamples ?? DEFAULT_MAX_LATENCY_SAMPLES;
  const allowLoopback = options.allowLoopback ?? process.env['NODE_ENV'] !== 'production';

  const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 16 });
  const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 16 });
  const sessions = new Map<string, ActiveSession>();

  const pruneCompletedSessions = (): void => {
    const cutoffMs = Date.now() - COMPLETED_SESSION_TTL_MS;
    const completed: { readonly id: string; readonly endsAtMs: number }[] = [];
    for (const [id, session] of sessions.entries()) {
      if (session.running) {
        continue;
      }
      if (session.endsAtMs < cutoffMs) {
        sessions.delete(id);
      } else {
        completed.push({ id, endsAtMs: session.endsAtMs });
      }
    }
    if (completed.length > MAX_COMPLETED_SESSIONS) {
      completed.sort((a, b) => a.endsAtMs - b.endsAtMs);
      const excess = completed.length - MAX_COMPLETED_SESSIONS;
      for (let i = 0; i < excess; i += 1) {
        const entry = completed[i];
        if (entry !== undefined) {
          sessions.delete(entry.id);
        }
      }
    }
  };

  const finalizeSession = (session: ActiveSession, abortInFlight: boolean): void => {
    if (!session.running) {
      return;
    }
    session.running = false;
    if (session.tickTimer !== undefined) {
      clearInterval(session.tickTimer);
      session.tickTimer = undefined;
    }
    if (session.endTimer !== undefined) {
      clearTimeout(session.endTimer);
      session.endTimer = undefined;
    }
    if (abortInFlight && !session.abortController.signal.aborted) {
      session.abortController.abort();
    }
  };

  const recordLatency = (session: ActiveSession, latencyMs: number): void => {
    session.latencySumMs += latencyMs;
    if (session.latencySamples.length < maxLatencySamples) {
      session.latencySamples.push(latencyMs);
      return;
    }
    const replaceIndex = Math.floor(Math.random() * session.completedRequests);
    if (replaceIndex < maxLatencySamples) {
      session.latencySamples[replaceIndex] = latencyMs;
    }
  };

  const dispatchOne = (session: ActiveSession): void => {
    session.sentRequests += 1;
    session.inFlight += 1;

    const reqStartNs = process.hrtime.bigint();
    const isHttps = session.parsedUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const agent = isHttps ? httpsAgent : httpAgent;
    const port =
      session.parsedUrl.port !== ''
        ? Number.parseInt(session.parsedUrl.port, 10)
        : isHttps
          ? 443
          : 80;
    const headers: Record<string, string> = {
      'x-canary-project': session.projectSlug,
    };
    if (session.forceVersion !== 'auto') {
      headers['x-canary-force'] = session.forceVersion;
    }

    let settled = false;
    const finish = (outcome: { readonly statusCode?: number; readonly networkError?: boolean }) => {
      if (settled) {
        return;
      }
      settled = true;
      session.inFlight = Math.max(0, session.inFlight - 1);
      session.completedRequests += 1;

      const latencyMs = Number(process.hrtime.bigint() - reqStartNs) / 1_000_000;
      recordLatency(session, latencyMs);

      if (outcome.networkError === true || outcome.statusCode === undefined) {
        session.networkErrors += 1;
      } else if (outcome.statusCode >= 200 && outcome.statusCode < 300) {
        session.status2xx += 1;
      } else if (outcome.statusCode >= 400 && outcome.statusCode < 500) {
        session.status4xx += 1;
      } else if (outcome.statusCode >= 500 && outcome.statusCode < 600) {
        session.status5xx += 1;
      }

      if (
        session.running &&
        session.sentRequests >= session.maxTotalRequests &&
        session.inFlight === 0
      ) {
        finalizeSession(session, false);
      }
    };

    const req = transport.request(
      {
        protocol: session.parsedUrl.protocol,
        hostname: session.parsedUrl.hostname,
        port,
        method: 'GET',
        path: `${session.parsedUrl.pathname}${session.parsedUrl.search}`,
        headers,
        agent,
        signal: session.abortController.signal,
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          finish({ statusCode: res.statusCode ?? 0 });
        });
        res.on('error', () => {
          finish({ networkError: true });
        });
      },
    );

    req.setTimeout(requestTimeoutMs, () => {
      req.destroy(new Error(`Load request timed out after ${String(requestTimeoutMs)}ms`));
    });
    req.on('error', () => {
      finish({ networkError: true });
    });
    req.end();
  };

  const pump = (session: ActiveSession): void => {
    if (!session.running) {
      return;
    }
    const nowMs = Date.now();
    if (nowMs >= session.endsAtMs) {
      finalizeSession(session, true);
      return;
    }
    const elapsedMs = Math.max(0, performance.now() - session.startedPerfMs);
    const dueCount = Math.min(
      session.maxTotalRequests,
      Math.floor((elapsedMs / 1000) * session.targetRps) + 1,
    );

    const isSessionRunning = (): boolean => session.running;
    while (
      isSessionRunning() &&
      session.sentRequests < dueCount &&
      session.sentRequests < session.maxTotalRequests &&
      session.inFlight < session.concurrency
    ) {
      dispatchOne(session);
    }
  };

  const startLoadBurst = (
    projectId: string,
    projectSlug: string,
    rawInput: StartLoadBurstRawInput,
  ): LoadSessionSnapshot => {
    const existing = sessions.get(projectId);
    if (existing?.running === true) {
      throw AppError.conflict('A load burst is already running for this project');
    }

    const parsed = startLoadBurstSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw AppError.validation(
        'Invalid load burst configuration',
        parsed.error.issues.map((issue) => ({
          field: issue.path.map(String).join('.') || 'body',
          code: issue.code,
          message: issue.message,
        })),
      );
    }

    pruneCompletedSessions();
    const baseUrl = parsed.data.targetBaseUrl ?? defaultProxyBaseUrl;
    const targetUrl = buildTargetUrl(baseUrl, parsed.data.path);
    const parsedUrl = assertSafeEgressUrlSync(targetUrl, { allowLoopback });
    const startedMs = Date.now();
    const endsAtMs = startedMs + parsed.data.durationSeconds * 1000;

    const session: ActiveSession = {
      projectId,
      projectSlug,
      targetUrl,
      parsedUrl,
      forceVersion: parsed.data.forceVersion,
      startedAt: new Date(startedMs).toISOString(),
      endsAt: new Date(endsAtMs).toISOString(),
      startedPerfMs: performance.now(),
      endsAtMs,
      durationSeconds: parsed.data.durationSeconds,
      targetRps: parsed.data.rps,
      concurrency: parsed.data.concurrency,
      maxTotalRequests: parsed.data.durationSeconds * parsed.data.rps,
      abortController: new AbortController(),
      latencySamples: [],
      running: true,
      sentRequests: 0,
      completedRequests: 0,
      inFlight: 0,
      status2xx: 0,
      status4xx: 0,
      status5xx: 0,
      networkErrors: 0,
      latencySumMs: 0,
      tickTimer: undefined,
      endTimer: undefined,
    };

    sessions.set(projectId, session);
    pump(session);

    if (session.running) {
      session.tickTimer = setInterval(() => {
        pump(session);
      }, SCHEDULER_TICK_MS);
      session.tickTimer.unref();

      session.endTimer = setTimeout(() => {
        finalizeSession(session, true);
      }, parsed.data.durationSeconds * 1000);
      session.endTimer.unref();
    }

    return toSnapshot(session);
  };

  const getLoadStatus = (projectId: string): LoadSessionSnapshot | null => {
    pruneCompletedSessions();
    const session = sessions.get(projectId);
    return session !== undefined ? toSnapshot(session) : null;
  };

  const stopLoadBurst = (projectId: string): LoadSessionSnapshot | null => {
    const session = sessions.get(projectId);
    if (session === undefined) {
      return null;
    }
    finalizeSession(session, true);
    return toSnapshot(session);
  };

  const stopAllLoadGenerators = (): void => {
    for (const session of sessions.values()) {
      finalizeSession(session, true);
    }
    httpAgent.destroy();
    httpsAgent.destroy();
  };

  return {
    startLoadBurst,
    getLoadStatus,
    stopLoadBurst,
    stopAllLoadGenerators,
  };
}
