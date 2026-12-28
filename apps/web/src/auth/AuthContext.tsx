import {
  hasRequiredRole,
  type LoginRequest,
  type UserPublic,
  type UserRole,
} from '@canaryforge/shared';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { apiClient as defaultApiClient, type ApiClient } from '../lib/api-client.js';

export interface AuthContextValue {
  readonly user: UserPublic | null;
  readonly isAuthenticated: boolean;
  readonly isLoading: boolean;
  readonly api: ApiClient;
  readonly login: (credentials: LoginRequest) => Promise<UserPublic>;
  readonly logout: () => Promise<void>;
  readonly hasRole: (required: UserRole) => boolean;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export interface AuthProviderProps {
  readonly children: ReactNode;
  readonly client?: ApiClient;
}

export function AuthProvider({ children, client = defaultApiClient }: AuthProviderProps) {
  const [user, setUser] = useState<UserPublic | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(() => client.getTokens() !== null);

  useEffect(() => {
    client.setOnAuthFailure(() => {
      setUser(null);
      setIsLoading(false);
    });

    const existing = client.getTokens();
    if (existing === null) {
      setIsLoading(false);
      return () => {
        client.setOnAuthFailure(null);
      };
    }

    let cancelled = false;
    void client
      .me()
      .then((profile) => {
        if (!cancelled) {
          setUser(profile);
        }
      })
      .catch(() => {
        if (!cancelled) {
          client.setTokens(null);
          setUser(null);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoading(false);
        }
      });

    return () => {
      cancelled = true;
      client.setOnAuthFailure(null);
    };
  }, [client]);

  const login = useCallback(
    async (credentials: LoginRequest): Promise<UserPublic> => {
      const session = await client.login(credentials);
      setUser(session.user);
      return session.user;
    },
    [client],
  );

  const logout = useCallback(async (): Promise<void> => {
    try {
      await client.logout();
    } finally {
      setUser(null);
    }
  }, [client]);

  const hasRole = useCallback(
    (required: UserRole): boolean => (user !== null ? hasRequiredRole(user.role, required) : false),
    [user],
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      isAuthenticated: user !== null,
      isLoading,
      api: client,
      login,
      logout,
      hasRole,
    }),
    [user, isLoading, client, login, logout, hasRole],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (ctx === null) {
    throw new Error('useAuth must be used inside an AuthProvider');
  }
  return ctx;
}
