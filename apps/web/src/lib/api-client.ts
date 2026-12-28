import type {
  ApiErrorDetail,
  AuthSessionResponse,
  AuthTokens,
  BuildLogEvent,
  CanaryYamlConfig,
  CreateProjectRequest,
  CreateReleaseRequest,
  Incident,
  LoginRequest,
  Project,
  Release,
  SecretMetadata,
  TrackMetrics,
  UserPublic,
} from '@canaryforge/shared';

const TOKEN_STORAGE_KEY = 'canaryforge.auth.tokens';
const CROSS_TAB_REFRESH_LOCK_NAME = 'canaryforge:auth:refresh';

export interface StoredTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
}

export interface CanaryRolloutStatus {
  readonly projectId: string;
  readonly projectSlug: string;
  readonly state: 'IDLE' | 'CANARY_ACTIVE' | 'PAUSED' | 'PROMOTED' | 'ROLLED_BACK';
  readonly dbState: string;
  readonly mode: string;
  readonly stableWeight: number;
  readonly canaryWeight: number;
  readonly currentStepIndex: number;
  readonly totalSteps: number;
  readonly steps: readonly { readonly weight: number; readonly holdSeconds: number }[];
  readonly stepDurationSeconds: number;
  readonly configVersion: number;
  readonly stepStartedAt: string;
  readonly latestSlo: {
    readonly healthy: boolean;
    readonly breached: boolean;
    readonly reasonCode?: string;
    readonly summary: string;
    readonly evaluatedAt: string;
  } | null;
  readonly updatedAt: string;
}

