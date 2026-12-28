import {
  isoDateTimeSchema,
  proxyRoutingConfigSchema,
  slugSchema,
  type ProxyRoutingConfig,
} from '@canaryforge/shared';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { getPrismaClient, ReleaseStatus, ReleaseTrack, type PrismaClient } from '../db/prisma.js';
import { connectRedis, getRedisClient } from '../db/redis.js';

export const PROXY_ROUTES_HASH_KEY = 'canaryforge:proxy:routes';
export const PROXY_ROUTE_EVENTS_CHANNEL = 'canaryforge:proxy:route-events';

const RUNNABLE_RELEASE_STATUSES: readonly ReleaseStatus[] = [
  ReleaseStatus.HEALTHY,
  ReleaseStatus.CANARY,
  ReleaseStatus.PROMOTED,
];

const DEFAULT_UPSTREAM_HOST = '127.0.0.1';
const DEFAULT_FORCE_HEADER_NAME = 'X-Canary-Force';
const DEFAULT_STICKY_TTL_SECONDS = 3600;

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

export interface ProxySyncLogger {
  readonly info?: (obj: Record<string, unknown>, msg: string) => void;
  readonly warn?: (obj: Record<string, unknown>, msg: string) => void;
  readonly error?: (obj: Record<string, unknown>, msg: string) => void;
}

export interface ProxySyncDependencies {
  readonly prisma?: PrismaClient;
  readonly redis?: Redis;
  readonly logger?: ProxySyncLogger;
  readonly upstreamHost?: string;
}

export type ProxySyncResult =
  | {
      readonly ok: true;
      readonly action: 'UPSERT';
      readonly projectSlug: string;
      readonly config: ProxyRoutingConfig;
    }
  | {
      readonly ok: true;
      readonly action: 'REMOVE';
      readonly projectSlug: string;
      readonly reason: 'no_active_v1_target' | 'explicit_remove';
    }
  | {
      readonly ok: false;
      readonly action: 'NOT_FOUND' | 'ERROR';
      readonly projectId?: string;
      readonly projectSlug?: string;
      readonly error: string;
    };

interface ReleaseCandidate {
  readonly id: string;
  readonly version: string;
  readonly track: ReleaseTrack;
  readonly status: ReleaseStatus;
  readonly hostPort: number | null;
  readonly internalUrl: string | null;
}

function isRunnableRelease(release: ReleaseCandidate | null): release is ReleaseCandidate {
  if (release === null) {
    return false;
  }
  return (
    RUNNABLE_RELEASE_STATUSES.includes(release.status) &&
    (release.hostPort !== null || release.internalUrl !== null)
  );
}

function resolveTargetUrl(release: ReleaseCandidate, upstreamHost: string): string | null {
  if (release.hostPort !== null) {
    return `http://${upstreamHost}:${String(release.hostPort)}`;
  }
  return release.internalUrl;
}

function resolveRedisClient(deps?: ProxySyncDependencies): Redis {
  if (deps?.redis !== undefined) {
    return deps.redis;
  }
  const redisUrl = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
  const password = process.env['REDIS_PASSWORD'];
  return getRedisClient({
    redisUrl,
    ...(password !== undefined && password !== '' ? { password } : {}),
  });
}

async function ensureRedisConnected(redis: Redis): Promise<void> {
  if (redis.status === 'wait') {
    await connectRedis(redis);
  }
}

function logError(
  logger: ProxySyncLogger | undefined,
  context: Record<string, unknown>,
  message: string,
): void {
  if (logger?.error !== undefined) {
    logger.error(context, message);
    return;
  }
  process.stderr.write(`${message}: ${JSON.stringify(context)}\n`);
}

function logInfo(
  logger: ProxySyncLogger | undefined,
  context: Record<string, unknown>,
  message: string,
): void {
  if (logger?.info !== undefined) {
    logger.info(context, message);
  }
}

