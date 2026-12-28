import { httpPathSchema, uuidSchema } from '@canaryforge/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthGuards } from '../auth/guards.js';
import { UserRole } from '../db/prisma.js';
import { AppError } from '../errors/app-error.js';
import type { ContainerLifecycleService, HealthcheckOverride } from './lifecycle.js';

export interface LifecycleRoutesOptions {
  readonly lifecycleService: ContainerLifecycleService;
  readonly authGuards: AuthGuards;
}

const releaseParamsSchema = z.object({
  projectId: uuidSchema,
  releaseId: uuidSchema,
});

const logsQuerySchema = z.object({
  tail: z.coerce.number().int().min(1).max(1_000).default(100),
});

const startContainerBodySchema = z
  .object({
    healthcheck: z
      .object({
        path: httpPathSchema.optional(),
        intervalMs: z.number().int().min(100).max(30_000).optional(),
        timeoutMs: z.number().int().min(200).max(30_000).optional(),
        retries: z.number().int().min(1).max(60).optional(),
      })
      .optional(),
    extraEnv: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string().max(4_096)).optional(),
  })
  .optional();

export function registerLifecycleRoutes(
  app: FastifyInstance,
  options: LifecycleRoutesOptions,
): void {
  const { lifecycleService, authGuards } = options;

  app.post(
    '/api/v1/projects/:projectId/releases/:releaseId/start',
    {
      preHandler: [
        authGuards.authenticate,
        authGuards.requireRoles(UserRole.ADMIN, UserRole.DEVELOPER),
      ],
    },
    async (request, reply) => {
      if (request.user === undefined) {
        throw AppError.unauthorized('Authentication required');
      }

      const params = releaseParamsSchema.parse(request.params);
      const body = startContainerBodySchema.parse(request.body);

      const healthcheck: HealthcheckOverride | undefined =
        body?.healthcheck !== undefined
          ? {
              ...(body.healthcheck.path !== undefined ? { path: body.healthcheck.path } : {}),
              ...(body.healthcheck.intervalMs !== undefined
                ? { intervalMs: body.healthcheck.intervalMs }
                : {}),
              ...(body.healthcheck.timeoutMs !== undefined
                ? { timeoutMs: body.healthcheck.timeoutMs }
                : {}),
              ...(body.healthcheck.retries !== undefined
                ? { retries: body.healthcheck.retries }
                : {}),
            }
          : undefined;

      const container = await lifecycleService.startReleaseContainer({
        projectId: params.projectId,
        releaseId: params.releaseId,
        ctx: { actor: request.user, ipAddress: request.ip, requestId: request.id },
        ...(healthcheck !== undefined ? { healthcheck } : {}),
        ...(body?.extraEnv !== undefined ? { extraEnv: body.extraEnv } : {}),
      });

      return reply.code(200).send({ container });
    },
  );

  app.post(
    '/api/v1/projects/:projectId/releases/:releaseId/stop',
    {
      preHandler: [
        authGuards.authenticate,
        authGuards.requireRoles(UserRole.ADMIN, UserRole.DEVELOPER),
      ],
    },
    async (request, reply) => {
      if (request.user === undefined) {
        throw AppError.unauthorized('Authentication required');
      }

      const params = releaseParamsSchema.parse(request.params);
      const result = await lifecycleService.stopReleaseContainer({
        projectId: params.projectId,
        releaseId: params.releaseId,
        ctx: { actor: request.user, ipAddress: request.ip, requestId: request.id },
      });

      return reply.code(200).send({ stopped: true, ...result });
    },
  );

  app.get(
    '/api/v1/projects/:projectId/releases/:releaseId/container',
    { preHandler: [authGuards.authenticate] },
    async (request, reply) => {
      const params = releaseParamsSchema.parse(request.params);
      const container = await lifecycleService.getContainerStatus(
        params.projectId,
        params.releaseId,
      );
      return reply.code(200).send({ container });
    },
  );

  app.get(
    '/api/v1/projects/:projectId/releases/:releaseId/logs',
    { preHandler: [authGuards.authenticate] },
    async (request, reply) => {
      const params = releaseParamsSchema.parse(request.params);
      const query = logsQuerySchema.parse(request.query);
      const logs = await lifecycleService.getContainerLogs(
        params.projectId,
        params.releaseId,
        query.tail,
      );
      return reply.code(200).send(logs);
    },
  );

  app.post(
    '/api/v1/admin/docker/cleanup-orphans',
    { preHandler: [authGuards.authenticate, authGuards.requireRoles(UserRole.ADMIN)] },
    async (request, reply) => {
      const result = await lifecycleService.cleanupOrphanContainers();
      request.log.info(
        {
          removedCount: result.removed.length,
          preservedCount: result.preserved,
          errorCount: result.errors.length,
        },
        'Orphan container cleanup completed',
      );
      return reply.code(200).send({ result });
    },
  );
}
