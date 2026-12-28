import type { UserRole } from '@canaryforge/shared';
import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import type { Redis } from 'ioredis';
import { AppError } from '../errors/app-error.js';
import type { JwtService } from './jwt.js';

export const REVOKED_JTI_KEY_PREFIX = 'canaryforge:auth:revoked-jti:';
export const REVOKED_BEFORE_KEY_PREFIX = 'canaryforge:auth:revoked-before:';

export interface AuthenticatedUser {
  readonly id: string;
  readonly email: string;
  readonly role: UserRole;
  readonly jti: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthenticatedUser;
  }
}

export interface AuthGuards {
  readonly authenticate: preHandlerAsyncHookHandler;
  readonly requireRoles: (...roles: readonly UserRole[]) => preHandlerAsyncHookHandler;
}

export interface CreateAuthGuardsOptions {
  readonly redis?: Redis;
}

export function extractBearerToken(
  authorizationHeader: string | string[] | undefined,
): string | null {
  if (typeof authorizationHeader !== 'string') {
    return null;
  }
  const match = /^Bearer (\S+)$/i.exec(authorizationHeader.trim());
  const token = match?.[1];
  return token !== undefined && token.length > 0 ? token : null;
}

export function createAuthGuards(
  jwtService: JwtService,
  options: CreateAuthGuardsOptions = {},
): AuthGuards {
  const { redis } = options;

  const authenticate: preHandlerAsyncHookHandler = async (
    request: FastifyRequest,
    _reply: FastifyReply,
  ): Promise<void> => {
    const token = extractBearerToken(request.headers.authorization);
    if (token === null) {
      throw AppError.unauthorized('Missing or malformed Authorization Bearer header');
    }

    const payload = await jwtService.verifyAccessToken(token);

    if (redis !== undefined && redis.status !== 'end') {
      const [revokedJti, revokedBeforeRaw] = await redis.mget(
        `${REVOKED_JTI_KEY_PREFIX}${payload.jti}`,
        `${REVOKED_BEFORE_KEY_PREFIX}${payload.sub}`,
      );
      if (revokedJti !== null && revokedJti !== undefined) {
        throw AppError.unauthorized('Access token has been revoked');
      }
      if (revokedBeforeRaw !== null && revokedBeforeRaw !== undefined) {
        const revokedBeforeMs = Number.parseInt(revokedBeforeRaw, 10);
        const tokenIssuedAtMs = payload.iatMs ?? payload.iat * 1000;
        if (Number.isFinite(revokedBeforeMs) && tokenIssuedAtMs < revokedBeforeMs) {
          throw AppError.unauthorized('Session has been revoked; please sign in again');
        }
      }
    }

    request.user = {
      id: payload.sub,
      email: payload.email,
      role: payload.role,
      jti: payload.jti,
    };
  };

  const requireRoles = (...roles: readonly UserRole[]): preHandlerAsyncHookHandler => {
    const allowed = new Set<UserRole>(roles);
    return async (request: FastifyRequest): Promise<void> => {
      if (request.user === undefined) {
        await Promise.resolve();
        throw AppError.unauthorized('Authentication required');
      }
      if (!allowed.has(request.user.role)) {
        throw AppError.forbidden(`Requires one of roles: ${roles.join(', ')}`);
      }
    };
  };

  return {
    authenticate,
    requireRoles,
  };
}
