// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from './auth/AuthContext.js';
import { ProtectedRoute } from './auth/ProtectedRoute.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import { createApiClient } from './lib/api-client.js';
import { LoginPage } from './pages/LoginPage.js';

function createMemoryStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Mission Control Dashboard Scaffold (@canaryforge/web)', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('catches render errors in ErrorBoundary and recovers on clicking Try Again', () => {
    let shouldThrow = true;
    function FlakyChild() {
      if (shouldThrow) {
        throw new Error('Simulated widget crash');
      }
      return <div>Recovered safely</div>;
    }

    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(
      <ErrorBoundary
        onReset={() => {
          shouldThrow = false;
        }}
      >
        <FlakyChild />
      </ErrorBoundary>,
    );

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByText('Simulated widget crash')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(screen.getByText('Recovered safely')).toBeInTheDocument();
    consoleSpy.mockRestore();
  });

  it('serializes concurrent 401 responses with a single-flight refresh lock and clears auth on refresh failure', async () => {
    let refreshCalls = 0;
    const storage = createMemoryStorage();
    const onAuthFailure = vi.fn();

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/auth/refresh')) {
        refreshCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return jsonResponse(200, {
          tokens: {
            accessToken: 'new-access',
            refreshToken: 'new-refresh',
            tokenType: 'Bearer',
            expiresIn: 900,
          },
        });
      }

      const auth = new Headers(init?.headers).get('authorization');
      if (auth === 'Bearer old-access') {
        return jsonResponse(401, {
          error: { code: 'UNAUTHORIZED', message: 'Expired token' },
        });
      }
      return jsonResponse(200, { data: { path: url, auth } });
    });

    const client = createApiClient({ fetchImpl: fetchMock, storage });
    client.setTokens({ accessToken: 'old-access', refreshToken: 'old-refresh' });
    client.setOnAuthFailure(onAuthFailure);

    // Fire 3 concurrent requests that all receive 401 -> ONLY ONE refresh call allowed
    const [r1, r2, r3] = await Promise.all([
      client.request<{ path: string; auth: string }>('/api/v1/projects'),
      client.request<{ path: string; auth: string }>('/api/v1/projects/a/canary'),
      client.request<{ path: string; auth: string }>('/api/v1/projects/a/incidents'),
    ]);

    expect(refreshCalls).toBe(1);
    expect(r1.auth).toBe('Bearer new-access');
    expect(r2.auth).toBe('Bearer new-access');
    expect(r3.auth).toBe('Bearer new-access');
    expect(client.getTokens()).toEqual({
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
    });

    // Now simulate refresh failure -> clears tokens and invokes onAuthFailure
    fetchMock.mockImplementation((input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/auth/refresh')) {
        return Promise.resolve(
          jsonResponse(401, { error: { code: 'UNAUTHORIZED', message: 'Revoked' } }),
        );
      }
      return Promise.resolve(
        jsonResponse(401, { error: { code: 'UNAUTHORIZED', message: 'Expired' } }),
      );
    });

    await expect(client.request('/api/v1/projects')).rejects.toThrow();
    expect(client.getTokens()).toBeNull();
    expect(onAuthFailure).toHaveBeenCalledTimes(1);
  });

  it('coordinates cross-tab refresh via navigator.locks so two tabs sharing storage send only 1 refresh call', async () => {
    let lockChain: Promise<unknown> = Promise.resolve();
    const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: <T,>(_name: string, fn: () => Promise<T>): Promise<T> => {
          const next = lockChain.then(fn, fn);
          lockChain = next.then(
            () => undefined,
            () => undefined,
          );
          return next;
        },
      },
    });

    try {
      const sharedStorage = createMemoryStorage();
      let refreshCalls = 0;

      const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/auth/refresh')) {
          refreshCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 25));
          return jsonResponse(200, {
            tokens: {
              accessToken: 'rotated-access',
              refreshToken: 'rotated-refresh',
              tokenType: 'Bearer',
              expiresIn: 900,
            },
          });
        }

        const auth = new Headers(init?.headers).get('authorization');
        if (auth === 'Bearer stale-access') {
          return jsonResponse(401, {
            error: { code: 'UNAUTHORIZED', message: 'Expired token' },
          });
        }
        return jsonResponse(200, { data: { auth } });
      });

      const tabA = createApiClient({ fetchImpl: fetchMock, storage: sharedStorage });
      const tabB = createApiClient({ fetchImpl: fetchMock, storage: sharedStorage });
      tabA.setTokens({ accessToken: 'stale-access', refreshToken: 'shared-refresh' });
      // Prime tabB's in-memory cache with the same pre-rotation tokens before racing.
      expect(tabB.getTokens()?.accessToken).toBe('stale-access');

      const [resA, resB] = await Promise.all([
        tabA.request<{ auth: string }>('/api/v1/projects'),
        tabB.request<{ auth: string }>('/api/v1/projects'),
      ]);

      expect(refreshCalls).toBe(1);
      expect(resA.auth).toBe('Bearer rotated-access');
      expect(resB.auth).toBe('Bearer rotated-access');
      expect(tabA.getTokens()?.refreshToken).toBe('rotated-refresh');
      expect(tabB.getTokens()?.refreshToken).toBe('rotated-refresh');
    } finally {
      if (originalLocks !== undefined) {
        Object.defineProperty(navigator, 'locks', originalLocks);
      } else {
        Reflect.deleteProperty(navigator, 'locks');
      }
    }
  });

  it('redirects unauthenticated users to /login and fills demo admin credentials on click', async () => {
    const storage = createMemoryStorage();
    const client = createApiClient({
      fetchImpl: vi.fn<typeof fetch>(() =>
        Promise.resolve(jsonResponse(401, { error: { code: 'UNAUTHORIZED', message: 'No auth' } })),
      ),
      storage,
    });

    render(
      <MemoryRouter initialEntries={['/']}>
        <AuthProvider client={client}>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route element={<ProtectedRoute />}>
              <Route path="/" element={<div>Protected Dashboard</div>} />
            </Route>
          </Routes>
        </AuthProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /sign in to mission control/i }),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /fill demo admin credentials/i }));
    expect(screen.getByLabelText(/email/i)).toHaveValue('admin@canaryforge.local');
    expect(screen.getByLabelText<HTMLInputElement>(/password/i).value.length).toBeGreaterThan(0);
  });
});
