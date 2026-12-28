import { createHash, randomUUID } from 'node:crypto';
import {
  jwtAccessPayloadSchema,
  jwtRefreshPayloadSchema,
  type AppEnv,
  type JwtAccessPayload,
  type JwtRefreshPayload,
  type UserRole,
} from '@canaryforge/shared';
import { SignJWT, errors as joseErrors, jwtVerify } from 'jose';
import { AppError } from '../errors/app-error.js';

const encoder = new TextEncoder();

export interface SignedToken {
  readonly token: string;
  readonly jti: string;
  readonly expiresAt: Date;
  readonly ttlSeconds: number;
}

export interface JwtService {
  signAccessToken(input: {
    readonly userId: string;
    readonly email: string;
    readonly role: UserRole;
  }): Promise<SignedToken>;
  signRefreshToken(input: {
    readonly userId: string;
    readonly familyId?: string;
    readonly jti?: string;
  }): Promise<SignedToken & { readonly familyId: string }>;
  verifyAccessToken(token: string): Promise<JwtAccessPayload>;
  verifyRefreshToken(token: string): Promise<JwtRefreshPayload>;
}

export function hashTokenSha256(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function mapJwtError(error: unknown, kind: 'Access' | 'Refresh'): AppError {
  if (error instanceof joseErrors.JWTExpired) {
    return AppError.unauthorized(`${kind} token expired`);
  }
  return AppError.unauthorized(`Invalid ${kind.toLowerCase()} token`);
}

export function createJwtService(env: AppEnv): JwtService {
  const accessSecretKey = encoder.encode(env.JWT_ACCESS_SECRET);
  const refreshSecretKey = encoder.encode(env.JWT_REFRESH_SECRET);

  return {
    async signAccessToken({ userId, email, role }): Promise<SignedToken> {
      const jti = randomUUID();
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      const expSec = nowSec + env.JWT_ACCESS_TTL_SECONDS;

      const token = await new SignJWT({ email, role, type: 'access', iatMs: nowMs })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setSubject(userId)
        .setJti(jti)
        .setIssuedAt(nowSec)
        .setExpirationTime(expSec)
        .sign(accessSecretKey);

      return {
        token,
        jti,
        expiresAt: new Date(expSec * 1000),
        ttlSeconds: env.JWT_ACCESS_TTL_SECONDS,
      };
    },

    async signRefreshToken({ userId, familyId, jti }): Promise<SignedToken & { familyId: string }> {
      const resolvedFamilyId = familyId ?? randomUUID();
      const resolvedJti = jti ?? randomUUID();
      const nowSec = Math.floor(Date.now() / 1000);
      const expSec = nowSec + env.JWT_REFRESH_TTL_SECONDS;

      const token = await new SignJWT({ familyId: resolvedFamilyId, type: 'refresh' })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setSubject(userId)
        .setJti(resolvedJti)
        .setIssuedAt(nowSec)
        .setExpirationTime(expSec)
        .sign(refreshSecretKey);

      return {
        token,
        jti: resolvedJti,
        familyId: resolvedFamilyId,
        expiresAt: new Date(expSec * 1000),
        ttlSeconds: env.JWT_REFRESH_TTL_SECONDS,
      };
    },

    async verifyAccessToken(token: string): Promise<JwtAccessPayload> {
      try {
        const { payload } = await jwtVerify(token, accessSecretKey, {
          algorithms: ['HS256'],
        });
        const parsed = jwtAccessPayloadSchema.safeParse(payload);
        if (!parsed.success) {
          throw AppError.unauthorized('Invalid access token claims');
        }
        return parsed.data;
      } catch (error: unknown) {
        if (error instanceof AppError) {
          throw error;
        }
        throw mapJwtError(error, 'Access');
      }
    },

    async verifyRefreshToken(token: string): Promise<JwtRefreshPayload> {
      try {
        const { payload } = await jwtVerify(token, refreshSecretKey, {
          algorithms: ['HS256'],
        });
        const parsed = jwtRefreshPayloadSchema.safeParse(payload);
        if (!parsed.success) {
          throw AppError.unauthorized('Invalid refresh token claims');
        }
        return parsed.data;
      } catch (error: unknown) {
        if (error instanceof AppError) {
          throw error;
        }
        throw mapJwtError(error, 'Refresh');
      }
    },
  };
}