export interface LoadSessionStatus {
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

export interface ChaosStatePayload {
  readonly version: 'v1' | 'v2';
  readonly errorRate: number;
  readonly latencyMs: number;
  readonly memoryMb: number;
  readonly failHealth: boolean;
}

export interface RollbackResponse {
  readonly incident: Incident;
  readonly trafficCutoverMs: number;
  readonly rollbackDurationMs: number;
  readonly quarantinedReleaseId: string | null;
  readonly webhookDelivered: boolean;
  readonly webhookAttempts: number;
  readonly proxySynced?: boolean;
  readonly proxySyncError?: string;
}

export interface ContainerStatusDto {
  readonly releaseId: string;
  readonly releaseStatus: string;
  readonly containerId: string | null;
  readonly containerName: string | null;
  readonly hostPort: number | null;
  readonly internalUrl: string | null;
  readonly running: boolean;
  readonly stateStatus: string;
  readonly exitCode: number | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
}

export interface ParsedSseFrame {
  readonly event: string;
  readonly data: unknown;
}

export interface BuildLogStreamEvent {
  readonly event: 'log' | 'complete' | 'heartbeat';
  readonly log?: BuildLogEvent;
  readonly status?: 'SUCCEEDED' | 'FAILED';
  readonly timestamp?: string;
}

/**
 * Pure line-buffered SSE frame parser handling chunk boundaries, CRLF endings,
 * heartbeat comments, and JSON event payloads.
 */
export function parseSseFrames(buffer: string): {
  readonly frames: ParsedSseFrame[];
  readonly rest: string;
} {
  const normalized = buffer.replaceAll('\r\n', '\n');
  const blocks = normalized.split('\n\n');
  const rest = blocks.pop() ?? '';
  const frames: ParsedSseFrame[] = [];

  for (const block of blocks) {
    if (block.trim() === '') {
      continue;
    }
    let eventName = 'message';
    const dataLines: string[] = [];

    for (const rawLine of block.split('\n')) {
      if (rawLine.startsWith(':')) {
        continue;
      }
      if (rawLine.startsWith('event:')) {
        eventName = rawLine.slice('event:'.length).trim() || 'message';
      } else if (rawLine.startsWith('data:')) {
        dataLines.push(rawLine.slice('data:'.length).trimStart());
      }
    }

    if (dataLines.length === 0) {
      continue;
    }
    const rawData = dataLines.join('\n');
    try {
      frames.push({ event: eventName, data: JSON.parse(rawData) as unknown });
    } catch {
      frames.push({ event: eventName, data: rawData });
    }
  }

  return { frames, rest };
}

export interface AggregatedProjectTelemetryDto {
  readonly projectSlug: string;
  readonly timestamp: string;
  readonly windowSeconds: number;
  readonly v1: TrackMetrics;
  readonly v2: TrackMetrics | null;
}

export interface ChaosControlResponse {
  readonly projectId: string;
  readonly releaseId: string;
  readonly version: 'v1' | 'v2';
  readonly releaseVersion: string;
  readonly hostPort: number;
  readonly chaos: unknown;
}

export interface TelemetryWsUrlOptions {
  readonly ticket?: string;
  readonly token?: string;
  readonly projectSlug?: string;
  readonly explicitWsBaseUrl?: string;
}

export function buildTelemetryWsUrl(
  accessToken: string,
  projectSlug?: string,
  explicitWsBaseUrl?: string,
): string;
export function buildTelemetryWsUrl(options: TelemetryWsUrlOptions): string;
export function buildTelemetryWsUrl(
  accessTokenOrOptions: string | TelemetryWsUrlOptions,
  projectSlug?: string,
  explicitWsBaseUrl?: string,
): string {
  const opts: TelemetryWsUrlOptions =
    typeof accessTokenOrOptions === 'string'
      ? {
          token: accessTokenOrOptions,
          ...(projectSlug !== undefined ? { projectSlug } : {}),
          ...(explicitWsBaseUrl !== undefined ? { explicitWsBaseUrl } : {}),
        }
      : accessTokenOrOptions;

  const configured = opts.explicitWsBaseUrl ?? readMetaEnv('VITE_WS_BASE_URL');
  let origin: string;
  if (configured !== undefined && configured.trim().length > 0) {
    origin = configured.trim().replace(/\/$/, '');
  } else if (typeof window !== 'undefined') {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    origin = `${proto}//${window.location.host}`;
  } else {
    origin = 'ws://127.0.0.1:4000';
  }
  const url = new URL(`${origin}/ws/telemetry`);
  if (opts.ticket !== undefined && opts.ticket.trim().length > 0) {
    url.searchParams.set('ticket', opts.ticket.trim());
  } else if (opts.token !== undefined && opts.token.trim().length > 0) {
    url.searchParams.set('token', opts.token.trim());
  }
  if (opts.projectSlug !== undefined && opts.projectSlug.trim().length > 0) {
    url.searchParams.set('project', opts.projectSlug.trim());
  }
  return url.toString();
}

export interface ValidateCanaryYamlResult {
  readonly valid: boolean;
  readonly config: CanaryYamlConfig;
}

export interface MockWebhookDeliveryItem {
  readonly id: string;
  readonly receivedAt: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly signature: string | null;
  readonly payload: unknown;
}

export class ApiClientError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: readonly ApiErrorDetail[];

