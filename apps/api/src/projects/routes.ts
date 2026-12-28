import {
  createProjectRequestSchema,
  paginationQuerySchema,
  updateProjectRequestSchema,
  uuidSchema,
} from '@canaryforge/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthGuards } from '../auth/guards.js';
import { UserRole } from '../db/prisma.js';
import { AppError } from '../errors/app-error.js';
import { assertSafeEgressUrl } from '../security/ssrf.js';
import { parseAndValidateCanaryYaml, validateCanaryYamlRequestSchema } from './canary-yaml.js';
import type { ProjectsService } from './service.js';

export interface ProjectRoutesOptions {
  readonly projectsService: ProjectsService;
  readonly authGuards: AuthGuards;
  readonly allowLoopbackEgress?: boolean;
}

const projectIdParamsSchema = z.object({
  projectId: uuidSchema,
});

const projectIdOrSlugParamsSchema = z.object({
  idOrSlug: z.string().trim().min(1).max(128),
});

export function registerProjectRoutes(app: FastifyInstance, options: ProjectRoutesOptions): void {
  const { projectsService, authGuards } = options;
  const allowLoopbackEgress =
    options.allowLoopbackEgress ?? process.env['NODE_ENV'] !== 'production';

  app.post(
    '/api/v1/canary-config/validate',
    { preHandler: [authGuards.authenticate] },
    async (request, reply) => {
      const body = validateCanaryYamlRequestSchema.parse(request.body);
      const config = parseAndValidateCanaryYaml(body.yaml);
      if (config.notifications?.webhookUrl !== undefined) {
        await assertSafeEgressUrl(config.notifications.webhookUrl, {
          allowLoopback: allowLoopbackEgress,
        });
      }
      return reply.code(200).send({ valid: true, config });
    },
  );

  app.get('/api/v1/projects', { preHandler: [authGuards.authenticate] }, async (request, reply) => {
    const query = paginationQuerySchema.parse(request.query);
    const result = await projectsService.listProjects(query);
    return reply.code(200).send(result);
  });

  app.get(
    '/api/v1/projects/:idOrSlug',
    { preHandler: [authGuards.authenticate] },
    async (request, reply) => {
      const params = projectIdOrSlugParamsSchema.parse(request.params);
      const project = await projectsService.getProject(params.idOrSlug);
      return reply.code(200).send({ project });
    },
  );

  app.post(
    '/api/v1/projects',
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
      const data = createProjectRequestSchema.parse(request.body);
      const project = await projectsService.createProject({
        data,
        ctx: { actor: request.user, ipAddress: request.ip, requestId: request.id },
      });
      return reply.code(201).send({ project });
    },
  );

  app.patch(
    '/api/v1/projects/:projectId',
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
      const data = updateProjectRequestSchema.parse(request.body);
      const project = await projectsService.updateProject({
        projectId: params.projectId,
        data,
        ctx: { actor: request.user, ipAddress: request.ip, requestId: request.id },
      });
      return reply.code(200).send({ project });
    },
  );

  app.put(
    '/api/v1/projects/:projectId/canary-config',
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
      const body = validateCanaryYamlRequestSchema.parse(request.body);
      const parsedCfg = parseAndValidateCanaryYaml(body.yaml);
      if (parsedCfg.notifications?.webhookUrl !== undefined) {
        await assertSafeEgressUrl(parsedCfg.notifications.webhookUrl, {
          allowLoopback: allowLoopbackEgress,
        });
      }
      const result = await projectsService.applyCanaryConfig({
        projectId: params.projectId,
        yaml: body.yaml,
        ctx: { actor: request.user, ipAddress: request.ip, requestId: request.id },
      });
      return reply.code(200).send(result);
    },
  );

  app.delete(
    '/api/v1/projects/:projectId',
    {
      preHandler: [authGuards.authenticate, authGuards.requireRoles(UserRole.ADMIN)],
    },
    async (request, reply) => {
      if (request.user === undefined) {
        throw AppError.unauthorized('Authentication required');
      }
      const params = projectIdParamsSchema.parse(request.params);
      await projectsService.deleteProject({
        projectId: params.projectId,
        ctx: { actor: request.user, ipAddress: request.ip, requestId: request.id },
      });
      return reply.code(200).send({ deleted: true, projectId: params.projectId });
    },
  );
}
