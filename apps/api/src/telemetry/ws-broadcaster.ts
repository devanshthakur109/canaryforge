import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Redis } from 'ioredis';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { z } from 'zod';
import { hashTokenSha256, type JwtService } from '../auth/jwt.js';
import { WS_TICKET_KEY_PREFIX } from '../auth/routes.js';
import type { AggregatedProjectTelemetry, TelemetryAggregatorInstance } from './aggregator.js';

export const TELEMETRY_WS_PATH = '/ws/telemetry';
export const DEFAULT_BROADCAST_INTERVAL_MS = 1_000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
export const MAX_WS_BUFFERED_BYTES = 1_048_576;

const wsSubscribeMessageSchema = z.object({
  type: z.literal('SUBSCRIBE'),
  projectSlug: z.string().trim().min(1).max(63).optional(),
});

export interface TelemetryWsSnapshotMessage {
  readonly type: 'TELEMETRY_SNAPSHOT';
  readonly timestamp: string;
  readonly projects: readonly AggregatedProjectTelemetry[];
}

export interface TelemetryWsLogger {
  readonly warn?: (obj: Record<string, unknown>, msg: string) => void;
  readonly debug?: (obj: Record<string, unknown>, msg: string) => void;
}

export interface TelemetryWsBroadcasterOptions {
  readonly httpServer: HttpServer;
  readonly aggregator: TelemetryAggregatorInstance;
  readonly jwtService: Pick<JwtService, 'verifyAccessToken'>;
  readonly redis?: Redis;
  readonly path?: string;
  readonly broadcastIntervalMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly maxBufferedBytes?: number;
  readonly logger?: TelemetryWsLogger;
}

export interface TelemetryWsBroadcasterInstance {
  readonly getConnectedClientCount: () => number;
  readonly broadcastNow: () => Promise<void>;
  readonly close: () => Promise<void>;
}

interface ClientState {
  readonly socket: WebSocket;
  projectSlug: string | undefined;
  isAlive: boolean;
}

function parseRequestUrl(req: IncomingMessage): URL | null {
  try {
    return new URL(req.url ?? '/', 'http://localhost');
  } catch {
    return null;
  }
}

const wsTicketPayloadSchema = z.object({
  userId: z.string().min(1),
  email: z.string().min(1),
  role: z.string().min(1),
});

function extractUpgradeTicket(url: URL): string | undefined {
  const ticket = url.searchParams.get('ticket')?.trim();
  return ticket !== undefined && ticket.length > 0 ? ticket : undefined;
}

function extractUpgradeToken(req: IncomingMessage, url: URL): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string') {
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (match?.[1] !== undefined && match[1].length > 0) {
      return match[1];
    }
  }
  const queryToken = url.searchParams.get('token')?.trim();
  if (queryToken !== undefined && queryToken.length > 0) {
    return queryToken;
  }
  return undefined;
}

function rejectUpgrade(
  socket: Duplex,
  statusCode: number,
  reasonText: string,
  message: string,
): void {
  if (socket.destroyed) {
    return;
  }
  const payload = JSON.stringify({
    error: {
      code: statusCode === 401 ? 'UNAUTHORIZED' : 'SERVICE_UNAVAILABLE',
      message,
      timestamp: new Date().toISOString(),
    },
  });
  const response = [
    `HTTP/1.1 ${String(statusCode)} ${reasonText}`,
    'Content-Type: application/json; charset=utf-8',
    `Content-Length: ${String(Buffer.byteLength(payload))}`,
    'Connection: close',
    '',
    payload,
  ].join('\r\n');

  socket.once('error', () => {
    socket.destroy();
  });
  socket.write(response, () => {
    socket.destroy();
  });
}

function rawDataToText(data: RawData): string {
  if (typeof data === 'string') {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString('utf8');
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString('utf8');
  }
  return Buffer.from(data).toString('utf8');
}

