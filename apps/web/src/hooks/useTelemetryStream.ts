import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ApiClientError,
  buildTelemetryWsUrl,
  type AggregatedProjectTelemetryDto,
  type ApiClient,
} from '../lib/api-client.js';

export const MAX_TELEMETRY_HISTORY_POINTS = 60;
const BASE_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 10_000;

export type TelemetryStreamStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

export interface TelemetryStreamResult {
  readonly status: TelemetryStreamStatus;
  readonly latest: AggregatedProjectTelemetryDto | null;
  readonly history: readonly AggregatedProjectTelemetryDto[];
  readonly lastUpdatedAt: string | null;
  readonly reconnectNow: () => void;
}

interface TelemetryWsMessage {
  readonly type: string;
  readonly timestamp?: string;
  readonly projects?: readonly AggregatedProjectTelemetryDto[];
}

function parseSnapshotMessage(
  rawData: unknown,
  projectSlug: string,
): AggregatedProjectTelemetryDto | null {
  if (typeof rawData !== 'string') {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const message = parsed as TelemetryWsMessage;
  if (message.type !== 'TELEMETRY_SNAPSHOT' || !Array.isArray(message.projects)) {
    return null;
  }
  const projects = message.projects as readonly AggregatedProjectTelemetryDto[];
  return projects.find((item) => item.projectSlug === projectSlug) ?? projects[0] ?? null;
}

export function useTelemetryStream(
  api: ApiClient,
  projectSlug: string | undefined,
  options: { readonly maxHistoryPoints?: number } = {},
): TelemetryStreamResult {
  const maxPoints = options.maxHistoryPoints ?? MAX_TELEMETRY_HISTORY_POINTS;
  const [status, setStatus] = useState<TelemetryStreamStatus>('disconnected');
  const [history, setHistory] = useState<readonly AggregatedProjectTelemetryDto[]>([]);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<string | null>(null);
  const [reconnectToken, setReconnectToken] = useState(0);

  const attemptRef = useRef(0);
  const reconnectTimerRef = useRef<number | undefined>(undefined);
  const socketRef = useRef<WebSocket | null>(null);

  const reconnectNow = useCallback((): void => {
    attemptRef.current = 0;
    setReconnectToken((prev) => prev + 1);
  }, []);

  useEffect(() => {
    setHistory([]);
    setLastUpdatedAt(null);
    attemptRef.current = 0;

    if (projectSlug === undefined || projectSlug.trim() === '' || api.getTokens() === null) {
      setStatus('disconnected');
      return;
    }

    let disposed = false;
    const isDisposed = (): boolean => disposed;

    const clearReconnectTimer = (): void => {
      if (reconnectTimerRef.current !== undefined) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = undefined;
      }
    };

    const scheduleReconnect = (): void => {
      if (isDisposed()) {
        return;
      }
      if (api.getTokens() === null) {
        setStatus('disconnected');
        return;
      }
      clearReconnectTimer();
      const delayMs = Math.min(
        BASE_RECONNECT_DELAY_MS * 2 ** attemptRef.current,
        MAX_RECONNECT_DELAY_MS,
      );
      attemptRef.current += 1;
      setStatus('reconnecting');
      reconnectTimerRef.current = window.setTimeout(() => {
        void connect();
      }, delayMs);
    };

    const resolveWsUrl = async (): Promise<string | null> => {
      const freshAccessToken = api.getTokens()?.accessToken;
      if (freshAccessToken === undefined) {
        return null;
      }
      try {
        const { ticket } = await api.issueWsTicket();
        return buildTelemetryWsUrl({ ticket, projectSlug });
      } catch (error: unknown) {
        // Stop reconnecting if auth expired and refresh cleared tokens.
        if (
          api.getTokens() === null ||
          (error instanceof ApiClientError && error.statusCode === 401)
        ) {
          return null;
        }
        // Only fall back to legacy JWT query auth when server does not implement /ws-ticket (404).
        if (error instanceof ApiClientError && error.statusCode === 404) {
          const fallbackToken = api.getTokens()?.accessToken;
          return fallbackToken !== undefined
            ? buildTelemetryWsUrl({ token: fallbackToken, projectSlug })
            : null;
        }
        throw error;
      }
    };

    const connect = async (): Promise<void> => {
      if (isDisposed()) {
        return;
      }
      clearReconnectTimer();
      setStatus(attemptRef.current === 0 ? 'connecting' : 'reconnecting');

      let url: string | null;
      try {
        url = await resolveWsUrl();
      } catch {
        scheduleReconnect();
        return;
      }

      if (isDisposed()) {
        return;
      }
      if (url === null) {
        setStatus('disconnected');
        return;
      }

      const ws = new WebSocket(url);
      socketRef.current = ws;

      ws.addEventListener('open', () => {
        if (disposed) {
          ws.close();
          return;
        }
        attemptRef.current = 0;
        setStatus('connected');
      });

      ws.addEventListener('message', (event: MessageEvent) => {
        if (disposed) {
          return;
        }
        const snapshot = parseSnapshotMessage(event.data, projectSlug);
        if (snapshot === null) {
          return;
        }
        setLastUpdatedAt(snapshot.timestamp);
        setHistory((prev) => {
          const next = [...prev, snapshot];
          return next.length > maxPoints ? next.slice(next.length - maxPoints) : next;
        });
      });

      ws.addEventListener('close', () => {
        if (socketRef.current === ws) {
          socketRef.current = null;
        }
        scheduleReconnect();
      });

      ws.addEventListener('error', () => {
        // 'close' event drives reconnection; keep error handler non-throwing.
      });
    };

    void connect();

    return () => {
      disposed = true;
      clearReconnectTimer();
      if (socketRef.current !== null) {
        socketRef.current.close();
        socketRef.current = null;
      }
    };
  }, [api, projectSlug, maxPoints, reconnectToken]);

  const latest = history.length > 0 ? (history[history.length - 1] ?? null) : null;

  return {
    status,
    latest,
    history,
    lastUpdatedAt,
    reconnectNow,
  };
}
