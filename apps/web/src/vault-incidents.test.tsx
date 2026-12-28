// @vitest-environment happy-dom
import type { Incident, Project, SecretMetadata, UserPublic } from '@canaryforge/shared';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from './auth/AuthContext.js';
import { AppShell } from './components/AppShell.js';
import { createApiClient, type MockWebhookDeliveryItem } from './lib/api-client.js';
import { IncidentsPage } from './pages/IncidentsPage.js';
import { VaultConfigPage } from './pages/VaultConfigPage.js';

const TEST_NOW = '2026-12-28T08:00:00.000Z';
const PLAINTEXT_SECRET = 'sk_live_super_secret_never_render_me';

const SAMPLE_PROJECT: Project = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Billing Core',
  slug: 'billing-core',
  description: null,
  repoPath: null,
  containerPort: 3000,
  healthcheckPath: '/health',
  status: 'ROLLED_BACK',
  canaryConfigYaml: null,
  activeStableReleaseId: null,
  activeCanaryReleaseId: null,
  createdAt: TEST_NOW,
  updatedAt: TEST_NOW,
};

const SAMPLE_INCIDENT: Incident = {
  id: '99999999-9999-4999-8999-999999999999',
  projectId: SAMPLE_PROJECT.id,
  releaseId: '33333333-3333-4333-8333-333333333333',
  severity: 'CRITICAL',
  status: 'OPEN',
  triggerReason: 'ERROR_RATE_SLO',
  summary: 'v2 5xx error rate 25% exceeded threshold 5%',
  rootCause: 'ERROR_RATE_EXCEEDED',
  metricsSnapshot: {
    baselineErrorRatePct: 0,
    canaryErrorRatePct: 25,
    baselineP95Ms: 40,
    canaryP95Ms: 145,
    canaryMemoryPct: 30,
    canaryCpuPct: 45,
    sampleCount: 40,
    rollbackDurationMs: 128,
    ...({
      trafficCutoverMs: 38.4,
      thresholds: { maxErrorRatePct: 5, maxP95LatencyMs: 500 },
      v2LogExcerpt: ['[stderr] Injected chaos failure on /api/work'],
    } as Record<string, unknown>),
  },
  timeline: [
    { timestamp: TEST_NOW, phase: 'DETECTED', message: 'SLO breach detected' },
    { timestamp: TEST_NOW, phase: 'TRAFFIC_SHIFTED', message: 'Cut over to 100% v1 in 38.4ms' },
    { timestamp: TEST_NOW, phase: 'CANARY_QUARANTINED', message: 'Quarantined v2 container' },
    { timestamp: TEST_NOW, phase: 'WEBHOOK_DISPATCHED', message: 'Signed webhook delivered' },
  ],
  webhookDelivered: true,
  webhookAttempts: 1,
  detectedAt: TEST_NOW,
  rolledBackAt: TEST_NOW,
  resolvedAt: null,
  createdAt: TEST_NOW,
};

const SAMPLE_WEBHOOK: MockWebhookDeliveryItem = {
  id: 'del-1',
  receivedAt: TEST_NOW,
  headers: { 'x-canaryforge-event': 'canary.rollback' },
  signature: 'sha256=deadbeef',
  payload: { incidentId: SAMPLE_INCIDENT.id, projectSlug: SAMPLE_PROJECT.slug },
};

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