export function attachTelemetryWsBroadcaster(
  options: TelemetryWsBroadcasterOptions,
): TelemetryWsBroadcasterInstance {
  const { httpServer, aggregator, jwtService, redis, logger } = options;
  const wsPath = options.path ?? TELEMETRY_WS_PATH;
  const broadcastIntervalMs = options.broadcastIntervalMs ?? DEFAULT_BROADCAST_INTERVAL_MS;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const maxBufferedBytes = options.maxBufferedBytes ?? MAX_WS_BUFFERED_BYTES;

  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<ClientState>();

  let closing = false;
  const isClosing = (): boolean => closing;
  let broadcasting = false;
  let inFlightBroadcast: Promise<void> | null = null;
  let closePromise: Promise<void> | undefined;

  const removeClient = (client: ClientState): void => {
    clients.delete(client);
  };

  const broadcastNow = async (): Promise<void> => {
    if (isClosing() || broadcasting || clients.size === 0) {
      return;
    }

    broadcasting = true;
    const work = (async (): Promise<void> => {
      try {
        const allProjects = await aggregator.getAllProjectsTelemetry();
        if (isClosing() || clients.size === 0) {
          return;
        }

        const timestamp = new Date().toISOString();
        let cachedAllPayload: string | undefined;

        for (const client of clients) {
          if (client.socket.readyState !== WebSocket.OPEN) {
            continue;
          }
          if (client.socket.bufferedAmount > maxBufferedBytes) {
            logger?.debug?.(
              { bufferedAmount: client.socket.bufferedAmount },
              'Skipping slow telemetry WebSocket client due to backpressure',
            );
            continue;
          }

          let payload: string;
          if (client.projectSlug === undefined) {
            cachedAllPayload ??= JSON.stringify({
              type: 'TELEMETRY_SNAPSHOT',
              timestamp,
              projects: allProjects,
            } satisfies TelemetryWsSnapshotMessage);
            payload = cachedAllPayload;
          } else {
            const slug = client.projectSlug;
            payload = JSON.stringify({
              type: 'TELEMETRY_SNAPSHOT',
              timestamp,
              projects: allProjects.filter((project) => project.projectSlug === slug),
            } satisfies TelemetryWsSnapshotMessage);
          }

          try {
            client.socket.send(payload);
          } catch (error: unknown) {
            logger?.debug?.(
              { error: error instanceof Error ? error.message : 'WS send error' },
              'Failed to send telemetry snapshot to WebSocket client',
            );
          }
        }
      } catch (error: unknown) {
        if (!isClosing()) {
          logger?.warn?.(
            { error: error instanceof Error ? error.message : 'WS broadcast error' },
            'Telemetry WebSocket broadcast tick failed',
          );
        }
      } finally {
        broadcasting = false;
      }
    })();

    inFlightBroadcast = work;
    try {
      await work;
    } finally {
      if (inFlightBroadcast === work) {
        inFlightBroadcast = null;
      }
    }
  };

  const runHeartbeat = (): void => {
    if (isClosing() || clients.size === 0) {
      return;
    }
    for (const client of Array.from(clients)) {
      if (!client.isAlive) {
        removeClient(client);
        client.socket.terminate();
        continue;
      }
      client.isAlive = false;
      if (client.socket.readyState === WebSocket.OPEN) {
        try {
          client.socket.ping();
        } catch {
          removeClient(client);
          client.socket.terminate();
        }
      }
    }
  };

  const broadcastTimer = setInterval(() => {
    void broadcastNow();
  }, broadcastIntervalMs);
  broadcastTimer.unref();

  const heartbeatTimer = setInterval(runHeartbeat, heartbeatIntervalMs);
  heartbeatTimer.unref();

  const onConnection = (ws: WebSocket, initialProjectSlug: string | undefined): void => {
    const client: ClientState = {
      socket: ws,
      projectSlug: initialProjectSlug,
      isAlive: true,
    };
    clients.add(client);

    ws.on('pong', () => {
      client.isAlive = true;
    });

    ws.on('message', (data: RawData) => {
      let decoded: unknown;
      try {
        decoded = JSON.parse(rawDataToText(data));
      } catch {
        return;
      }
      const parsed = wsSubscribeMessageSchema.safeParse(decoded);
      if (!parsed.success) {
        return;
      }
      client.projectSlug = parsed.data.projectSlug;
    });

    ws.on('close', () => {
      removeClient(client);
    });

    ws.on('error', () => {
      removeClient(client);
    });
  };

  const handleUpgrade = async (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> => {
    const url = parseRequestUrl(req);
    if (url?.pathname !== wsPath) {
      return;
    }

    if (isClosing()) {
      rejectUpgrade(socket, 503, 'Service Unavailable', 'Telemetry WebSocket is shutting down');
      return;
    }

    const ticket = extractUpgradeTicket(url);
    if (ticket !== undefined) {
      if (redis === undefined) {
        rejectUpgrade(
          socket,
          401,
          'Unauthorized',
          'WebSocket ticket authentication is not configured',
        );
        return;
      }
      try {
        const key = `${WS_TICKET_KEY_PREFIX}${hashTokenSha256(ticket)}`;
        const rawPayload = await redis.getdel(key);
        if (rawPayload === null) {
          rejectUpgrade(
            socket,
            401,
            'Unauthorized',
            'Invalid, expired, or already-used WebSocket ticket',
          );
          return;
        }
        const parsed = wsTicketPayloadSchema.safeParse(JSON.parse(rawPayload));
        if (!parsed.success) {
          rejectUpgrade(socket, 401, 'Unauthorized', 'Invalid WebSocket ticket payload');
          return;
        }
      } catch {
        rejectUpgrade(socket, 401, 'Unauthorized', 'Failed to validate WebSocket ticket');
        return;
      }
    } else {
      const token = extractUpgradeToken(req, url);
      if (token === undefined) {
        rejectUpgrade(socket, 401, 'Unauthorized', 'Missing Bearer token for telemetry WebSocket');
        return;
      }

      try {
        await jwtService.verifyAccessToken(token);
      } catch {
        rejectUpgrade(socket, 401, 'Unauthorized', 'Invalid or expired access token');
        return;
      }
    }

    if (socket.destroyed || isClosing()) {
      if (!socket.destroyed) {
        rejectUpgrade(socket, 503, 'Service Unavailable', 'Telemetry WebSocket is shutting down');
      }
      return;
    }

    const projectParam = url.searchParams.get('project')?.trim();
    const initialProjectSlug =
      projectParam !== undefined && projectParam.length > 0 ? projectParam : undefined;

    wss.handleUpgrade(req, socket, head, (ws) => {
      onConnection(ws, initialProjectSlug);
    });
  };

  const onUpgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    void handleUpgrade(req, socket, head).catch((error: unknown) => {
      logger?.warn?.(
        { error: error instanceof Error ? error.message : 'Upgrade error' },
        'Unhandled error during telemetry WebSocket upgrade',
      );
      rejectUpgrade(socket, 503, 'Service Unavailable', 'Unable to establish telemetry WebSocket');
    });
  };

  httpServer.on('upgrade', onUpgradeListener);

  const close = (): Promise<void> => {
    if (closePromise !== undefined) {
      return closePromise;
    }
    closing = true;
    httpServer.off('upgrade', onUpgradeListener);
    clearInterval(broadcastTimer);
    clearInterval(heartbeatTimer);

    for (const client of Array.from(clients)) {
      client.socket.terminate();
    }
    clients.clear();

    closePromise = (async () => {
      if (inFlightBroadcast !== null) {
        await inFlightBroadcast.catch(() => undefined);
      }
      await new Promise<void>((resolve) => {
        wss.close(() => {
          resolve();
        });
      });
    })();

    return closePromise;
  };

  return {
    getConnectedClientCount: () => clients.size,
    broadcastNow,
    close,
  };
}
