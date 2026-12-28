// @vitest-environment happy-dom
import type { Project, UserPublic } from '@canaryforge/shared';
import '@testing-library/jest-dom/vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from './auth/AuthContext.js';
import { AppShell } from './components/AppShell.js';
import { useTelemetryStream } from './hooks/useTelemetryStream.js';
import { buildTelemetryWsUrl, createApiClient } from './lib/api-client.js';
import { TelemetryPage } from './pages/TelemetryPage.js';
import { TrafficChaosPage } from './pages/TrafficChaosPage.js';

const TEST_NOW = '2026-12-28T07:52:00.000Z';

const SAMPLE_PROJECT: Project = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Checkout Service',
  slug: 'checkout-svc',
  description: null,
  repoPath: null,
  containerPort: 3000,
  healthcheckPath: '/health',
  status: 'CANARY_ACTIVE',
  canaryConfigYaml: null,
  activeStableReleaseId: null,
  activeCanaryReleaseId: null,
  createdAt: TEST_NOW,
  updatedAt: TEST_NOW,
};

class MockWebSocket extends EventTarget {
  public static instances: MockWebSocket[] = [];
  public readonly url: string;
  public readyState = 0;
  public closed = false;

  public constructor(url: string) {
    super();
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  public emitOpen(): void {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }

  public emitMessage(data: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }));
  }

  public close(): void {
    this.closed = true;
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
}

function makeUser(role: UserPublic['role']): UserPublic {
  return {
    id: '44444444-4444-4444-8444-444444444444',
    email: `${role.toLowerCase()}@canaryforge.local`,
    name: `${role} User`,
    role,
    createdAt: TEST_NOW,
    updatedAt: TEST_NOW,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function sampleTelemetrySnapshot(seq: number) {
  return {
    type: 'TELEMETRY_SNAPSHOT',
    timestamp: TEST_NOW,
    projects: [
      {
        projectSlug: SAMPLE_PROJECT.slug,
        timestamp: TEST_NOW,
        windowSeconds: 60,
        v1: {
          track: 'V1',
          rps: 20 + seq,
          totalRequests: 100 + seq,
          error4xxCount: 0,
          error5xxCount: 1,
          error4xxRatePct: 0,
          error5xxRatePct: 1,
          p50Ms: 12,
          p95Ms: 45,
          p99Ms: 70,
          cpuPct: 18,
          memoryMb: 64,
          memoryLimitMb: 256,
          memoryPct: 25,
        },
        v2: {
          track: 'V2',
          rps: 5 + seq,
          totalRequests: 25 + seq,
          error4xxCount: 0,
          error5xxCount: 2,
          error4xxRatePct: 0,
          error5xxRatePct: 8,
          p50Ms: 22,
          p95Ms: 130,
          p99Ms: 210,
          cpuPct: 35,
          memoryMb: 96,
          memoryLimitMb: 256,
          memoryPct: 37.5,
        },
      },
    ],
  };
}

function createClientWithMockFetch(role: UserPublic['role']) {
  let wsTicketSeq = 0;
  const fetchMock = vi.fn<typeof fetch>((input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.endsWith('/api/v1/auth/ws-ticket') && method === 'POST') {
      wsTicketSeq += 1;
      return Promise.resolve(
        jsonResponse(200, {
          ticket: `ticket-${String(wsTicketSeq)}`,
          expiresInSeconds: 30,
        }),
      );
    }

    if (url.endsWith('/api/v1/auth/me')) {
      return Promise.resolve(jsonResponse(200, { user: makeUser(role) }));
    }
    if (url.endsWith('/api/v1/projects')) {
      return Promise.resolve(jsonResponse(200, { items: [SAMPLE_PROJECT] }));
    }
    if (url.endsWith(`/api/v1/projects/${SAMPLE_PROJECT.id}/canary`)) {
      return Promise.resolve(
        jsonResponse(200, {
          data: { stableWeight: 90, canaryWeight: 10, state: 'CANARY_ACTIVE' },
        }),
      );
    }
    if (url.endsWith(`/api/v1/projects/${SAMPLE_PROJECT.id}/traffic`) && method === 'PUT') {
      return Promise.resolve(
        jsonResponse(200, { data: { stableWeight: 50, canaryWeight: 50, state: 'CANARY_ACTIVE' } }),
      );
    }
    if (url.endsWith(`/api/v1/projects/${SAMPLE_PROJECT.id}/simulator/load`) && method === 'GET') {
      return Promise.resolve(jsonResponse(200, { data: null }));
    }
    if (url.endsWith(`/api/v1/projects/${SAMPLE_PROJECT.id}/simulator/load/start`)) {
      return Promise.resolve(
        jsonResponse(200, {
          data: {
            running: true,
            projectId: SAMPLE_PROJECT.id,
            projectSlug: SAMPLE_PROJECT.slug,
            targetUrl: 'http://127.0.0.1:8080/api/work',
            forceVersion: 'auto',
            startedAt: TEST_NOW,
            endsAt: TEST_NOW,
            durationSeconds: 15,
            targetRps: 30,
            concurrency: 5,
            sentRequests: 10,
            completedRequests: 8,
            status2xx: 7,
            status4xx: 0,
            status5xx: 1,
            networkErrors: 0,
            avgLatencyMs: 25,
            p95LatencyMs: 50,
          },
        }),
      );
    }
    if (url.endsWith(`/api/v1/projects/${SAMPLE_PROJECT.id}/simulator/load/stop`)) {
      return Promise.resolve(jsonResponse(200, { data: null }));
    }
    if (url.includes('/simulator/chaos')) {
      return Promise.resolve(
        jsonResponse(200, {
          data: {
            projectId: SAMPLE_PROJECT.id,
            releaseId: 'rel-v2',
            version: 'v2',
            releaseVersion: 'v2',
            hostPort: 45002,
            chaos: { errorRate: 1 },
          },
        }),
      );
    }
    return Promise.resolve(jsonResponse(404, { error: { code: 'NOT_FOUND', message: url } }));
  });

  const store = new Map<string, string>();
  const client = createApiClient({
    fetchImpl: fetchMock,
    storage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => {
        store.set(k, v);
      },
      removeItem: (k) => {
        store.delete(k);
      },
    },
  });
  client.setTokens({ accessToken: 'tok-access', refreshToken: 'tok-refresh' });
  return { client, fetchMock };
}