  public constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: readonly ApiErrorDetail[],
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.statusCode = statusCode;
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export interface CreateApiClientOptions {
  readonly baseUrl?: string;
  readonly wsBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
}

function getDefaultStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function readMetaEnv(key: 'VITE_API_BASE_URL' | 'VITE_WS_BASE_URL'): string | undefined {
  const envRecord = import.meta.env as Record<string, string | undefined>;
  const raw = envRecord[key]?.trim();
  return raw !== undefined && raw.length > 0 ? raw.replace(/\/$/, '') : undefined;
}

function unwrapEnvelope(payload: unknown): unknown {
  if (typeof payload === 'object' && payload !== null && 'data' in payload) {
    return payload.data;
  }
  return payload;
}

function parseErrorPayload(status: number, body: unknown): ApiClientError {
  if (typeof body === 'object' && body !== null && 'error' in body) {
    const err = (body as { error?: unknown }).error;
    if (typeof err === 'object' && err !== null) {
      const record = err as Record<string, unknown>;
      const code = typeof record['code'] === 'string' ? record['code'] : 'INTERNAL_ERROR';
      const message =
        typeof record['message'] === 'string'
          ? record['message']
          : `Request failed (${String(status)})`;
      const details = Array.isArray(record['details'])
        ? (record['details'] as ApiErrorDetail[])
        : undefined;
      return new ApiClientError(status, code, message, details);
    }
  }
  return new ApiClientError(status, 'INTERNAL_ERROR', `Request failed with HTTP ${String(status)}`);
}

const NO_REFRESH_PATHS = new Set([
  '/api/v1/auth/login',
  '/api/v1/auth/register',
  '/api/v1/auth/refresh',
]);

export function createApiClient(options: CreateApiClientOptions = {}) {
  const baseUrl = (options.baseUrl ?? readMetaEnv('VITE_API_BASE_URL') ?? '').replace(/\/$/, '');
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const storage = options.storage === undefined ? getDefaultStorage() : options.storage;

  let tokens: StoredTokens | null = null;
  let refreshInFlight: Promise<AuthTokens | null> | null = null;
  let onAuthFailure: (() => void) | null = null;

  const readStoredTokens = (): StoredTokens | null => {
    if (storage === null) {
      return null;
    }
    try {
      const raw = storage.getItem(TOKEN_STORAGE_KEY);
      if (raw === null) {
        return null;
      }
      const parsed = JSON.parse(raw) as Partial<StoredTokens>;
      if (typeof parsed.accessToken === 'string' && typeof parsed.refreshToken === 'string') {
        return { accessToken: parsed.accessToken, refreshToken: parsed.refreshToken };
      }
    } catch {
      return null;
    }
    return null;
  };

  const loadTokens = (): StoredTokens | null => {
    if (tokens !== null) {
      return tokens;
    }
    const stored = readStoredTokens();
    if (stored !== null) {
      tokens = stored;
    }
    return stored;
  };

  const setTokens = (next: StoredTokens | null): void => {
    tokens = next;
    if (storage === null) {
      return;
    }
    try {
      if (next === null) {
        storage.removeItem(TOKEN_STORAGE_KEY);
      } else {
        storage.setItem(TOKEN_STORAGE_KEY, JSON.stringify(next));
      }
    } catch {
      // Ignore storage quota/security errors in restricted contexts.
    }
  };

  const clearAuthAndNotify = (): void => {
    setTokens(null);
    onAuthFailure?.();
  };

  const withCrossTabRefreshLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (typeof navigator !== 'undefined') {
      const locksCandidate: unknown = (navigator as { readonly locks?: unknown }).locks;
      if (
        typeof locksCandidate === 'object' &&
        locksCandidate !== null &&
        'request' in locksCandidate &&
        typeof (locksCandidate as { readonly request?: unknown }).request === 'function'
      ) {
        return (locksCandidate as LockManager).request(CROSS_TAB_REFRESH_LOCK_NAME, fn);
      }
    }
    return fn();
  };

