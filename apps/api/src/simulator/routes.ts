import { uuidSchema } from '@canaryforge/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthGuards } from '../auth/guards.js';
import { AuditAction, type PrismaClient } from '../db/prisma.js';
import { AppError } from '../errors/app-error.js';
import type { RateLimiter, RateLimitRuleConfig } from '../security/rate-limit.js';
import { assertSafeEgressUrl } from '../security/ssrf.js';
import {
  chaosConfigPayloadSchema,
  chaosVersionSchema,
  resetChaosPayloadSchema,
  type ChaosControlService,
} from './chaos-control.js';
import { startLoadBurstSchema, type LoadGeneratorInstance } from './load-generator.js';

const projectIdParamsSchema = z.object({
  projectId: uuidSchema,
});

const chaosQuerySchema = z.object({
  version: chaosVersionSchema,
});

export interface RegisterSimulatorRoutesOptions {
  readonly prisma: PrismaClient;
  readonly loadGenerator: LoadGeneratorInstance;
  readonly chaosControl: ChaosControlService;
  readonly authGuards: AuthGuards;
  readonly allowLoopbackEgress?: boolean;
  readonly rateLimiter?: RateLimiter;
  readonly loadStartRateLimit?: RateLimitRuleConfig;
}

function parseProjectId(params: unknown): string {
  const parsed = projectIdParamsSchema.safeParse(params);
  if (!parsed.success) {
    throw AppError.badRequest('Invalid projectId parameter');
  }
  return parsed.data.projectId;
}

async function ensureProject(
  prisma: PrismaClient,
  projectId: string,
): Promise<{ readonly id: string; readonly slug: string }> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, slug: true },
  });
  if (project === null) {
    throw AppError.notFound(`Project "${projectId}" not found`);
  }
  return project;
}

export function registerSimulatorRoutes(
  app: FastifyInstance,
  options: RegisterSimulatorRoutesOptions,
): void {
  const { prisma, loadGenerator, chaosControl, authGuards, rateLimiter, loadStartRateLimit } =
    options;
  const allowLoopbackEgress =
    options.allowLoopbackEgress ?? process.env['NODE_ENV'] !== 'production';
  const requireOperator = [authGuards.authenticate, authGuards.requireRoles('ADMIN', 'DEVELOPER')];
  const loadStartPreHandlers =
    rateLimiter !== undefined && loadStartRateLimit !== undefined
      ? [
          ...requireOperator,
          rateLimiter.limit('load-start', loadStartRateLimit, (req) => {
            const rawParams = req.params as { projectId?: string };
            return `${req.user?.id ?? req.ip}:${rawParams.projectId ?? 'unknown'}`;
          }),
        ]
      : requireOperator;

  app.get(
    '/api/v1/projects/:projectId/simulator/load',
    { preHandler: [authGuards.authenticate] },
    async (request) => {
      const projectId = parseProjectId(request.params);
      await ensureProject(prisma, projectId);
      return { data: loadGenerator.getLoadStatus(projectId) };
    },
  );

  app.post(
    '/api/v1/projects/:projectId/simulator/load/start',
    { preHandler: loadStartPreHandlers },
    async (request) => {
      const projectId = parseProjectId(request.params);
      const project = await ensureProject(prisma, projectId);
      const parsedBody = startLoadBurstSchema.safeParse(request.body ?? {});
      if (!parsedBody.success) {
        throw AppError.validation(
          'Invalid load burst payload',
          parsedBody.error.issues.map((issue) => ({
            field: issue.path.map(String).join('.') || 'body',
            code: issue.code,
            message: issue.message,
          })),
        );
      }

      if (parsedBody.data.targetBaseUrl !== undefined) {
        await assertSafeEgressUrl(parsedBody.data.targetBaseUrl, {
          allowLoopback: allowLoopbackEgress,
        });
      }

      const snapshot = loadGenerator.startLoadBurst(project.id, project.slug, parsedBody.data);

      if (request.user !== undefined) {
        await prisma.auditLog.create({
          data: {
            actorId: request.user.id,
            actorEmail: request.user.email,
            actorRole: request.user.role,
            action: AuditAction.LOAD_TEST_TRIGGERED,
            resourceType: 'Project',
            resourceId: project.id,
            metadata: {
              targetUrl: snapshot.targetUrl,
              durationSeconds: snapshot.durationSeconds,
              targetRps: snapshot.targetRps,
              concurrency: snapshot.concurrency,
              forceVersion: snapshot.forceVersion,
            },
            ipAddress: request.ip,
            requestId: request.id,
          },
        });
      }

      return { data: snapshot };
    },
  );

  app.post(
    '/api/v1/projects/:projectId/simulator/load/stop',
    { preHandler: requireOperator },
    async (request) => {
      const projectId = parseProjectId(request.params);
      await ensureProject(prisma, projectId);
      const snapshot = loadGenerator.stopLoadBurst(projectId);
      return { data: snapshot };
    },
  );

  app.get(
    '/api/v1/projects/:projectId/simulator/chaos',
    { preHandler: [authGuards.authenticate] },
    async (request) => {
      const projectId = parseProjectId(request.params);
      const parsedQuery = chaosQuerySchema.safeParse(request.query ?? {});
      if (!parsedQuery.success) {
        throw AppError.validation(
          'Invalid chaos query parameters',
          parsedQuery.error.issues.map((issue) => ({
            field: issue.path.map(String).join('.') || 'query',
            code: issue.code,
            message: issue.message,
          })),
        );
      }
      const result = await chaosControl.getChaosState(projectId, parsedQuery.data.version);
      return { data: result };
    },
  );

  app.post(
    '/api/v1/projects/:projectId/simulator/chaos',
    { preHandler: requireOperator },
    async (request) => {
      const projectId = parseProjectId(request.params);
      const parsedBody = chaosConfigPayloadSchema.safeParse(request.body ?? {});
      if (!parsedBody.success) {
        throw AppError.validation(
          'Invalid chaos configuration payload',
          parsedBody.error.issues.map((issue) => ({
            field: issue.path.map(String).join('.') || 'body',
            code: issue.code,
            message: issue.message,
          })),
        );
      }
      if (request.user === undefined) {
        throw AppError.unauthorized('Authentication required');
      }
      const result = await chaosControl.setChaosState(projectId, parsedBody.data, {
        actor: request.user,
        ipAddress: request.ip,
        requestId: request.id,
      });
      return { data: result };
    },
  );

  app.post(
    '/api/v1/projects/:projectId/simulator/chaos/reset',
    { preHandler: requireOperator },
    async (request) => {
      const projectId = parseProjectId(request.params);
      const parsedBody = resetChaosPayloadSchema.safeParse(request.body);
      if (!parsedBody.success) {
        throw AppError.validation(
          'Invalid chaos reset payload',
          parsedBody.error.issues.map((issue) => ({
            field: issue.path.map(String).join('.') || 'body',
            code: issue.code,
            message: issue.message,
          })),
        );
      }
      if (request.user === undefined) {
        throw AppError.unauthorized('Authentication required');
      }
      const version = parsedBody.data?.version ?? 'v2';
      const result = await chaosControl.resetChaosState(projectId, version, {
        actor: request.user,
        ipAddress: request.ip,
        requestId: request.id,
      });
      return { data: result };
    },
  );
}