describe('Telemetry Stream, Live Charts & Traffic/Chaos Console (@canaryforge/web)', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('connects useTelemetryStream via single-use ticket, caps history buffer, fetches fresh ticket on reconnect, and cleans up sockets on unmount', async () => {
    const builtUrl = buildTelemetryWsUrl('abc', 'checkout-svc', 'ws://localhost:4000');
    expect(builtUrl).toBe('ws://localhost:4000/ws/telemetry?token=abc&project=checkout-svc');
    const ticketUrl = buildTelemetryWsUrl({
      ticket: 't-123',
      projectSlug: 'checkout-svc',
      explicitWsBaseUrl: 'ws://localhost:4000',
    });
    expect(ticketUrl).toBe('ws://localhost:4000/ws/telemetry?ticket=t-123&project=checkout-svc');

    vi.useFakeTimers();
    try {
      const { client } = createClientWithMockFetch('ADMIN');
      const { result, unmount } = renderHook(() =>
        useTelemetryStream(client, SAMPLE_PROJECT.slug, { maxHistoryPoints: 3 }),
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(MockWebSocket.instances).toHaveLength(1);
      const ws1 = MockWebSocket.instances[0];
      expect(ws1?.url).toContain('ticket=ticket-1');
      expect(ws1?.url).not.toContain('token=');

      act(() => {
        ws1?.emitOpen();
        ws1?.emitMessage(sampleTelemetrySnapshot(1));
        ws1?.emitMessage(sampleTelemetrySnapshot(2));
        ws1?.emitMessage(sampleTelemetrySnapshot(3));
        ws1?.emitMessage(sampleTelemetrySnapshot(4));
      });

      expect(result.current.status).toBe('connected');
      expect(result.current.history).toHaveLength(3);
      expect(result.current.latest?.v1.totalRequests).toBe(104);

      // Closing the socket must trigger reconnect using a FRESH ticket (ticket-2)
      act(() => {
        ws1?.close();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_100);
        await Promise.resolve();
      });

      expect(MockWebSocket.instances).toHaveLength(2);
      const ws2 = MockWebSocket.instances[1];
      expect(ws2?.url).toContain('ticket=ticket-2');
      expect(ws2?.url).not.toContain('ticket-1');

      unmount();
      expect(ws2?.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders live v1/v2 KPIs and all 4 SVG charts on TelemetryPage', async () => {
    const { client } = createClientWithMockFetch('VIEWER');
    render(
      <MemoryRouter initialEntries={['/telemetry']}>
        <AuthProvider client={client}>
          <Routes>
            <Route element={<AppShell />}>
              <Route path="/telemetry" element={<TelemetryPage />} />
            </Route>
          </Routes>
        </AuthProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText(/live telemetry — checkout-svc/i)).toBeInTheDocument();
      expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(1);
    });

    const ws = MockWebSocket.instances[0];
    expect(ws).toBeDefined();
    act(() => {
      ws?.emitOpen();
      ws?.emitMessage(sampleTelemetrySnapshot(5));
    });

    expect(screen.getByText('LIVE')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /throughput \(rps\) chart/i })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /5xx error rate \(%\) chart/i })).toBeInTheDocument();
    expect(
      screen.getByRole('img', { name: /latency p95 & p99 \(ms\) chart/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('img', { name: /container cpu \(%\) & memory \(mb\) chart/i }),
    ).toBeInTheDocument();
  });

  it('controls weights, load burst, and chaos preset as ADMIN and disables mutations for VIEWER', async () => {
    const { client, fetchMock } = createClientWithMockFetch('ADMIN');
    const { unmount } = render(
      <MemoryRouter initialEntries={['/traffic']}>
        <AuthProvider client={client}>
          <Routes>
            <Route element={<AppShell />}>
              <Route path="/traffic" element={<TrafficChaosPage />} />
            </Route>
          </Routes>
        </AuthProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '50/50' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '50/50' }));
    fireEvent.click(screen.getByRole('button', { name: /apply weights/i }));
    await waitFor(() => {
      expect(screen.getByText(/applied traffic split: 50% v1 \/ 50% v2/i)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /start load burst/i }));
    await waitFor(() => {
      expect(screen.getByText(/started load burst/i)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /simulate bad v2 deploy/i }));
    await waitFor(() => {
      expect(screen.getByText(/injected 100% 5xx chaos into v2 canary/i)).toBeInTheDocument();
    });

    expect(
      fetchMock.mock.calls.some(([input]) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        return url.endsWith('/traffic');
      }),
    ).toBe(true);
    expect(
      fetchMock.mock.calls.some(([input]) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        return url.endsWith('/simulator/load/start');
      }),
    ).toBe(true);
    expect(
      fetchMock.mock.calls.some(([input]) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        return url.endsWith('/simulator/chaos');
      }),
    ).toBe(true);

    unmount();

    // VIEWER must have all mutations disabled
    const viewerCtx = createClientWithMockFetch('VIEWER');
    render(
      <MemoryRouter initialEntries={['/traffic']}>
        <AuthProvider client={viewerCtx.client}>
          <Routes>
            <Route element={<AppShell />}>
              <Route path="/traffic" element={<TrafficChaosPage />} />
            </Route>
          </Routes>
        </AuthProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /apply weights/i })).toBeDisabled();
      expect(screen.getByRole('button', { name: /start load burst/i })).toBeDisabled();
      expect(screen.getByRole('button', { name: /simulate bad v2 deploy/i })).toBeDisabled();
      expect(screen.getByRole('button', { name: /apply chaos/i })).toBeDisabled();
      expect(screen.getByRole('button', { name: /reset chaos/i })).toBeDisabled();
    });
  });
});
