import { envSchema } from '@canaryforge/shared';
import pino from 'pino';
import { z } from 'zod';
import { createProxyServer } from './proxy-server.js';
import {
  createRedisRouteSync,
  PROXY_ROUTE_EVENTS_CHANNEL,
  PROXY_ROUTES_HASH_KEY,
  type RedisRouteSyncInstance,
} from './redis-sync.js';
import { createRoutingTable } from './routing-table.js';
import {
  createProxyTelemetryPublisher,
  PROXY_TELEMETRY_HASH_KEY,
  PROXY_TELEMETRY_UPDATES_CHANNEL,
  type ProxyTelemetryPublisherInstance,
} from './telemetry/redis-publisher.js';
import { createSlidingWindowMetrics } from './telemetry/sliding-window.js';

const proxyEnvSchema = z.object({
  NODE_ENV: envSchema.shape.NODE_ENV,
  LOG_LEVEL: envSchema.shape.LOG_LEVEL,
  PROXY_HOST: envSchema.shape.PROXY_HOST,
  PROXY_PORT: envSchema.shape.PROXY_PORT,
  REDIS_URL: envSchema.shape.REDIS_URL.optional(),
  REDIS_PASSWORD: envSchema.shape.REDIS_PASSWORD,
  PROXY_ROUTES_HASH_KEY: z.string().trim().min(1).default(PROXY_ROUTES_HASH_KEY),
  PROXY_ROUTE_EVENTS_CHANNEL: z.string().trim().min(1).default(PROXY_ROUTE_EVENTS_CHANNEL),
  PROXY_TELEMETRY_HASH_KEY: z.string().trim().min(1).default(PROXY_TELEMETRY_HASH_KEY),
  PROXY_TELEMETRY_UPDATES_CHANNEL: z
    .string()
    .trim()
    .min(1)
    .default(PROXY_TELEMETRY_UPDATES_CHANNEL),
  PROXY_UPSTREAM_TIMEOUT_MS: z.coerce.number().int().min(100).max(300_000).default(30_000),
  PROXY_SHUTDOWN_DRAIN_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(10_000),
});

async function main(): Promise<void> {
  const env = proxyEnvSchema.parse(process.env);
  const logger = pino({
    level: env.LOG_LEVEL,
    base: { service: 'canaryforge-proxy', env: env.NODE_ENV },
  });

  const routingTable = createRoutingTable();
  const telemetry = createSlidingWindowMetrics();
  let routeSync: RedisRouteSyncInstance | undefined;
  let telemetryPublisher: ProxyTelemetryPublisherInstance | undefined;

  if (env.REDIS_URL !== undefined) {
    routeSync = createRedisRouteSync({
      redisUrl: env.REDIS_URL,
      ...(env.REDIS_PASSWORD !== undefined ? { redisPassword: env.REDIS_PASSWORD } : {}),
      routingTable,
      logger,
      routesHashKey: env.PROXY_ROUTES_HASH_KEY,
      eventsChannel: env.PROXY_ROUTE_EVENTS_CHANNEL,
      onRouteRemoved: (projectSlug) => {
        telemetry.removeProject(projectSlug);
      },
    });
    const bootstrapResult = await routeSync.start();
    if (!bootstrapResult.ok) {
      logger.warn(
        { error: bootstrapResult.error },
        'Starting proxy in stale fallback mode until Redis becomes reachable',
      );
    }

    telemetryPublisher = createProxyTelemetryPublisher({
      redisUrl: env.REDIS_URL,
      ...(env.REDIS_PASSWORD !== undefined ? { redisPassword: env.REDIS_PASSWORD } : {}),
      collector: telemetry,
      routingTable,
      logger,
      hashKey: env.PROXY_TELEMETRY_HASH_KEY,
      updatesChannel: env.PROXY_TELEMETRY_UPDATES_CHANNEL,
    });
    await telemetryPublisher.start();
  } else {
    logger.warn('REDIS_URL is not set; starting proxy without Redis hot-reload or telemetry sync');
  }

  const proxy = createProxyServer({
    routingTable,
    telemetry,
    logger,
    upstreamTimeoutMs: env.PROXY_UPSTREAM_TIMEOUT_MS,
    shutdownDrainTimeoutMs: env.PROXY_SHUTDOWN_DRAIN_TIMEOUT_MS,
    ...(routeSync !== undefined ? { routeSync } : {}),
  });

  const address = await proxy.listen(env.PROXY_PORT, env.PROXY_HOST);
  logger.info(
    {
      host: address.host,
      port: address.port,
      url: address.url,
      routesCount: routingTable.size,
      redisSyncEnabled: routeSync !== undefined,
    },
    'CanaryForge edge proxy listening',
  );

  let exiting = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (exiting) {
      return;
    }
    exiting = true;
    logger.info({ signal }, 'Shutting down CanaryForge edge proxy gracefully');
    void (async () => {
      try {
        await proxy.close();
        if (telemetryPublisher !== undefined) {
          await telemetryPublisher.stop();
        }
        if (routeSync !== undefined) {
          await routeSync.close();
        }
        logger.info('CanaryForge edge proxy shutdown complete');
        process.exitCode = 0;
      } catch (error: unknown) {
        logger.error({ err: error }, 'Error during proxy shutdown');
        process.exitCode = 1;
      }
    })();
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

void main().catch((error: unknown) => {
  const logger = pino({ level: 'error', base: { service: 'canaryforge-proxy' } });
  logger.fatal({ err: error }, 'Failed to start CanaryForge edge proxy');
  process.exitCode = 1;
});
