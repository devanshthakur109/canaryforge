// @vitest-environment happy-dom
import type { Project, Release, UserPublic } from '@canaryforge/shared';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from './auth/AuthContext.js';
import { AppShell } from './components/AppShell.js';
import { createApiClient, parseSseFrames } from './lib/api-client.js';
import { OverviewPage } from './pages/OverviewPage.js';

const TEST_NOW = '2026-12-28T07:45:00.000Z';

const SAMPLE_PROJECT: Project = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Payments Edge',
  slug: 'payments-edge',
  description: null,
  repoPath: null,
  containerPort: 3000,
  healthcheckPath: '/health',
  status: 'CANARY_ACTIVE',
  canaryConfigYaml: null,
  activeStableReleaseId: '22222222-2222-4222-8222-222222222222',
  activeCanaryReleaseId: '33333333-3333-4333-8333-333333333333',
  createdAt: TEST_NOW,
  updatedAt: TEST_NOW,
};

const SAMPLE_V1: Release = {
  id: '22222222-2222-4222-8222-222222222222',
  projectId: SAMPLE_PROJECT.id,
  version: 'v1',
  track: 'V1',
  status: 'HEALTHY',
  imageTag: 'canaryforge/payments-edge:v1',
  containerId: 'cid-v1',
  containerName: 'cf-v1',
  hostPort: 45001,
  internalUrl: 'http://127.0.0.1:45001',
  errorMessage: null,
  createdById: '44444444-4444-4444-8444-444444444444',
  startedAt: TEST_NOW,
  promotedAt: null,
  stoppedAt: null,
  createdAt: TEST_NOW,
  updatedAt: TEST_NOW,
};

const SAMPLE_V2: Release = {
  id: '33333333-3333-4333-8333-333333333333',
  projectId: SAMPLE_PROJECT.id,
  version: 'v2',
  track: 'V2',
  status: 'BUILT',
  imageTag: 'canaryforge/payments-edge:v2',
  containerId: null,
  containerName: null,
  hostPort: null,
  internalUrl: null,
  errorMessage: null,
  createdById: '44444444-4444-4444-8444-444444444444',
  startedAt: null,
  promotedAt: null,
  stoppedAt: null,
  createdAt: TEST_NOW,
  updatedAt: TEST_NOW,
};

const SAMPLE_RELEASES: readonly Release[] = [SAMPLE_V1, SAMPLE_V2];

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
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

function buildMockFetch(role: UserPublic['role']) {
  const createdReleases: Release[] = [...SAMPLE_RELEASES];
  return vi.fn<typeof fetch>((input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.endsWith('/api/v1/auth/me')) {
      return Promise.resolve(jsonResponse(200, { user: makeUser(role) }));
    }
    if (url.endsWith('/api/v1/projects') && method === 'GET') {
      return Promise.resolve(jsonResponse(200, { items: [SAMPLE_PROJECT] }));
    }
    if (url.endsWith(`/api/v1/projects/${SAMPLE_PROJECT.id}/canary`) && method === 'GET') {
      return Promise.resolve(
        jsonResponse(200, {
          data: {
            projectId: SAMPLE_PROJECT.id,
            projectSlug: SAMPLE_PROJECT.slug,
            state: 'CANARY_ACTIVE',
            dbState: 'RAMPING',
            mode: 'AUTO_CANARY',
            stableWeight: 90,
            canaryWeight: 10,
            currentStepIndex: 0,
            totalSteps: 4,
            steps: [
              { weight: 10, holdSeconds: 30 },
              { weight: 25, holdSeconds: 30 },
              { weight: 50, holdSeconds: 30 },
              { weight: 100, holdSeconds: 30 },
            ],
            stepDurationSeconds: 30,
            configVersion: 2,
            stepStartedAt: TEST_NOW,
            latestSlo: {
              healthy: true,
              breached: false,
              summary: 'Canary v2 healthy',
              evaluatedAt: TEST_NOW,
            },
            updatedAt: TEST_NOW,
          },
        }),
      );
    }
    if (url.endsWith(`/api/v1/projects/${SAMPLE_PROJECT.id}/releases`) && method === 'GET') {
      return Promise.resolve(jsonResponse(200, { items: createdReleases }));
    }
    if (url.endsWith(`/api/v1/projects/${SAMPLE_PROJECT.id}/releases`) && method === 'POST') {
      const rawBody = typeof init?.body === 'string' ? init.body : '{}';
      const body = JSON.parse(rawBody) as {
        version: string;
        track: 'V1' | 'V2';
      };
      const added: Release = {
        ...SAMPLE_V2,
        id: '55555555-5555-4555-8555-555555555555',
        version: body.version,
        track: body.track,
        status: 'PENDING',
      };
      createdReleases.unshift(added);
      return Promise.resolve(jsonResponse(201, { release: added }));
    }
    if (url.endsWith(`/api/v1/projects/${SAMPLE_PROJECT.id}/canary/rollback`)) {
      return Promise.resolve(
        jsonResponse(200, {
          data: {
            incident: { id: '99999999-9999-4999-8999-999999999999' },
            trafficCutoverMs: 12.4,
            rollbackDurationMs: 45,
            quarantinedReleaseId: SAMPLE_V2.id,
            webhookDelivered: true,
            webhookAttempts: 1,
          },
        }),
      );
    }
    return Promise.resolve(jsonResponse(404, { error: { code: 'NOT_FOUND', message: url } }));
  });
}

