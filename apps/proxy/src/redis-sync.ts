import { isoDateTimeSchema, proxyRoutingConfigSchema, slugSchema } from '@canaryforge/shared';
import { Redis } from 'ioredis';
import pino, { type Logger } from 'pino';
import { z } from 'zod';
import {
  fromProxyRoutingConfig,
  RoutingTableValidationError,
  validateProjectRoute,
  type ProjectRouteInput,
  type RoutingTable,
} from './routing-table.js';

export const PROXY_ROUTES_HASH_KEY = 'canaryforge:proxy:routes';
export const PROXY_ROUTE_EVENTS_CHANNEL = 'canaryforge:proxy:route-events';

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 3_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 2_000;
const QUIT_TIMEOUT_MS = 2_000;

export const proxyRouteEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('UPSERT'),
    projectSlug: slugSchema,
    timestamp: isoDateTimeSchema,
  }),
  z.object({
    type: z.literal('REMOVE'),
    projectSlug: slugSchema,
    timestamp: isoDateTimeSchema,
  }),
  z.object({
    type: z.literal('SYNC_ALL'),
    projectSlug: slugSchema.optional(),
    timestamp: isoDateTimeSchema,
  }),
]);

export type ProxyRouteEvent = z.infer<typeof proxyRouteEventSchema>;

export interface RouteSyncStatus {
  readonly connected: boolean;
  readonly stale: boolean;
  readonly lastSyncAt: string | null;
  readonly routeCount: number;
  readonly lastError: string | null;
}

export interface RouteSyncStatusProvider {
  readonly getStatus: () => RouteSyncStatus;
}

export interface BootstrapResult {
  readonly ok: boolean;
  readonly loadedCount: number;
  readonly skippedCount: number;
  readonly error?: string;
}

export interface RedisRouteSyncOptions {
  readonly redisUrl: string;
  readonly redisPassword?: string;
  readonly routingTable: RoutingTable;
  readonly logger?: Logger;
  readonly routesHashKey?: string;
  readonly eventsChannel?: string;
  readonly connectTimeoutMs?: number;
  readonly commandTimeoutMs?: number;
  readonly maxRetryDelayMs?: number;
  readonly onRouteRemoved?: (projectSlug: string) => void;
}

export interface RedisRouteSyncInstance extends RouteSyncStatusProvider {
  readonly start: () => Promise<BootstrapResult>;
  readonly bootstrap: () => Promise<BootstrapResult>;
  readonly close: () => Promise<void>;
}

function createDefaultLogger(): Logger {
  return pino({
    level: process.env['NODE_ENV'] === 'test' ? 'silent' : (process.env['LOG_LEVEL'] ?? 'info'),
    base: { service: 'canaryforge-proxy-sync' },
  });
}

function parseRouteEntry(
  fieldSlug: string,
  rawJson: string,
  logger: Logger,
): ProjectRouteInput | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawJson);
  } catch (error: unknown) {
    logger.warn(
      { err: error, projectSlug: fieldSlug },
      'Skipping corrupt JSON entry in proxy routes hash',
    );
    return null;
  }

  const parsedConfig = proxyRoutingConfigSchema.safeParse(decoded);
  if (!parsedConfig.success) {
    logger.warn(
      { projectSlug: fieldSlug, issues: parsedConfig.error.issues.map((i) => i.message) },
      'Skipping invalid ProxyRoutingConfig entry in proxy routes hash',
    );
    return null;
  }

  if (parsedConfig.data.projectSlug !== fieldSlug) {
    logger.warn(
      { fieldSlug, configSlug: parsedConfig.data.projectSlug },
      'Skipping proxy route entry with mismatched hash field key',
    );
    return null;
  }

  const routeInput = fromProxyRoutingConfig(parsedConfig.data);
  try {
    validateProjectRoute(routeInput);
    return routeInput;
  } catch (error: unknown) {
    if (error instanceof RoutingTableValidationError) {
      logger.warn(
        { projectSlug: fieldSlug, issues: error.issues },
        'Skipping proxy route entry failing routing table validation',
      );
      return null;
    }
    throw error;
  }
}