  const refreshTokensSingleFlight = async (): Promise<AuthTokens | null> => {
    if (refreshInFlight !== null) {
      return refreshInFlight;
    }
    const current = loadTokens();
    if (current === null) {
      return null;
    }
    const failingRefreshToken = current.refreshToken;

    const work = withCrossTabRefreshLock(async (): Promise<AuthTokens | null> => {
      try {
        // Re-read persistent storage inside the cross-tab lock: if another tab already rotated
        // the refresh token, reuse it directly instead of tripping replay protection.
        const latestStored = readStoredTokens();
        if (latestStored !== null && latestStored.refreshToken !== failingRefreshToken) {
          tokens = latestStored;
          return {
            accessToken: latestStored.accessToken,
            refreshToken: latestStored.refreshToken,
            tokenType: 'Bearer',
            expiresIn: 900,
          };
        }

        const refreshTokenToUse = latestStored?.refreshToken ?? failingRefreshToken;
        const response = await fetchFn(`${baseUrl}/api/v1/auth/refresh`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ refreshToken: refreshTokenToUse }),
        });
        if (!response.ok) {
          clearAuthAndNotify();
          return null;
        }
        const rawJson = (await response.json()) as unknown;
        const unwrapped = unwrapEnvelope(rawJson) as { tokens?: AuthTokens } & Partial<AuthTokens>;
        const nextTokens =
          unwrapped.tokens ??
          (typeof unwrapped.accessToken === 'string' && typeof unwrapped.refreshToken === 'string'
            ? (unwrapped as AuthTokens)
            : null);
        if (nextTokens === null) {
          clearAuthAndNotify();
          return null;
        }
        setTokens({
          accessToken: nextTokens.accessToken,
          refreshToken: nextTokens.refreshToken,
        });
        return nextTokens;
      } catch {
        clearAuthAndNotify();
        return null;
      } finally {
        refreshInFlight = null;
      }
    });

    refreshInFlight = work;
    return work;
  };

  const request = async <T>(
    path: string,
    init: RequestInit = {},
    allowRetry = true,
  ): Promise<T> => {
    const activeTokens = loadTokens();
    const headers = new Headers(init.headers);
    if (init.body !== undefined && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    if (activeTokens !== null && !headers.has('authorization')) {
      headers.set('authorization', `Bearer ${activeTokens.accessToken}`);
    }

    const response = await fetchFn(`${baseUrl}${path}`, {
      ...init,
      headers,
    });

    if (response.status === 401 && allowRetry && !NO_REFRESH_PATHS.has(path)) {
      const refreshed = await refreshTokensSingleFlight();
      if (refreshed !== null) {
        const retryHeaders = new Headers(init.headers);
        if (init.body !== undefined && !retryHeaders.has('content-type')) {
          retryHeaders.set('content-type', 'application/json');
        }
        retryHeaders.set('authorization', `Bearer ${refreshed.accessToken}`);
        return request<T>(path, { ...init, headers: retryHeaders }, false);
      }
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const contentType = response.headers.get('content-type') ?? '';
    const parsedBody: unknown = contentType.includes('application/json')
      ? await response.json()
      : await response.text();

    if (!response.ok) {
      throw parseErrorPayload(response.status, parsedBody);
    }

    return unwrapEnvelope(parsedBody) as T;
  };

  const getWsUrl = (wsPath = '/ws/telemetry', query?: Readonly<Record<string, string>>): string => {
    const explicitWs = options.wsBaseUrl ?? readMetaEnv('VITE_WS_BASE_URL');
    let origin: string;
    if (explicitWs !== undefined) {
      origin = explicitWs.replace(/\/$/, '');
    } else if (typeof window !== 'undefined') {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      origin = `${proto}//${window.location.host}`;
    } else {
      origin = 'ws://127.0.0.1:4000';
    }
    const url = new URL(`${origin}${wsPath}`);
    const currentTokens = loadTokens();
    if (currentTokens !== null) {
      url.searchParams.set('token', currentTokens.accessToken);
    }
    if (query !== undefined) {
      for (const [k, v] of Object.entries(query)) {
        url.searchParams.set(k, v);
      }
    }
    return url.toString();
  };

  return {
    getTokens: loadTokens,
    setTokens,
    setOnAuthFailure: (handler: (() => void) | null) => {
      onAuthFailure = handler;
    },
    getWsUrl,
    request,

    // Auth
    async login(payload: LoginRequest): Promise<AuthSessionResponse> {
      const session = await request<AuthSessionResponse>('/api/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setTokens({
        accessToken: session.tokens.accessToken,
        refreshToken: session.tokens.refreshToken,
      });
      return session;
    },
    async logout(): Promise<void> {
      const current = loadTokens();
      try {
        await request<unknown>(
          '/api/v1/auth/logout',
          {
            method: 'POST',
            body: JSON.stringify(current !== null ? { refreshToken: current.refreshToken } : {}),
          },
          false,
        );
      } finally {
        setTokens(null);
      }
    },
    async me(): Promise<UserPublic> {
      const result = await request<{ user?: UserPublic } & Partial<UserPublic>>('/api/v1/auth/me');
      return result.user ?? (result as UserPublic);
    },
    issueWsTicket: () =>
      request<{ ticket: string; expiresInSeconds: number }>('/api/v1/auth/ws-ticket', {
        method: 'POST',
      }),

    // Projects
    async listProjects(): Promise<readonly Project[]> {
      const res = await request<
        { items?: readonly Project[]; projects?: readonly Project[] } | readonly Project[]
      >('/api/v1/projects');
      if (Array.isArray(res)) {
        return res as readonly Project[];
      }
      const record = res as { items?: readonly Project[]; projects?: readonly Project[] };
      return record.items ?? record.projects ?? [];
    },
    async getProject(idOrSlug: string): Promise<Project> {
      const res = await request<{ project?: Project } & Partial<Project>>(
        `/api/v1/projects/${idOrSlug}`,
      );
      return res.project ?? (res as Project);
    },
    async createProject(payload: CreateProjectRequest): Promise<Project> {
      const res = await request<{ project?: Project } & Partial<Project>>('/api/v1/projects', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      return res.project ?? (res as Project);
    },
    async updateProject(
      projectId: string,
      payload: Partial<CreateProjectRequest>,
    ): Promise<Project> {
      const res = await request<{ project?: Project } & Partial<Project>>(
        `/api/v1/projects/${projectId}`,
        {
          method: 'PATCH',
          body: JSON.stringify(payload),
        },
      );
      return res.project ?? (res as Project);
    },
    deleteProject: async (projectId: string): Promise<void> => {
      await request<undefined>(`/api/v1/projects/${projectId}`, { method: 'DELETE' });
    },
    async putCanaryConfig(projectId: string, yaml: string): Promise<Project> {
      const res = await request<{ project?: Project } & Partial<Project>>(
        `/api/v1/projects/${projectId}/canary-config`,
        {
          method: 'PUT',
          body: JSON.stringify({ yaml }),
        },
      );
      return res.project ?? (res as Project);
    },
    validateCanaryYaml: (yaml: string) =>
      request<ValidateCanaryYamlResult>('/api/v1/canary-config/validate', {
        method: 'POST',
        body: JSON.stringify({ yaml }),
      }),

    // Releases
    async listReleases(projectId: string): Promise<readonly Release[]> {
      const res = await request<
        { items?: readonly Release[]; releases?: readonly Release[] } | readonly Release[]
      >(`/api/v1/projects/${projectId}/releases`);
      if (Array.isArray(res)) {
        return res as readonly Release[];
      }
      const record = res as { items?: readonly Release[]; releases?: readonly Release[] };
      return record.items ?? record.releases ?? [];
    },
    async createRelease(projectId: string, payload: CreateReleaseRequest): Promise<Release> {
      const res = await request<{ release?: Release } & Partial<Release>>(
        `/api/v1/projects/${projectId}/releases`,
        {
          method: 'POST',
          body: JSON.stringify(payload),
        },
      );
      return res.release ?? (res as Release);
    },
    buildRelease: (projectId: string, releaseId: string) =>
      request<unknown>(`/api/v1/projects/${projectId}/releases/${releaseId}/build`, {
        method: 'POST',
      }),
    startRelease: (projectId: string, releaseId: string) =>
      request<unknown>(`/api/v1/projects/${projectId}/releases/${releaseId}/start`, {
        method: 'POST',
      }),
    stopRelease: (projectId: string, releaseId: string) =>
      request<unknown>(`/api/v1/projects/${projectId}/releases/${releaseId}/stop`, {
        method: 'POST',
      }),
    getContainerStatus: async (
      projectId: string,
      releaseId: string,
    ): Promise<ContainerStatusDto> => {
      const res = await request<{ container?: ContainerStatusDto } & Partial<ContainerStatusDto>>(
        `/api/v1/projects/${projectId}/releases/${releaseId}/container`,
      );
      return res.container ?? (res as ContainerStatusDto);
    },
    getContainerLogs: (projectId: string, releaseId: string, tail = 100) =>
      request<{ entries: readonly { stream: 'stdout' | 'stderr'; message: string }[] }>(
        `/api/v1/projects/${projectId}/releases/${releaseId}/logs?tail=${String(tail)}`,
      ),
    async streamReleaseBuildLogs(
      projectId: string,
      releaseId: string,
      onEvent: (event: BuildLogStreamEvent) => void,
      signal: AbortSignal,
    ): Promise<void> {
      const path = `/api/v1/projects/${projectId}/releases/${releaseId}/build/logs`;
      const openStream = async (token: string | null, allowRetry: boolean): Promise<Response> => {
        const headers = new Headers({ Accept: 'text/event-stream' });
        if (token !== null) {
          headers.set('Authorization', `Bearer ${token}`);
        }
        const response = await fetchFn(`${baseUrl}${path}`, {
          method: 'GET',
          headers,
          signal,
        });
        if (response.status === 401 && allowRetry) {
          const refreshed = await refreshTokensSingleFlight();
          if (refreshed !== null) {
            return openStream(refreshed.accessToken, false);
          }
        }
        return response;
      };

      const response = await openStream(loadTokens()?.accessToken ?? null, true);
      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        let parsed: unknown = bodyText;
        try {
          parsed = JSON.parse(bodyText) as unknown;
        } catch {
          // Keep plain text fallback.
        }
        throw parseErrorPayload(response.status, parsed);
      }

      if (response.body === null) {
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const { frames, rest } = parseSseFrames(buffer);
          buffer = rest;

          for (const frame of frames) {
            if (frame.event === 'log' && typeof frame.data === 'object' && frame.data !== null) {
              onEvent({ event: 'log', log: frame.data as BuildLogEvent });
            } else if (
              frame.event === 'complete' &&
              typeof frame.data === 'object' &&
              frame.data !== null
            ) {
              const info = frame.data as { status?: 'SUCCEEDED' | 'FAILED'; timestamp?: string };
              onEvent({
                event: 'complete',
                ...(info.status !== undefined ? { status: info.status } : {}),
                ...(info.timestamp !== undefined ? { timestamp: info.timestamp } : {}),
              });
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
    },

    // Canary Rollout, Traffic & Rollback
    getCanaryStatus: (projectId: string) =>
      request<CanaryRolloutStatus>(`/api/v1/projects/${projectId}/canary`),
    startCanary: (projectId: string) =>
      request<CanaryRolloutStatus>(`/api/v1/projects/${projectId}/canary/start`, {
        method: 'POST',
      }),
    promoteCanary: (projectId: string) =>
      request<CanaryRolloutStatus>(`/api/v1/projects/${projectId}/canary/promote`, {
        method: 'POST',
      }),
    pauseCanary: (projectId: string) =>
      request<CanaryRolloutStatus>(`/api/v1/projects/${projectId}/canary/pause`, {
        method: 'POST',
      }),
    resumeCanary: (projectId: string) =>
      request<CanaryRolloutStatus>(`/api/v1/projects/${projectId}/canary/resume`, {
        method: 'POST',
      }),
    updateTraffic: (projectId: string, v1Weight: number, v2Weight: number) =>
      request<CanaryRolloutStatus>(`/api/v1/projects/${projectId}/traffic`, {
        method: 'PUT',
        body: JSON.stringify({ v1Weight, v2Weight }),
      }),
    rollbackCanary: (projectId: string, reason?: string) =>
      request<RollbackResponse>(`/api/v1/projects/${projectId}/canary/rollback`, {
        method: 'POST',
        body: JSON.stringify(reason !== undefined ? { reason } : {}),
      }),
    emergencyRollback: (projectId: string, reason?: string) =>
      request<RollbackResponse>(`/api/v1/projects/${projectId}/canary/rollback`, {
        method: 'POST',
        body: JSON.stringify(reason !== undefined ? { reason } : {}),
      }),

    // Incidents & Local Mock Webhook
    listIncidents: (projectId: string) =>
      request<readonly Incident[]>(`/api/v1/projects/${projectId}/incidents`),
    getIncident: (projectId: string, incidentId: string) =>
      request<Incident>(`/api/v1/projects/${projectId}/incidents/${incidentId}`),
    listMockWebhookDeliveries: () =>
      request<readonly MockWebhookDeliveryItem[]>('/api/v1/webhooks/mock-receiver/deliveries'),
    clearMockWebhookDeliveries: () =>
      request<{ cleared: boolean }>('/api/v1/webhooks/mock-receiver/deliveries', {
        method: 'DELETE',
      }),

    // Secrets
    async listSecrets(projectId: string): Promise<readonly SecretMetadata[]> {
      const res = await request<
        { secrets?: readonly SecretMetadata[] } | readonly SecretMetadata[]
      >(`/api/v1/projects/${projectId}/secrets`);
      if (Array.isArray(res)) {
        return res as readonly SecretMetadata[];
      }
      const record = res as { secrets?: readonly SecretMetadata[] };
      return record.secrets ?? [];
    },
    async createSecret(
      projectId: string,
      key: string,
      value: string,
      description?: string,
    ): Promise<SecretMetadata> {
      const res = await request<{ secret?: SecretMetadata } & Partial<SecretMetadata>>(
        `/api/v1/projects/${projectId}/secrets`,
        {
          method: 'POST',
          body: JSON.stringify({
            key,
            value,
            ...(description !== undefined && description.trim() !== ''
              ? { description: description.trim() }
              : {}),
          }),
        },
      );
      return res.secret ?? (res as SecretMetadata);
    },
    async updateSecret(
      projectId: string,
      key: string,
      value: string,
      description?: string,
    ): Promise<SecretMetadata> {
      const res = await request<{ secret?: SecretMetadata } & Partial<SecretMetadata>>(
        `/api/v1/projects/${projectId}/secrets/${encodeURIComponent(key)}`,
        {
          method: 'PUT',
          body: JSON.stringify({
            value,
            ...(description !== undefined && description.trim() !== ''
              ? { description: description.trim() }
              : {}),
          }),
        },
      );
      return res.secret ?? (res as SecretMetadata);
    },
    deleteSecret: async (projectId: string, key: string): Promise<void> => {
      await request<undefined>(`/api/v1/projects/${projectId}/secrets/${encodeURIComponent(key)}`, {
        method: 'DELETE',
      });
    },

    // Simulator
    getLoadStatus: (projectId: string) =>
      request<LoadSessionStatus | null>(`/api/v1/projects/${projectId}/simulator/load`),
    startLoad: (
      projectId: string,
      payload: {
        path?: string;
        durationSeconds?: number;
        rps?: number;
        concurrency?: number;
        forceVersion?: 'auto' | 'v1' | 'v2';
      },
    ) =>
      request<LoadSessionStatus>(`/api/v1/projects/${projectId}/simulator/load/start`, {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    stopLoad: (projectId: string) =>
      request<LoadSessionStatus | null>(`/api/v1/projects/${projectId}/simulator/load/stop`, {
        method: 'POST',
      }),
    getChaos: (projectId: string, version: 'v1' | 'v2' = 'v2') =>
      request<ChaosControlResponse>(
        `/api/v1/projects/${projectId}/simulator/chaos?version=${version}`,
      ),
    setChaos: (projectId: string, payload: ChaosStatePayload) =>
      request<ChaosControlResponse>(`/api/v1/projects/${projectId}/simulator/chaos`, {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    resetChaos: (projectId: string, version: 'v1' | 'v2' = 'v2') =>
      request<ChaosControlResponse>(`/api/v1/projects/${projectId}/simulator/chaos/reset`, {
        method: 'POST',
        body: JSON.stringify({ version }),
      }),
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

export const apiClient = createApiClient();
