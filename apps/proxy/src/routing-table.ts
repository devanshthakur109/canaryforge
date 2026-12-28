import {
  headerNameSchema,
  httpUrlSchema,
  isoDateTimeSchema,
  slugSchema,
  weightSchema,
  type ProxyRoutingConfig,
} from '@canaryforge/shared';
import { z } from 'zod';

export const DEFAULT_FORCE_HEADER_NAME = 'X-Canary-Force';
export const DEFAULT_STICKY_COOKIE_PREFIX = 'cf_canary_route_';
export const DEFAULT_STICKY_TTL_SECONDS = 3600;

export function getDefaultStickyCookieName(projectSlug: string): string {
  return `${DEFAULT_STICKY_COOKIE_PREFIX}${projectSlug}`;
}

export const stickyCookieNameSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{1,96}$/, {
    error: 'Sticky cookie name must be 1-96 URL-safe cookie characters',
  });

export const projectRouteInputSchema = z
  .object({
    projectSlug: slugSchema,
    v1Target: httpUrlSchema.nullable(),
    v2Target: httpUrlSchema.nullable(),
    v1Weight: weightSchema,
    v2Weight: weightSchema,
    stickySessions: z.boolean().default(false),
    stickyCookieName: stickyCookieNameSchema.optional(),
    stickyTtlSeconds: z.number().int().min(60).max(86_400).default(DEFAULT_STICKY_TTL_SECONDS),
    forceHeaderName: headerNameSchema.default(DEFAULT_FORCE_HEADER_NAME),
    version: z.number().int().min(1),
    updatedAt: isoDateTimeSchema,
  })
  .superRefine((route, ctx) => {
    if (route.v1Weight + route.v2Weight !== 100) {
      ctx.addIssue({
        code: 'custom',
        path: ['v2Weight'],
        message: 'v1Weight + v2Weight must equal 100',
      });
    }
    if (route.v1Weight > 0 && route.v1Target === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['v1Target'],
        message: 'v1Target must be provided when v1Weight > 0',
      });
    }
    if (route.v2Weight > 0 && route.v2Target === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['v2Target'],
        message: 'v2Target must be provided when v2Weight > 0',
      });
    }
  });

export type ProjectRouteInput = z.input<typeof projectRouteInputSchema>;

export interface ProjectRouteSnapshot {
  readonly projectSlug: string;
  readonly v1Target: string | null;
  readonly v2Target: string | null;
  readonly v1Weight: number;
  readonly v2Weight: number;
  readonly stickySessions: boolean;
  readonly stickyCookieName: string;
  readonly stickyTtlSeconds: number;
  readonly forceHeaderName: string;
  readonly version: number;
  readonly updatedAt: string;
}

export class RoutingTableValidationError extends Error {
  public readonly issues: readonly string[];

  public constructor(message: string, issues: readonly string[] = []) {
    super(message);
    this.name = 'RoutingTableValidationError';
    this.issues = issues;
  }
}

export function validateProjectRoute(input: ProjectRouteInput): ProjectRouteSnapshot {
  const parsed = projectRouteInputSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.map(String).join('.') || '<root>'}: ${issue.message}`,
    );
    throw new RoutingTableValidationError(`Invalid project route: ${issues.join('; ')}`, issues);
  }

  const data = parsed.data;
  return Object.freeze({
    projectSlug: data.projectSlug,
    v1Target: data.v1Target,
    v2Target: data.v2Target,
    v1Weight: data.v1Weight,
    v2Weight: data.v2Weight,
    stickySessions: data.stickySessions,
    stickyCookieName: data.stickyCookieName ?? getDefaultStickyCookieName(data.projectSlug),
    stickyTtlSeconds: data.stickyTtlSeconds,
    forceHeaderName: data.forceHeaderName,
    version: data.version,
    updatedAt: data.updatedAt,
  });
}

export function fromProxyRoutingConfig(config: ProxyRoutingConfig): ProjectRouteInput {
  return {
    projectSlug: config.projectSlug,
    v1Target: config.stable ? config.stable.url : null,
    v2Target: config.canary ? config.canary.url : null,
    v1Weight: config.stableWeight,
    v2Weight: config.canaryWeight,
    stickySessions: config.stickySession.enabled,
    stickyCookieName: config.stickySession.cookieName,
    stickyTtlSeconds: config.stickySession.ttlSeconds,
    forceHeaderName: config.forceHeaderName,
    version: config.configVersion,
    updatedAt: config.updatedAt,
  };
}

/**
 * Copy-on-write immutable routing table.
 * Readers always observe a complete, frozen snapshot with zero partial state reads.
 */
export class RoutingTable {
  private snapshot: ReadonlyMap<string, ProjectRouteSnapshot> = new Map();

  public get size(): number {
    return this.snapshot.size;
  }

  public getProjectRoute(slug: string): ProjectRouteSnapshot | undefined {
    return this.snapshot.get(slug);
  }

  public getAllRoutes(): readonly ProjectRouteSnapshot[] {
    return Array.from(this.snapshot.values());
  }

  public setProjectRoute(route: ProjectRouteInput): ProjectRouteSnapshot {
    const validated = validateProjectRoute(route);
    const next = new Map(this.snapshot);
    next.set(validated.projectSlug, validated);
    this.snapshot = next;
    return validated;
  }

  public removeProjectRoute(slug: string): boolean {
    if (!this.snapshot.has(slug)) {
      return false;
    }
    const next = new Map(this.snapshot);
    next.delete(slug);
    this.snapshot = next;
    return true;
  }

  public replaceAllRoutes(routes: readonly ProjectRouteInput[]): readonly ProjectRouteSnapshot[] {
    const next = new Map<string, ProjectRouteSnapshot>();
    for (const route of routes) {
      const validated = validateProjectRoute(route);
      if (next.has(validated.projectSlug)) {
        throw new RoutingTableValidationError(
          `Duplicate projectSlug in replaceAllRoutes: ${validated.projectSlug}`,
          [`projectSlug: duplicate entry "${validated.projectSlug}"`],
        );
      }
      next.set(validated.projectSlug, validated);
    }
    this.snapshot = next;
    return Array.from(next.values());
  }
}

export function createRoutingTable(initialRoutes?: readonly ProjectRouteInput[]): RoutingTable {
  const table = new RoutingTable();
  if (initialRoutes !== undefined && initialRoutes.length > 0) {
    table.replaceAllRoutes(initialRoutes);
  }
  return table;
}