async function safeQuitRedis(client: Redis): Promise<void> {
  if (client.status === 'end') {
    return;
  }
  if (client.status !== 'ready' && client.status !== 'connecting') {
    client.disconnect();
    return;
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      client.quit(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Redis quit timed out'));
        }, QUIT_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } catch {
    client.disconnect();
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function createRedisRouteSync(options: RedisRouteSyncOptions): RedisRouteSyncInstance {
  const logger = options.logger ?? createDefaultLogger();
  const routesHashKey = options.routesHashKey ?? PROXY_ROUTES_HASH_KEY;
  const eventsChannel = options.eventsChannel ?? PROXY_ROUTE_EVENTS_CHANNEL;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
  const { routingTable, onRouteRemoved } = options;

  const commandClient = new Redis(options.redisUrl, {
    lazyConnect: true,
    connectTimeout: connectTimeoutMs,
    commandTimeout: commandTimeoutMs,
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    retryStrategy: (attempt: number): number => Math.min(attempt * 150, maxRetryDelayMs),
    ...(options.redisPassword !== undefined && options.redisPassword.length > 0
      ? { password: options.redisPassword }
      : {}),
  });

  // Dedicated Pub/Sub connection so subscriber mode never blocks command operations
  const subscriberClient = commandClient.duplicate({ lazyConnect: true });

  let started = false;
  let closing = false;
  const isClosing = (): boolean => closing;
  let commandConnected = false;
  let subscriberConnected = false;
  let hydrated = false;
  let lastSyncAt: string | null = null;
  let lastError: string | null = null;
  let activeHydration: Promise<BootstrapResult> | null = null;
  let pendingRehydrate = false;
  let closePromise: Promise<void> | undefined;

  const getStatus = (): RouteSyncStatus => {
    const connected = commandConnected && subscriberConnected;
    return {
      connected,
      stale: !connected || !hydrated,
      lastSyncAt,
      routeCount: routingTable.size,
      lastError,
    };
  };

  const runBootstrap = async (): Promise<BootstrapResult> => {
    try {
      const rawEntries = await commandClient.hgetall(routesHashKey);
      const validRoutes: ProjectRouteInput[] = [];
      let skippedCount = 0;

      for (const [fieldSlug, rawJson] of Object.entries(rawEntries)) {
        const parsed = parseRouteEntry(fieldSlug, rawJson, logger);
        if (parsed === null) {
          skippedCount += 1;
          continue;
        }
        validRoutes.push(parsed);
      }

      routingTable.replaceAllRoutes(validRoutes);
      hydrated = true;
      lastSyncAt = new Date().toISOString();
      lastError = null;
      logger.info(
        { loadedCount: validRoutes.length, skippedCount, routesHashKey },
        'Hydrated proxy routing table from Redis snapshot',
      );
      return {
        ok: true,
        loadedCount: validRoutes.length,
        skippedCount,
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown Redis bootstrap error';
      lastError = message;
      logger.warn(
        { err: error, cachedRoutes: routingTable.size },
        'Failed to hydrate proxy routing table from Redis; keeping cached snapshot',
      );
      return {
        ok: false,
        loadedCount: 0,
        skippedCount: 0,
        error: message,
      };
    }
  };

  const bootstrap = async (): Promise<BootstrapResult> => {
    if (closing) {
      return { ok: false, loadedCount: 0, skippedCount: 0, error: 'Route sync is closing' };
    }
    if (activeHydration !== null) {
      pendingRehydrate = true;
      return activeHydration;
    }

    const execution = (async (): Promise<BootstrapResult> => {
      let result = await runBootstrap();
      while (pendingRehydrate && !isClosing()) {
        pendingRehydrate = false;
        result = await runBootstrap();
      }
      return result;
    })();

    activeHydration = execution;
    try {
      return await execution;
    } finally {
      if (activeHydration === execution) {
        activeHydration = null;
      }
    }
  };

  const handleUpsert = async (projectSlug: string): Promise<void> => {
    try {
      const rawJson = await commandClient.hget(routesHashKey, projectSlug);
      if (rawJson === null) {
        routingTable.removeProjectRoute(projectSlug);
        onRouteRemoved?.(projectSlug);
        lastSyncAt = new Date().toISOString();
        lastError = null;
        return;
      }

      const routeInput = parseRouteEntry(projectSlug, rawJson, logger);
      if (routeInput === null) {
        return;
      }

      routingTable.setProjectRoute(routeInput);
      lastSyncAt = new Date().toISOString();
      lastError = null;
    } catch (error: unknown) {
      lastError = error instanceof Error ? error.message : 'Unknown Redis UPSERT sync error';
      logger.warn(
        { err: error, projectSlug },
        'Failed to process route UPSERT event; retaining cached route',
      );
    }
  };

  const handleMessage = async (channel: string, rawMessage: string): Promise<void> => {
    if (channel !== eventsChannel || closing) {
      return;
    }

    let decoded: unknown;
    try {
      decoded = JSON.parse(rawMessage);
    } catch (error: unknown) {
      logger.warn({ err: error, channel }, 'Ignoring non-JSON proxy route event');
      return;
    }

    const parsedEvent = proxyRouteEventSchema.safeParse(decoded);
    if (!parsedEvent.success) {
      logger.warn(
        { channel, issues: parsedEvent.error.issues.map((i) => i.message) },
        'Ignoring malformed proxy route event',
      );
      return;
    }

    const event = parsedEvent.data;
    if (event.type === 'UPSERT') {
      await handleUpsert(event.projectSlug);
    } else if (event.type === 'REMOVE') {
      routingTable.removeProjectRoute(event.projectSlug);
      onRouteRemoved?.(event.projectSlug);
      lastSyncAt = new Date().toISOString();
      lastError = null;
    } else {
      await bootstrap();
    }
  };

  const scheduleRehydrate = (reason: string): void => {
    if (!started || closing || !commandConnected) {
      return;
    }
    void bootstrap().catch((error: unknown) => {
      logger.warn({ err: error, reason }, 'Background route rehydration failed');
    });
  };

  commandClient.on('ready', () => {
    commandConnected = true;
    lastError = null;
    scheduleRehydrate('command_ready');
  });
  commandClient.on('close', () => {
    commandConnected = false;
  });
  commandClient.on('end', () => {
    commandConnected = false;
  });
  commandClient.on('reconnecting', () => {
    commandConnected = false;
  });
  commandClient.on('error', (error: Error) => {
    commandConnected = false;
    lastError = error.message;
    if (!closing) {
      logger.warn({ err: error }, 'Proxy Redis command client error');
    }
  });

  subscriberClient.on('ready', () => {
    subscriberConnected = true;
    scheduleRehydrate('subscriber_ready');
  });
  subscriberClient.on('close', () => {
    subscriberConnected = false;
  });
  subscriberClient.on('end', () => {
    subscriberConnected = false;
  });
  subscriberClient.on('reconnecting', () => {
    subscriberConnected = false;
  });
  subscriberClient.on('error', (error: Error) => {
    subscriberConnected = false;
    lastError = error.message;
    if (!closing) {
      logger.warn({ err: error }, 'Proxy Redis subscriber client error');
    }
  });
  subscriberClient.on('message', (channel: string, message: string) => {
    void handleMessage(channel, message).catch((error: unknown) => {
      logger.warn({ err: error, channel }, 'Unhandled error while processing proxy route event');
    });
  });

  const start = async (): Promise<BootstrapResult> => {
    started = true;
    try {
      await Promise.all([
        commandClient.status === 'wait' ? commandClient.connect() : Promise.resolve(),
        subscriberClient.status === 'wait' ? subscriberClient.connect() : Promise.resolve(),
      ]);
      // Subscribe before HGETALL so updates published during bootstrap are never missed
      await subscriberClient.subscribe(eventsChannel);
      commandConnected = commandClient.status === 'ready';
      subscriberConnected = subscriberClient.status === 'ready';
      return await bootstrap();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown Redis start error';
      lastError = message;
      logger.warn(
        { err: error, cachedRoutes: routingTable.size },
        'Redis unavailable during proxy route sync startup; serving cached snapshot',
      );
      return {
        ok: false,
        loadedCount: 0,
        skippedCount: 0,
        error: message,
      };
    }
  };

  const close = (): Promise<void> => {
    if (closePromise !== undefined) {
      return closePromise;
    }
    closing = true;
    closePromise = (async () => {
      if (subscriberClient.status === 'ready') {
        try {
          await subscriberClient.unsubscribe(eventsChannel);
        } catch (error: unknown) {
          logger.debug({ err: error }, 'Failed to unsubscribe proxy Redis route events cleanly');
        }
      }
      await Promise.all([safeQuitRedis(subscriberClient), safeQuitRedis(commandClient)]);
      commandConnected = false;
      subscriberConnected = false;
    })();
    return closePromise;
  };

  return {
    start,
    bootstrap,
    getStatus,
    close,
  };
}
