import {
  createReleaseRequestSchema,
  httpUrlSchema,
  paginationQuerySchema,
  portSchema,
  releaseStatusSchema,
  uuidSchema,
} from '@canaryforge/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthGuards } from '../auth/guards.js';
import { UserRole } from '../db/prisma.js';
import { AppError } from '../errors/app-error.js';
import type { ReleasesService } from './service.js';

export interface ReleaseRoutesOptions {
  readonly releasesService: ReleasesService;
  readonly authGuards: AuthGuards;
}

const projectIdParamsSchema = z.object({
  projectId: uuidSchema,
});

const releaseIdParamsSchema = z.object({
  projectId: uuidSchema,
  releaseId: uuidSchema,
});

const updateReleaseRequestSchema = z
  .object({
    status: releaseStatusSchema.optional(),
    imageTag: z.string().trim().min(1).max(255).nullable().optional(),
    containerId: z.string().trim().min(1).max(128).nullable().optional(),
    containerName: z.string().trim().min(1).max(128).nullable().optional(),
    hostPort: portSchema.nullable().optional(),
    internalUrl: httpUrlSchema.nullable().optional(),
    errorMessage: z.string().trim().max(1000).nullable().optional(),
  })
  .refine((value) => Object.values(value).some((entry) => entry !== undefined), {
    error: 'At least one field must be provided for update',
  });

export function registerReleaseRoutes(app: FastifyInstance, options: ReleaseRoutesOptions): void {
  const { releasesService, authGuards } = options;

  app.get(
    '/api/v1/projects/:projectId/releases',
    { preHandler: [authGuards.authenticate] },
    async (request, reply) => {
      const params = projectIdParamsSchema.parse(request.params);
      const query = paginationQuerySchema.parse(request.query);
      const result = await releasesService.listReleases(params.projectId, query);
      return reply.code(200).send(result);
    },
  );

  app.get(
    '/api/v1/projects/:projectId/releases/:releaseId',
    { preHandler: [authGuards.authenticate] },
    async (request, reply) => {
      const params = releaseIdParamsSchema.parse(request.params);
      const release = await releasesService.getRelease(params.projectId, params.releaseId);
      return reply.code(200).send({ release });
    },
  );

  app.post(
    '/api/v1/projects/:projectId/releases',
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
      const params = projectIdParamsSchema.parse(request.params);
      const data = createReleaseRequestSchema.parse(request.body);
      const release = await releasesService.createRelease({
        projectId: params.projectId,
        data,
        ctx: { actor: request.user, ipAddress: request.ip, requestId: request.id },
      });
      return reply.code(201).send({ release });
    },
  );

  app.patch(
    '/api/v1/projects/:projectId/releases/:releaseId',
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
      const params = releaseIdParamsSchema.parse(request.params);
      const data = updateReleaseRequestSchema.parse(request.body);
      const release = await releasesService.updateRelease({
        projectId: params.projectId,
        releaseId: params.releaseId,
        data,
        ctx: { actor: request.user, ipAddress: request.ip, requestId: request.id },
      });
      return reply.code(200).send({ release });
    },
  );
}
