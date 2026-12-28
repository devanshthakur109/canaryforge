import { z } from 'zod';
import { isoDateTimeSchema, uuidSchema } from './primitives.js';

export const userRoleSchema = z.enum(['ADMIN', 'DEVELOPER', 'VIEWER']);
export type UserRole = z.infer<typeof userRoleSchema>;

export const ROLE_HIERARCHY: Readonly<Record<UserRole, number>> = {
  VIEWER: 1,
  DEVELOPER: 2,
  ADMIN: 3,
};

export function hasRequiredRole(actual: UserRole, required: UserRole): boolean {
  return ROLE_HIERARCHY[actual] >= ROLE_HIERARCHY[required];
}

export const userPublicSchema = z.object({
  id: uuidSchema,
  email: z.email({ error: 'Must be a valid email address' }),
  name: z.string().trim().min(2).max(100),
  role: userRoleSchema,
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});

export type UserPublic = z.infer<typeof userPublicSchema>;

export const registerRequestSchema = z.object({
  email: z.email({ error: 'Must be a valid email address' }).transform((v) => v.toLowerCase()),
  password: z
    .string()
    .min(12, { error: 'Password must be at least 12 characters long' })
    .max(128, { error: 'Password must be at most 128 characters long' }),
  name: z.string().trim().min(2).max(100),
});

export type RegisterRequest = z.infer<typeof registerRequestSchema>;

export const loginRequestSchema = z.object({
  email: z.email({ error: 'Must be a valid email address' }).transform((v) => v.toLowerCase()),
  password: z.string().min(1, { error: 'Password is required' }).max(128),
});

export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const refreshTokenRequestSchema = z.object({
  refreshToken: z.string().min(1, { error: 'Refresh token is required' }),
});

export type RefreshTokenRequest = z.infer<typeof refreshTokenRequestSchema>;

export const logoutRequestSchema = z.object({
  refreshToken: z.string().min(1).optional(),
});

export type LogoutRequest = z.infer<typeof logoutRequestSchema>;

export const authTokensSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  tokenType: z.literal('Bearer'),
  expiresIn: z.number().int().positive(),
});

export type AuthTokens = z.infer<typeof authTokensSchema>;

export const authSessionResponseSchema = z.object({
  user: userPublicSchema,
  tokens: authTokensSchema,
});

export type AuthSessionResponse = z.infer<typeof authSessionResponseSchema>;

export const jwtAccessPayloadSchema = z.object({
  sub: uuidSchema,
  email: z.email(),
  role: userRoleSchema,
  type: z.literal('access'),
  jti: uuidSchema,
  iat: z.number().int().nonnegative(),
  iatMs: z.number().int().nonnegative().optional(),
  exp: z.number().int().positive(),
});

export type JwtAccessPayload = z.infer<typeof jwtAccessPayloadSchema>;

export const jwtRefreshPayloadSchema = z.object({
  sub: uuidSchema,
  familyId: uuidSchema,
  type: z.literal('refresh'),
  jti: uuidSchema,
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive(),
});

export type JwtRefreshPayload = z.infer<typeof jwtRefreshPayloadSchema>;