function toTarget(
  release: ReleaseCandidate | null,
  track: 'V1' | 'V2',
  upstreamHost: string,
): ProxyRoutingConfig['stable'] {
  if (!isRunnableRelease(release)) {
    return null;
  }
  const url = resolveTargetUrl(release, upstreamHost);
  if (url === null) {
    return null;
  }
  return {
    releaseId: release.id,
    version: release.version,
    track,
    url,
    healthy: true,
  };
}

export async function removeProjectRouteFromProxy(
  projectSlug: string,
  deps?: ProxySyncDependencies,
): Promise<ProxySyncResult> {
  const parsedSlug = slugSchema.safeParse(projectSlug);
  if (!parsedSlug.success) {
    return {
      ok: false,
      action: 'ERROR',
      projectSlug,
      error: `Invalid projectSlug "${projectSlug}" for proxy route removal`,
    };
  }

  const redis = resolveRedisClient(deps);
  const timestamp = new Date().toISOString();
  const event: ProxyRouteEvent = {
    type: 'REMOVE',
    projectSlug: parsedSlug.data,
    timestamp,
  };

  try {
    await ensureRedisConnected(redis);
    await redis.hdel(PROXY_ROUTES_HASH_KEY, parsedSlug.data);
    await redis.publish(PROXY_ROUTE_EVENTS_CHANNEL, JSON.stringify(event));
    logInfo(
      deps?.logger,
      { projectSlug: parsedSlug.data, channel: PROXY_ROUTE_EVENTS_CHANNEL },
      'Removed project route from proxy Redis store',
    );
    return {
      ok: true,
      action: 'REMOVE',
      projectSlug: parsedSlug.data,
      reason: 'explicit_remove',
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown Redis error';
    logError(
      deps?.logger,
      { projectSlug: parsedSlug.data, error: message },
      'Failed to remove project route from proxy Redis store',
    );
    return {
      ok: false,
      action: 'ERROR',
      projectSlug: parsedSlug.data,
      error: message,
    };
  }
}

export async function syncProjectRouteToProxy(
  projectId: string,
  deps?: ProxySyncDependencies,
): Promise<ProxySyncResult> {
  const prisma = deps?.prisma ?? getPrismaClient();
  const upstreamHost = deps?.upstreamHost ?? DEFAULT_UPSTREAM_HOST;

  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      id: true,
      slug: true,
      trafficRule: {
        select: {
          stableWeight: true,
          canaryWeight: true,
          mode: true,
          forceHeaderName: true,
          stickyEnabled: true,
          stickyCookieName: true,
          stickyTtlSeconds: true,
          configVersion: true,
          updatedAt: true,
        },
      },
      activeStableRelease: {
        select: {
          id: true,
          version: true,
          track: true,
          status: true,
          hostPort: true,
          internalUrl: true,
        },
      },
      activeCanaryRelease: {
        select: {
          id: true,
          version: true,
          track: true,
          status: true,
          hostPort: true,
          internalUrl: true,
        },
      },
      releases: {
        where: {
          status: { in: [...RUNNABLE_RELEASE_STATUSES] },
          OR: [{ hostPort: { not: null } }, { internalUrl: { not: null } }],
        },
        orderBy: [{ startedAt: 'desc' }, { updatedAt: 'desc' }],
        select: {
          id: true,
          version: true,
          track: true,
          status: true,
          hostPort: true,
          internalUrl: true,
        },
      },
    },
  });

  if (project === null) {
    return {
      ok: false,
      action: 'NOT_FOUND',
      projectId,
      error: `Project "${projectId}" not found`,
    };
  }

  const stableCandidate =
    (isRunnableRelease(project.activeStableRelease) ? project.activeStableRelease : null) ??
    project.releases.find((release) => release.track === ReleaseTrack.V1) ??
    null;

  const stableTarget = toTarget(stableCandidate, 'V1', upstreamHost);
  if (stableTarget === null) {
    const removal = await removeProjectRouteFromProxy(project.slug, deps);
    if (removal.ok) {
      return {
        ok: true,
        action: 'REMOVE',
        projectSlug: project.slug,
        reason: 'no_active_v1_target',
      };
    }
    return {
      ...removal,
      projectId: project.id,
    };
  }

  const canaryCandidate =
    (isRunnableRelease(project.activeCanaryRelease) ? project.activeCanaryRelease : null) ??
    project.releases.find(
      (release) => release.track === ReleaseTrack.V2 && release.id !== stableTarget.releaseId,
    ) ??
    null;

  const canaryTarget = toTarget(canaryCandidate, 'V2', upstreamHost);
  const rule = project.trafficRule;
  const rawCanaryWeight = rule?.canaryWeight ?? 0;
  const canaryWeight = canaryTarget === null ? 0 : Math.min(Math.max(rawCanaryWeight, 0), 100);
  const stableWeight = 100 - canaryWeight;

  const rawConfig = {
    configVersion: rule?.configVersion ?? 1,
    projectId: project.id,
    projectSlug: project.slug,
    updatedAt: (rule?.updatedAt ?? new Date()).toISOString(),
    stable: stableTarget,
    canary: canaryTarget,
    stableWeight,
    canaryWeight,
    forceHeaderName: rule?.forceHeaderName ?? DEFAULT_FORCE_HEADER_NAME,
    stickySession: {
      enabled: rule?.stickyEnabled ?? true,
      cookieName: rule?.stickyCookieName ?? 'cf_canary_track',
      ttlSeconds: rule?.stickyTtlSeconds ?? DEFAULT_STICKY_TTL_SECONDS,
    },
    mode: rule?.mode ?? 'MANUAL',
  };

  const parsedConfig = proxyRoutingConfigSchema.safeParse(rawConfig);
  if (!parsedConfig.success) {
    const message = parsedConfig.error.issues
      .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
      .join('; ');
    logError(
      deps?.logger,
      { projectId: project.id, projectSlug: project.slug, error: message },
      'Constructed ProxyRoutingConfig failed schema validation',
    );
    return {
      ok: false,
      action: 'ERROR',
      projectId: project.id,
      projectSlug: project.slug,
      error: message,
    };
  }

  const redis = resolveRedisClient(deps);
  const event: ProxyRouteEvent = {
    type: 'UPSERT',
    projectSlug: parsedConfig.data.projectSlug,
    timestamp: new Date().toISOString(),
  };

  try {
    await ensureRedisConnected(redis);
    await redis.hset(
      PROXY_ROUTES_HASH_KEY,
      parsedConfig.data.projectSlug,
      JSON.stringify(parsedConfig.data),
    );
    await redis.publish(PROXY_ROUTE_EVENTS_CHANNEL, JSON.stringify(event));
    logInfo(
      deps?.logger,
      {
        projectSlug: parsedConfig.data.projectSlug,
        configVersion: parsedConfig.data.configVersion,
        stableWeight: parsedConfig.data.stableWeight,
        canaryWeight: parsedConfig.data.canaryWeight,
      },
      'Published project route update to proxy Redis store',
    );
    return {
      ok: true,
      action: 'UPSERT',
      projectSlug: parsedConfig.data.projectSlug,
      config: parsedConfig.data,
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown Redis error';
    logError(
      deps?.logger,
      { projectId: project.id, projectSlug: project.slug, error: message },
      'Failed to publish project route update to proxy Redis store',
    );
    return {
      ok: false,
      action: 'ERROR',
      projectId: project.id,
      projectSlug: project.slug,
      error: message,
    };
  }
}

export async function publishSyncAllToProxy(deps?: ProxySyncDependencies): Promise<boolean> {
  const redis = resolveRedisClient(deps);
  const event: ProxyRouteEvent = {
    type: 'SYNC_ALL',
    timestamp: new Date().toISOString(),
  };

  try {
    await ensureRedisConnected(redis);
    await redis.publish(PROXY_ROUTE_EVENTS_CHANNEL, JSON.stringify(event));
    return true;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown Redis error';
    logError(deps?.logger, { error: message }, 'Failed to publish SYNC_ALL event to proxy');
    return false;
  }
}