function renderOverview(role: UserPublic['role']) {
  const fetchMock = buildMockFetch(role);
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

  render(
    <MemoryRouter initialEntries={['/']}>
      <AuthProvider client={client}>
        <Routes>
          <Route element={<AppShell />}>
            <Route path="/" element={<OverviewPage />} />
          </Route>
        </Routes>
      </AuthProvider>
    </MemoryRouter>,
  );
  return { fetchMock };
}

describe('Overview Control Center & SSE Parser (@canaryforge/web)', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('parses SSE log/complete frames across split chunks and ignores heartbeat comments', () => {
    const chunk1 = ': connected\n\nevent: log\ndata: {"sequence":1,"line":"Step 1"}\n\nevent: comp';
    const r1 = parseSseFrames(chunk1);
    expect(r1.frames).toEqual([{ event: 'log', data: { sequence: 1, line: 'Step 1' } }]);
    expect(r1.rest).toBe('event: comp');

    const chunk2 = `${r1.rest}lete\r\ndata: {"status":"SUCCEEDED"}\r\n\r\n: heartbeat\r\n\r\n`;
    const r2 = parseSseFrames(chunk2);
    expect(r2.frames).toEqual([{ event: 'complete', data: { status: 'SUCCEEDED' } }]);
    expect(r2.rest).toBe('');
  });

  it('renders rollout state, weights, rollback confirmation, and creates a new release as ADMIN', async () => {
    const { fetchMock } = renderOverview('ADMIN');

    await waitFor(() => {
      expect(screen.getByText('CANARY_ACTIVE')).toBeInTheDocument();
      expect(screen.getByText('v1 Stable · 90%')).toBeInTheDocument();
      expect(screen.getByText('v2 Canary · 10%')).toBeInTheDocument();
      expect(screen.getByText('Canary v2 healthy')).toBeInTheDocument();
    });

    // Open Create Release modal & submit v3
    fireEvent.click(screen.getByRole('button', { name: /create release/i }));
    fireEvent.change(screen.getByLabelText(/version tag/i), { target: { value: 'v3' } });
    const submitBtn = screen.getByRole('dialog').querySelector('button[type="submit"]');
    expect(submitBtn).not.toBeNull();
    if (submitBtn !== null) {
      fireEvent.click(submitBtn);
    }

    await waitFor(() => {
      expect(screen.getByText('v3')).toBeInTheDocument();
    });

    // Emergency Rollback confirmation prompt -> confirm triggers rollback API
    fireEvent.click(screen.getByRole('button', { name: /emergency rollback/i }));
    expect(screen.getByText(/rollback to 100% v1\?/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /confirm rollback/i }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([input]) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          return url.includes('/canary/rollback');
        }),
      ).toBe(true);
    });
  });

  it('disables mutating rollout & release buttons for VIEWER role while keeping log buttons enabled', async () => {
    renderOverview('VIEWER');

    await waitFor(() => {
      expect(screen.getByText('CANARY_ACTIVE')).toBeInTheDocument();
    });

    expect(screen.getByRole('button', { name: /start canary rollout/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /promote to 100%/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^pause$/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /emergency rollback/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /create release/i })).toBeDisabled();

    for (const btn of screen.getAllByRole('button', { name: /build image/i })) {
      expect(btn).toBeDisabled();
    }
    for (const btn of screen.getAllByRole('button', { name: /live build logs/i })) {
      expect(btn).toBeEnabled();
    }
  });
});
