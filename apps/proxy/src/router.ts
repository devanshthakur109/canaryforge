import { slugSchema } from '@canaryforge/shared';
import type { IncomingHttpHeaders } from 'node:http';
import type { ProjectRouteSnapshot } from './routing-table.js';

export const CANARY_PROJECT_HEADER = 'x-canary-project';
export const CANARY_VERSION_HEADER = 'x-canary-version';

export type TargetVersion = 'v1' | 'v2';

export type RoutingHeaders = Readonly<
  Record<string, string | readonly string[] | undefined> & IncomingHttpHeaders
>;

export interface RoutingRequestMeta {
  readonly headers: RoutingHeaders;
}

export interface ResolvedProjectRequest {
  readonly projectSlug: string;
  readonly forwardPath: string;
  readonly source: 'path' | 'header';
}

export type RoutingReason = 'force_header' | 'sticky_cookie' | 'sticky_fallback' | 'weighted_split';

export type RoutingDecision =
  | {
      readonly ok: true;
      readonly version: TargetVersion;
      readonly targetUrl: string;
      readonly reason: RoutingReason;
      readonly setStickyCookie: boolean;
      readonly cookieName: string;
      readonly cookieTtlSeconds: number;
    }
  | {
      readonly ok: false;
      readonly statusCode: 400 | 503;
      readonly code: 'BAD_REQUEST' | 'SERVICE_UNAVAILABLE';
      readonly message: string;
    };

function getHeaderValue(headers: RoutingHeaders, name: string): string | undefined {
  const normalized = name.toLowerCase();
  const direct = headers[normalized];
  if (typeof direct === 'string') {
    const trimmed = direct.trim();
    return trimmed === '' ? undefined : trimmed;
  }
  if (Array.isArray(direct)) {
    const first = direct.find(
      (entry): entry is string => typeof entry === 'string' && entry.trim() !== '',
    );
    return first?.trim();
  }

  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== normalized) {
      continue;
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed === '' ? undefined : trimmed;
    }
    if (Array.isArray(value)) {
      const first = value.find(
        (entry): entry is string => typeof entry === 'string' && entry.trim() !== '',
      );
      return first?.trim();
    }
  }
  return undefined;
}

