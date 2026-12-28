import { randomBytes, randomUUID } from 'node:crypto';
import {
  loginRequestSchema,
  logoutRequestSchema,
  refreshTokenRequestSchema,
  registerRequestSchema,
  type AuthSessionResponse,
  type UserPublic,
} from '@canaryforge/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import { AuditAction, Prisma, UserRole, type PrismaClient } from '../db/prisma.js';
import { AppError } from '../errors/app-error.js';
import type { RateLimiter, RateLimitPolicies } from '../security/rate-limit.js';
import {
  extractBearerToken,
  REVOKED_BEFORE_KEY_PREFIX,
  REVOKED_JTI_KEY_PREFIX,
  type AuthGuards,
} from './guards.js';
import { hashTokenSha256, type JwtService } from './jwt.js';
import { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from './password.js';

export const WS_TICKET_KEY_PREFIX = 'canaryforge:ws-ticket:';
export const WS_TICKET_TTL_SECONDS = 30;
const DEFAULT_ACCESS_TTL_SECONDS = 900;

export interface AuthRoutesOptions {
  readonly prisma: PrismaClient;
  readonly jwtService: JwtService;
  readonly authGuards: AuthGuards;
  readonly redis?: Redis;
  readonly accessTtlSeconds?: number;
  readonly rateLimiter?: RateLimiter;
  readonly rateLimitPolicies?: Pick<
    RateLimitPolicies,
    'login' | 'register' | 'refresh' | 'wsTicket'
  >;
}

interface UserRow {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly role: UserRole;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

function toPublicUser(user: UserRow): UserPublic {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
  };
}

async function writeAuditLog(
  prisma: PrismaClient,
  input: {
    readonly actorId: string | null;
    readonly actorEmail: string | null;
    readonly actorRole: UserRole | null;
    readonly action: AuditAction;
    readonly resourceId: string | null;
    readonly metadata: Prisma.InputJsonObject;
    readonly request: FastifyRequest;
  },
): Promise<void> {
  await prisma.auditLog.create({
    data: {
      actorId: input.actorId,
      actorEmail: input.actorEmail,
      actorRole: input.actorRole,
      action: input.action,
      resourceType: 'auth',
      resourceId: input.resourceId,
      metadata: input.metadata,
      ipAddress: input.request.ip,
      requestId: input.request.id,
    },
  });
}

async function issueSession(
  prisma: PrismaClient,
  jwtService: JwtService,
  user: UserRow,
): Promise<AuthSessionResponse> {
  const [access, refresh] = await Promise.all([
    jwtService.signAccessToken({
      userId: user.id,
      email: user.email,
      role: user.role,
    }),
    jwtService.signRefreshToken({
      userId: user.id,
    }),
  ]);

  await prisma.refreshToken.create({
    data: {
      id: refresh.jti,
      userId: user.id,
      familyId: refresh.familyId,
      tokenHash: hashTokenSha256(refresh.token),
      expiresAt: refresh.expiresAt,
    },
  });

  return {
    user: toPublicUser(user),
    tokens: {
      accessToken: access.token,
      refreshToken: refresh.token,
      tokenType: 'Bearer',
      expiresIn: access.ttlSeconds,
    },
  };
}

async function revokeUserAccessBeforeNow(
  redis: Redis | undefined,
  userId: string,
  accessTtlSeconds: number,
): Promise<void> {
  if (redis === undefined || redis.status === 'end') {
    return;
  }
  await redis.set(
    `${REVOKED_BEFORE_KEY_PREFIX}${userId}`,
    String(Date.now()),
    'EX',
    Math.max(1, accessTtlSeconds),
  );
}

async function revokeAccessJti(
  redis: Redis | undefined,
  jti: string,
  accessTtlSeconds: number,
): Promise<void> {
  if (redis === undefined || redis.status === 'end') {
    return;
  }
  await redis.set(`${REVOKED_JTI_KEY_PREFIX}${jti}`, '1', 'EX', Math.max(1, accessTtlSeconds));
}

async function revokeAllUserSessionsOnReplay(
  prisma: PrismaClient,
  user: { readonly id: string; readonly email: string; readonly role: UserRole },
  familyId: string,
  request: FastifyRequest,
  redis: Redis | undefined,
  accessTtlSeconds: number,
): Promise<void> {
  const now = new Date();
  await prisma.refreshToken.updateMany({
    where: { userId: user.id, revokedAt: null },
    data: { revokedAt: now },
  });
  await revokeUserAccessBeforeNow(redis, user.id, accessTtlSeconds);

  await writeAuditLog(prisma, {
    actorId: user.id,
    actorEmail: user.email,
    actorRole: user.role,
    action: AuditAction.AUTH_LOGOUT,
    resourceId: user.id,
    metadata: { reason: 'refresh_token_reuse_detected', familyId },
    request,
  });
}

export function registerAuthRoutes(app: FastifyInstance, options: AuthRoutesOptions): void {
  const { prisma, jwtService, authGuards, redis, rateLimiter, rateLimitPolicies } = options;
  const accessTtlSeconds = options.accessTtlSeconds ?? DEFAULT_ACCESS_TTL_SECONDS;

  const registerPreHandlers =
    rateLimiter !== undefined && rateLimitPolicies !== undefined
      ? [rateLimiter.limit('register', rateLimitPolicies.register, (req) => req.ip)]
      : [];
  const loginPreHandlers =
    rateLimiter !== undefined && rateLimitPolicies !== undefined
      ? [
          rateLimiter.limit('login', rateLimitPolicies.login, (req) => {
            const body = req.body as { email?: unknown } | undefined;
            const rawEmail = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
            return `${req.ip}:${rawEmail}`;
          }),
        ]
      : [];
  const refreshPreHandlers =
    rateLimiter !== undefined && rateLimitPolicies !== undefined
      ? [rateLimiter.limit('refresh', rateLimitPolicies.refresh, (req) => req.ip)]
      : [];
  const wsTicketPreHandlers =
    rateLimiter !== undefined && rateLimitPolicies !== undefined
      ? [
          authGuards.authenticate,
          rateLimiter.limit(
            'ws-ticket',
            rateLimitPolicies.wsTicket,
            (req) => req.user?.id ?? req.ip,
          ),
        ]
      : [authGuards.authenticate];

  app.post('/api/v1/auth/register', { preHandler: registerPreHandlers }, async (request, reply) => {
    const input = registerRequestSchema.parse(request.body);
    const passwordHash = await hashPassword(input.password);

    let createdUser: UserRow;
    try {
      createdUser = await prisma.user.create({
        data: {
          email: input.email,
          name: input.name,
          passwordHash,
          role: UserRole.VIEWER,
        },
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          createdAt: true,
          updatedAt: true,
        },
      });
    } catch (error: unknown) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw AppError.conflict('An account with this email already exists');
      }
      throw error;
    }

    const session = await issueSession(prisma, jwtService, createdUser);

    await writeAuditLog(prisma, {
      actorId: createdUser.id,
      actorEmail: createdUser.email,
      actorRole: createdUser.role,
      action: AuditAction.AUTH_REGISTER,
      resourceId: createdUser.id,
      metadata: { assignedRole: createdUser.role },
      request,
    });

    return reply.code(201).send(session);
  });

  app.post('/api/v1/auth/login', { preHandler: loginPreHandlers }, async (request, reply) => {
    const input = loginRequestSchema.parse(request.body);
    const user = await prisma.user.findUnique({
      where: { email: input.email },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        passwordHash: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (user === null) {
      await verifyPassword(input.password, DUMMY_PASSWORD_HASH);
      throw AppError.unauthorized('Invalid email or password');
    }

    const validPassword = await verifyPassword(input.password, user.passwordHash);
    if (!validPassword) {
      throw AppError.unauthorized('Invalid email or password');
    }

    const session = await issueSession(prisma, jwtService, user);

    await writeAuditLog(prisma, {
      actorId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: AuditAction.AUTH_LOGIN,
      resourceId: user.id,
      metadata: { method: 'password' },
      request,
    });

    return reply.code(200).send(session);
  });

  app.post('/api/v1/auth/refresh', { preHandler: refreshPreHandlers }, async (request, reply) => {
    const input = refreshTokenRequestSchema.parse(request.body);
    const claims = await jwtService.verifyRefreshToken(input.refreshToken);
    const tokenHash = hashTokenSha256(input.refreshToken);

    const existing = await prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            name: true,
            role: true,
            createdAt: true,
            updatedAt: true,
          },
        },
      },
    });

    if (existing?.userId !== claims.sub) {
      throw AppError.unauthorized('Invalid refresh token');
    }

    if (existing.revokedAt !== null) {
      await revokeAllUserSessionsOnReplay(
        prisma,
        existing.user,
        existing.familyId,
        request,
        redis,
        accessTtlSeconds,
      );
      throw AppError.unauthorized('Refresh token reuse detected; all sessions revoked');
    }

    const now = new Date();
    if (existing.expiresAt.getTime() <= now.getTime()) {
      throw AppError.unauthorized('Refresh token expired');
    }

    const nextRefreshJti = randomUUID();
    const [nextAccess, nextRefresh] = await Promise.all([
      jwtService.signAccessToken({
        userId: existing.user.id,
        email: existing.user.email,
        role: existing.user.role,
      }),
      jwtService.signRefreshToken({
        userId: existing.user.id,
        familyId: existing.familyId,
        jti: nextRefreshJti,
      }),
    ]);

    const rotated = await prisma.$transaction(async (tx) => {
      const revoked = await tx.refreshToken.updateMany({
        where: { id: existing.id, revokedAt: null, expiresAt: { gt: now } },
        data: { revokedAt: now, replacedByTokenId: nextRefreshJti },
      });

      if (revoked.count !== 1) {
        return false;
      }

      await tx.refreshToken.create({
        data: {
          id: nextRefreshJti,
          userId: existing.user.id,
          familyId: existing.familyId,
          tokenHash: hashTokenSha256(nextRefresh.token),
          expiresAt: nextRefresh.expiresAt,
        },
      });

      return true;
    });

    if (!rotated) {
      await revokeAllUserSessionsOnReplay(
        prisma,
        existing.user,
        existing.familyId,
        request,
        redis,
        accessTtlSeconds,
      );
      throw AppError.unauthorized('Refresh token reuse detected; all sessions revoked');
    }

    const session: AuthSessionResponse = {
      user: toPublicUser(existing.user),
      tokens: {
        accessToken: nextAccess.token,
        refreshToken: nextRefresh.token,
        tokenType: 'Bearer',
        expiresIn: nextAccess.ttlSeconds,
      },
    };

    return reply.code(200).send(session);
  });

  app.post('/api/v1/auth/logout', async (request, reply) => {
    const input = logoutRequestSchema.parse(request.body ?? {});
    const bearerToken = extractBearerToken(request.headers.authorization);
    const now = new Date();

    if (bearerToken !== null) {
      const accessClaims = await jwtService.verifyAccessToken(bearerToken);
      if (input.refreshToken !== undefined) {
        await prisma.refreshToken.updateMany({
          where: {
            tokenHash: hashTokenSha256(input.refreshToken),
            userId: accessClaims.sub,
            revokedAt: null,
          },
          data: { revokedAt: now },
        });
        await revokeAccessJti(redis, accessClaims.jti, accessTtlSeconds);
      } else {
        await prisma.refreshToken.updateMany({
          where: { userId: accessClaims.sub, revokedAt: null },
          data: { revokedAt: now },
        });
        await revokeUserAccessBeforeNow(redis, accessClaims.sub, accessTtlSeconds);
      }

      await writeAuditLog(prisma, {
        actorId: accessClaims.sub,
        actorEmail: accessClaims.email,
        actorRole: accessClaims.role,
        action: AuditAction.AUTH_LOGOUT,
        resourceId: accessClaims.sub,
        metadata: { scope: input.refreshToken !== undefined ? 'single_token' : 'all_sessions' },
        request,
      });

      return reply.code(200).send({ ok: true });
    }

    if (input.refreshToken !== undefined) {
      const refreshClaims = await jwtService.verifyRefreshToken(input.refreshToken);
      const tokenHash = hashTokenSha256(input.refreshToken);
      const revoked = await prisma.refreshToken.updateMany({
        where: { tokenHash, userId: refreshClaims.sub, revokedAt: null },
        data: { revokedAt: now },
      });

      if (revoked.count > 0) {
        const user = await prisma.user.findUnique({
          where: { id: refreshClaims.sub },
          select: { id: true, email: true, role: true },
        });
        await writeAuditLog(prisma, {
          actorId: refreshClaims.sub,
          actorEmail: user?.email ?? null,
          actorRole: user?.role ?? null,
          action: AuditAction.AUTH_LOGOUT,
          resourceId: refreshClaims.sub,
          metadata: { scope: 'refresh_token' },
          request,
        });
      }

      return reply.code(200).send({ ok: true });
    }

    throw AppError.unauthorized('Provide a Bearer access token or refreshToken to log out');
  });

  app.get('/api/v1/auth/me', { preHandler: [authGuards.authenticate] }, async (request, reply) => {
    if (request.user === undefined) {
      throw AppError.unauthorized('Authentication required');
    }

    const user = await prisma.user.findUnique({
      where: { id: request.user.id },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (user === null) {
      throw AppError.unauthorized('Authenticated account no longer exists');
    }

    return reply.code(200).send({ user: toPublicUser(user) });
  });

  if (redis !== undefined) {
    app.post(
      '/api/v1/auth/ws-ticket',
      { preHandler: wsTicketPreHandlers },
      async (request, reply) => {
        if (request.user === undefined) {
          throw AppError.unauthorized('Authentication required');
        }
        const ticket = randomBytes(32).toString('base64url');
        const key = `${WS_TICKET_KEY_PREFIX}${hashTokenSha256(ticket)}`;
        await redis.set(
          key,
          JSON.stringify({
            userId: request.user.id,
            email: request.user.email,
            role: request.user.role,
          }),
          'EX',
          WS_TICKET_TTL_SECONDS,
        );
        return reply.code(200).send({
          ticket,
          expiresInSeconds: WS_TICKET_TTL_SECONDS,
        });
      },
    );
  }
}