function buildMockClient(role: UserPublic['role']) {
  let secrets: SecretMetadata[] = [
    {
      id: 'sec-1',
      projectId: SAMPLE_PROJECT.id,
      key: 'EXISTING_KEY',
      description: 'Pre-existing',
      version: 1,
      createdById: '44444444-4444-4444-8444-444444444444',
      createdAt: TEST_NOW,
      updatedAt: TEST_NOW,
    },
  ];
  let deliveries: MockWebhookDeliveryItem[] = [SAMPLE_WEBHOOK];

  const fetchMock = vi.fn<typeof fetch>((input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.endsWith('/api/v1/auth/me')) {
      return Promise.resolve(jsonResponse(200, { user: makeUser(role) }));
    }
    if (url.endsWith('/api/v1/projects')) {
      return Promise.resolve(jsonResponse(200, { items: [SAMPLE_PROJECT] }));
    }
    if (url.endsWith(`/api/v1/projects/${SAMPLE_PROJECT.id}/secrets`) && method === 'GET') {
      return Promise.resolve(jsonResponse(200, { secrets }));
    }
    if (url.endsWith(`/api/v1/projects/${SAMPLE_PROJECT.id}/secrets`) && method === 'POST') {
      const raw = typeof init?.body === 'string' ? init.body : '{}';
      const body = JSON.parse(raw) as { key: string };
      const saved: SecretMetadata = {
        id: 'sec-new',
        projectId: SAMPLE_PROJECT.id,
        key: body.key,
        description: null,
        version: 1,
        createdById: '44444444-4444-4444-8444-444444444444',
        createdAt: TEST_NOW,
        updatedAt: TEST_NOW,
      };
      secrets = [saved, ...secrets.filter((s) => s.key !== body.key)];
      return Promise.resolve(jsonResponse(201, { secret: saved }));
    }
    if (url.includes(`/api/v1/projects/${SAMPLE_PROJECT.id}/secrets/`) && method === 'DELETE') {
      const key = decodeURIComponent(url.split('/').pop() ?? '');
      secrets = secrets.filter((s) => s.key !== key);
      return Promise.resolve(jsonResponse(200, { deleted: true, key }));
    }
    if (url.endsWith('/api/v1/canary-config/validate')) {
      const raw = typeof init?.body === 'string' ? init.body : '{}';
      const body = JSON.parse(raw) as { yaml: string };
      if (body.yaml.includes('INVALID')) {
        return Promise.resolve(
          jsonResponse(400, {
            error: {
              code: 'CONFIG_INVALID',
              message: 'canary.yaml failed schema validation',
              details: [
                { field: 'rollout.steps', code: 'custom', message: 'Final step must be 100' },
              ],
            },
          }),
        );
      }
      return Promise.resolve(
        jsonResponse(200, {
          valid: true,
          config: {
            service: { name: SAMPLE_PROJECT.slug, port: 3000 },
            rollout: {
              steps: [
                { weight: 10, holdSeconds: 30 },
                { weight: 100, holdSeconds: 30 },
              ],
              autoPromote: true,
              autoRollback: true,
            },
            slo: {
              maxErrorRatePct: 5,
              maxP95LatencyMs: 500,
              minSampleRequests: 10,
            },
          },
        }),
      );
    }
    if (url.endsWith(`/api/v1/projects/${SAMPLE_PROJECT.id}/canary-config`) && method === 'PUT') {
      return Promise.resolve(jsonResponse(200, { project: SAMPLE_PROJECT }));
    }
    if (url.endsWith(`/api/v1/projects/${SAMPLE_PROJECT.id}/incidents`)) {
      return Promise.resolve(jsonResponse(200, { data: [SAMPLE_INCIDENT] }));
    }
    if (url.endsWith(`/api/v1/projects/${SAMPLE_PROJECT.id}/incidents/${SAMPLE_INCIDENT.id}`)) {
      return Promise.resolve(jsonResponse(200, { data: SAMPLE_INCIDENT }));
    }
    if (url.endsWith('/api/v1/webhooks/mock-receiver/deliveries') && method === 'GET') {
      return Promise.resolve(jsonResponse(200, { data: deliveries }));
    }
    if (url.endsWith('/api/v1/webhooks/mock-receiver/deliveries') && method === 'DELETE') {
      deliveries = [];
      return Promise.resolve(jsonResponse(200, { data: { cleared: true } }));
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

describe('Vault & Config + Incidents & Webhook Inspector (@canaryforge/web)', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('manages metadata-only secrets, validates invalid/valid canary.yaml, and disables VIEWER mutations', async () => {
    const { client } = buildMockClient('ADMIN');
    const { unmount } = render(
      <MemoryRouter initialEntries={['/vault']}>
        <AuthProvider client={client}>
          <Routes>
            <Route element={<AppShell />}>
              <Route path="/vault" element={<VaultConfigPage />} />
            </Route>
          </Routes>
        </AuthProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText(/AES-256-GCM \+ HKDF/i)).toBeInTheDocument();
      expect(screen.getByText('EXISTING_KEY')).toBeInTheDocument();
      expect(screen.getByText('••••••••')).toBeInTheDocument();
    });

    // Save a secret -> plaintext NEVER appears in rendered DOM after submit
    fireEvent.change(screen.getByPlaceholderText('STRIPE_API_KEY'), {
      target: { value: 'api_token' },
    });
    fireEvent.change(screen.getByPlaceholderText('Enter secret value'), {
      target: { value: PLAINTEXT_SECRET },
    });
    fireEvent.click(screen.getByRole('button', { name: /save secret/i }));

    await waitFor(() => {
      expect(screen.getByText('API_TOKEN')).toBeInTheDocument();
    });
    expect(document.body.textContent).not.toContain(PLAINTEXT_SECRET);

    // Delete with confirmation
    fireEvent.click(screen.getByRole('button', { name: /delete api_token/i }));
    fireEvent.click(screen.getByRole('button', { name: /^confirm$/i }));
    await waitFor(() => {
      expect(screen.queryByText('API_TOKEN')).not.toBeInTheDocument();
    });

    // Validate invalid YAML -> rose field error
    const editor = screen.getByLabelText(/canary\.yaml editor/i);
    fireEvent.change(editor, { target: { value: 'INVALID' } });
    fireEvent.click(screen.getByRole('button', { name: /validate yaml/i }));
    await waitFor(() => {
      expect(screen.getByText(/final step must be 100/i)).toBeInTheDocument();
    });

    // Validate valid YAML & apply config
    fireEvent.change(editor, { target: { value: 'apiVersion: canaryforge.io/v1' } });
    fireEvent.click(screen.getByRole('button', { name: /validate yaml/i }));
    await waitFor(() => {
      expect(screen.getByText(/normalized config preview/i)).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /apply config/i }));
    await waitFor(() => {
      expect(screen.getByText(/applied canary\.yaml configuration/i)).toBeInTheDocument();
    });

    unmount();

    // VIEWER cannot save secrets or apply YAML
    const viewer = buildMockClient('VIEWER');
    render(
      <MemoryRouter initialEntries={['/vault']}>
        <AuthProvider client={viewer.client}>
          <Routes>
            <Route element={<AppShell />}>
              <Route path="/vault" element={<VaultConfigPage />} />
            </Route>
          </Routes>
        </AuthProvider>
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /save secret/i })).toBeDisabled();
      expect(screen.getByRole('button', { name: /apply config/i })).toBeDisabled();
    });
  });

  it('renders incident post-mortem timeline, v2 log excerpt, and mock webhook inspector with RBAC', async () => {
    const { client } = buildMockClient('ADMIN');
    const { unmount } = render(
      <MemoryRouter initialEntries={['/incidents']}>
        <AuthProvider client={client}>
          <Routes>
            <Route element={<AppShell />}>
              <Route path="/incidents" element={<IncidentsPage />} />
            </Route>
          </Routes>
        </AuthProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('AUTO_SLO_BREACH')).toBeInTheDocument();
      expect(screen.getAllByText('38.4ms').length).toBeGreaterThanOrEqual(2);
      expect(screen.getByText('TRAFFIC_SHIFTED')).toBeInTheDocument();
      expect(screen.getByText(/injected chaos failure on \/api\/work/i)).toBeInTheDocument();
    });

    // Expand mock webhook delivery & clear buffer
    fireEvent.click(screen.getByRole('button', { name: /canary\.rollback/i }));
    await waitFor(() => {
      expect(screen.getByText(/hmac-sha256 signed/i)).toBeInTheDocument();
      expect(screen.getByText(/"projectSlug": "billing-core"/i)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /clear buffer/i }));
    await waitFor(() => {
      expect(
        screen.getByText(/no local webhook alert deliveries captured yet/i),
      ).toBeInTheDocument();
    });

    unmount();

    // VIEWER cannot clear webhook buffer
    const viewer = buildMockClient('VIEWER');
    render(
      <MemoryRouter initialEntries={['/incidents']}>
        <AuthProvider client={viewer.client}>
          <Routes>
            <Route element={<AppShell />}>
              <Route path="/incidents" element={<IncidentsPage />} />
            </Route>
          </Routes>
        </AuthProvider>
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /clear buffer/i })).toBeDisabled();
    });
  });
});