export function resolveProjectFromRequest(
  rawUrl: string,
  headers: RoutingHeaders,
): ResolvedProjectRequest | null {
  const queryIndex = rawUrl.indexOf('?');
  const rawPathname = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
  const search = queryIndex >= 0 ? rawUrl.slice(queryIndex) : '';

  if (rawPathname === '/p' || rawPathname.startsWith('/p/')) {
    const afterPrefix = rawPathname.slice(3);
    const slashIndex = afterPrefix.indexOf('/');
    const candidateSlug = slashIndex >= 0 ? afterPrefix.slice(0, slashIndex) : afterPrefix;
    const remainderPath = slashIndex >= 0 ? afterPrefix.slice(slashIndex) : '/';
    const parsedSlug = slugSchema.safeParse(candidateSlug);
    if (!parsedSlug.success) {
      return null;
    }
    const normalizedRemainder = remainderPath === '' ? '/' : remainderPath;
    return {
      projectSlug: parsedSlug.data,
      forwardPath: `${normalizedRemainder}${search}`,
      source: 'path',
    };
  }

  const headerProject = getHeaderValue(headers, CANARY_PROJECT_HEADER);
  if (headerProject === undefined) {
    return null;
  }
  const parsedSlug = slugSchema.safeParse(headerProject);
  if (!parsedSlug.success) {
    return null;
  }
  const forwardPath = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`;
  return {
    projectSlug: parsedSlug.data,
    forwardPath,
    source: 'header',
  };
}

export function parseCookies(cookieHeader: string | undefined): ReadonlyMap<string, string> {
  const cookies = new Map<string, string>();
  if (cookieHeader === undefined || cookieHeader.trim() === '') {
    return cookies;
  }

  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = part.slice(0, eqIndex).trim();
    if (key === '') {
      continue;
    }
    const rawValue = part.slice(eqIndex + 1).trim();
    try {
      cookies.set(key, decodeURIComponent(rawValue));
    } catch {
      cookies.set(key, rawValue);
    }
  }
  return cookies;
}

export function formatStickyCookie(
  cookieName: string,
  version: TargetVersion,
  ttlSeconds: number,
  isSecure = false,
): string {
  const base = `${cookieName}=${version}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${String(ttlSeconds)}`;
  return isSecure ? `${base}; Secure` : base;
}

function getTargetForVersion(route: ProjectRouteSnapshot, version: TargetVersion): string | null {
  return version === 'v1' ? route.v1Target : route.v2Target;
}

function getWeightForVersion(route: ProjectRouteSnapshot, version: TargetVersion): number {
  return version === 'v1' ? route.v1Weight : route.v2Weight;
}

function parseVersionValue(raw: string): TargetVersion | undefined {
  const normalized = raw.toLowerCase();
  if (normalized === 'v1') {
    return 'v1';
  }
  if (normalized === 'v2') {
    return 'v2';
  }
  return undefined;
}

function pickWeightedVersion(
  route: ProjectRouteSnapshot,
  rng: () => number,
): { readonly version: TargetVersion; readonly targetUrl: string } | null {
  const v1Available = route.v1Target !== null;
  const v2Available = route.v2Target !== null;

  if (!v1Available && !v2Available) {
    return null;
  }
  if (route.v1Weight >= 100 && route.v1Target !== null) {
    return { version: 'v1', targetUrl: route.v1Target };
  }
  if (route.v2Weight >= 100 && route.v2Target !== null) {
    return { version: 'v2', targetUrl: route.v2Target };
  }

  const rawSample = rng();
  const boundedSample = Number.isFinite(rawSample)
    ? Math.min(Math.max(rawSample, 0), 0.999999999999)
    : Math.random();
  const roll = boundedSample * 100;
  const preferred: TargetVersion = roll < route.v1Weight ? 'v1' : 'v2';
  const preferredTarget = getTargetForVersion(route, preferred);
  if (preferredTarget !== null) {
    return { version: preferred, targetUrl: preferredTarget };
  }

  const fallback: TargetVersion = preferred === 'v1' ? 'v2' : 'v1';
  const fallbackTarget = getTargetForVersion(route, fallback);
  if (fallbackTarget !== null) {
    return { version: fallback, targetUrl: fallbackTarget };
  }
  return null;
}

/**
 * Pure, deterministic routing decision engine.
 * Priority: 1) Force header override -> 2) Active sticky session cookie -> 3) Weighted split.
 */
export function selectTargetVersion(
  route: ProjectRouteSnapshot,
  requestMeta: RoutingRequestMeta,
  rng: () => number = Math.random,
): RoutingDecision {
  // Priority 1: Explicit force header override (never mutates sticky cookie)
  const forceHeaderValue = getHeaderValue(requestMeta.headers, route.forceHeaderName);
  if (forceHeaderValue !== undefined) {
    const normalizedForce = forceHeaderValue.toLowerCase();
    let forcedVersion: TargetVersion | undefined;
    if (normalizedForce === 'v1') {
      forcedVersion = 'v1';
    } else if (normalizedForce === 'v2' || normalizedForce === 'true') {
      forcedVersion = 'v2';
    }

    if (forcedVersion === undefined) {
      return {
        ok: false,
        statusCode: 400,
        code: 'BAD_REQUEST',
        message: `Invalid ${route.forceHeaderName} header value "${forceHeaderValue}". Expected "v1", "v2", or "true".`,
      };
    }

    const forcedTarget = getTargetForVersion(route, forcedVersion);
    if (forcedTarget === null) {
      return {
        ok: false,
        statusCode: 503,
        code: 'SERVICE_UNAVAILABLE',
        message: `Forced target version "${forcedVersion}" is not available for project "${route.projectSlug}".`,
      };
    }

    return {
      ok: true,
      version: forcedVersion,
      targetUrl: forcedTarget,
      reason: 'force_header',
      setStickyCookie: false,
      cookieName: route.stickyCookieName,
      cookieTtlSeconds: route.stickyTtlSeconds,
    };
  }

  // Priority 2: Sticky session cookie (honored only if target exists and current weight > 0)
  let stickyFellBack = false;
  if (route.stickySessions) {
    const cookieHeader = getHeaderValue(requestMeta.headers, 'cookie');
    const cookies = parseCookies(cookieHeader);
    const cookieRaw = cookies.get(route.stickyCookieName);
    if (cookieRaw !== undefined) {
      const cookieVersion = parseVersionValue(cookieRaw);
      if (cookieVersion !== undefined) {
        const cookieTarget = getTargetForVersion(route, cookieVersion);
        const cookieWeight = getWeightForVersion(route, cookieVersion);
        if (cookieTarget !== null && cookieWeight > 0) {
          return {
            ok: true,
            version: cookieVersion,
            targetUrl: cookieTarget,
            reason: 'sticky_cookie',
            setStickyCookie: false,
            cookieName: route.stickyCookieName,
            cookieTtlSeconds: route.stickyTtlSeconds,
          };
        }
      }
      // Cookie pointed to a drained (weight 0), removed, or malformed version -> reassign & overwrite
      stickyFellBack = true;
    }
  }

  // Priority 3: Weighted traffic split
  const selected = pickWeightedVersion(route, rng);
  if (selected === null) {
    return {
      ok: false,
      statusCode: 503,
      code: 'SERVICE_UNAVAILABLE',
      message: `No healthy upstream targets are configured for project "${route.projectSlug}".`,
    };
  }

  return {
    ok: true,
    version: selected.version,
    targetUrl: selected.targetUrl,
    reason: stickyFellBack ? 'sticky_fallback' : 'weighted_split',
    setStickyCookie: route.stickySessions,
    cookieName: route.stickyCookieName,
    cookieTtlSeconds: route.stickyTtlSeconds,
  };
}
