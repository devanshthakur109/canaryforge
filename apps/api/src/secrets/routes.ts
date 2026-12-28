import {
  createSecretRequestSchema,
  envVarKeySchema,
  updateSecretRequestSchema,
  uuidSchema,
} from '@canaryforge/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthGuards } from '../auth/guards.js';
import { UserRole } from '../db/prisma.js';
import { AppError } from '../errors/app-error.js';
import type { SecretsService } from './service.js';

export interface SecretsRoutesOptions {
  readonly secretsService: SecretsService;
  readonly authGuards: AuthGuards;
}

const projectIdParamsSchema = z.object({
  projectId: uuidSchema,
});

const secretKeyParamsSchema = z.object({
  projectId: uuidSchema,
  key: envVarKeySchema,
});

export function registerSecretsRoutes(app: FastifyInstance, options: SecretsRoutesOptions): void {
  const { secretsService, authGuards } = options;

  app.get(
    '/api/v1/projects/:projectId/secrets',
    { preHandler: [authGuards.authenticate] },
    async (request, reply) => {
      const params = projectIdParamsSchema.parse(request.params);
      const secrets = await secretsService.listSecretsMetadata(params.projectId);
      return reply.code(200).send({ secrets });
    },
  );

  app.post(
    '/api/v1/projects/:projectId/secrets',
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
      const body = createSecretRequestSchema.parse(request.body);
      const result = await secretsService.upsertSecret({
        projectId: params.projectId,
        key: body.key,
        value: body.value,
        description: body.description,
        actor: request.user,
        ipAddress: request.ip,
        requestId: request.id,
      });

      return reply.code(result.created ? 201 : 200).send({ secret: result.secret });
    },
  );

  app.put(
    '/api/v1/projects/:projectId/secrets/:key',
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
      const params = secretKeyParamsSchema.parse(request.params);
      const body = updateSecretRequestSchema.parse(request.body);
      const secret = await secretsService.updateSecretByKey({
        projectId: params.projectId,
        key: params.key,
        value: body.value,
        description: body.description,
        actor: request.user,
        ipAddress: request.ip,
        requestId: request.id,
      });

      return reply.code(200).send({ secret });
    },
  );

  app.delete(
    '/api/v1/projects/:projectId/secrets/:key',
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
      const params = secretKeyParamsSchema.parse(request.params);
      await secretsService.deleteSecretByKey({
        projectId: params.projectId,
        key: params.key,
        actor: request.user,
        ipAddress: request.ip,
        requestId: request.id,
      });

      return reply.code(200).send({ deleted: true, key: params.key });
    },
  );
}
