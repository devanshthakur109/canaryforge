import { httpUrlSchema, uuidSchema, weightSchema } from '@canaryforge/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthGuards } from '../auth/guards.js';
import type { PrismaClient } from '../db/prisma.js';
import { AppError } from '../errors/app-error.js';
import { assertSafeEgressUrl } from '../security/ssrf.js';
import type { RollbackEngineInstance } from './rollback-engine.js';
import type { CanaryStateMachineInstance } from './state-machine.js';

const projectIdParamsSchema = z.object({
  projectId: uuidSchema,
});

const incidentParamsSchema = z.object({
  projectId: uuidSchema,
  incidentId: uuidSchema,
});

const emergencyRollbackBodySchema = z
  .object({
    reason: z.string().trim().min(1).max(500).optional(),
    webhookUrl: httpUrlSchema.optional(),
  })
  .optional();

const updateTrafficWeightsBodySchema = z
  .object({
    v1Weight: weightSchema,
    v2Weight: weightSchema,
  })
  .superRefine((body, ctx) => {
    if (body.v1Weight + body.v2Weight !== 100) {
      ctx.addIssue({
        code: 'custom',
        path: ['v2Weight'],
        message: 'v1Weight + v2Weight must equal 100',
      });
    }
  });

export interface RegisterCanaryRoutesOptions {
  readonly stateMachine: CanaryStateMachineInstance;
  readonly authGuards: AuthGuards;
  readonly rollbackEngine?: RollbackEngineInstance;
  readonly prisma?: PrismaClient;
  readonly allowLoopbackEgress?: boolean;
}

function parseProjectId(params: unknown): string {
  const parsed = projectIdParamsSchema.safeParse(params);
  if (!parsed.success) {
    throw AppError.badRequest('Invalid projectId parameter');
  }
  return parsed.data.projectId;
}

function parseIncidentParams(params: unknown): {
  readonly projectId: string;
  readonly incidentId: string;
} {
  const parsed = incidentParamsSchema.safeParse(params);
  if (!parsed.success) {
    throw AppError.badRequest('Invalid projectId or incidentId parameter');
  }
  return parsed.data;
}

export function registerCanaryRoutes(
  app: FastifyInstance,
  options: RegisterCanaryRoutesOptions,
): void {
  const { stateMachine, authGuards, rollbackEngine, prisma } = options;
  const allowLoopbackEgress =
    options.allowLoopbackEgress ?? process.env['NODE_ENV'] !== 'production';
  const requireOperator = [authGuards.authenticate, authGuards.requireRoles('ADMIN', 'DEVELOPER')];

  app.get(
    '/api/v1/projects/:projectId/canary',
    { preHandler: [authGuards.authenticate] },
    async (request) => {
      const projectId = parseProjectId(request.params);
      const status = await stateMachine.getRolloutStatus(projectId);
      return { data: status };
    },
  );

  app.post(
    '/api/v1/projects/:projectId/canary/start',
    { preHandler: requireOperator },
    async (request) => {
      const projectId = parseProjectId(request.params);
      const status = await stateMachine.startCanaryRollout(projectId, request.user?.id);
      return { data: status };
    },
  );

  app.post(
    '/api/v1/projects/:projectId/canary/promote',
    { preHandler: requireOperator },
    async (request) => {
      const projectId = parseProjectId(request.params);
      const status = await stateMachine.promoteCanary(projectId, request.user?.id);
      return { data: status };
    },
  );

  app.post(
    '/api/v1/projects/:projectId/canary/pause',
    { preHandler: requireOperator },
    async (request) => {
      const projectId = parseProjectId(request.params);
      const status = await stateMachine.pauseCanary(projectId, request.user?.id);
      return { data: status };
    },
  );

  app.post(
    '/api/v1/projects/:projectId/canary/resume',
    { preHandler: requireOperator },
    async (request) => {
      const projectId = parseProjectId(request.params);
      const status = await stateMachine.resumeCanary(projectId, request.user?.id);
      return { data: status };
    },
  );

  app.put(
    '/api/v1/projects/:projectId/traffic',
    { preHandler: requireOperator },
    async (request) => {
      const projectId = parseProjectId(request.params);
      const parsedBody = updateTrafficWeightsBodySchema.safeParse(request.body);
      if (!parsedBody.success) {
        throw AppError.validation(
          'Invalid traffic weights payload',
          parsedBody.error.issues.map((issue) => ({
            field: issue.path.map(String).join('.') || 'body',
            code: issue.code,
            message: issue.message,
          })),
        );
      }
      const status = await stateMachine.updateTrafficWeights(
        projectId,
        parsedBody.data.v1Weight,
        parsedBody.data.v2Weight,
        request.user?.id,
      );
      return { data: status };
    },
  );

  if (rollbackEngine !== undefined) {
    app.post(
      '/api/v1/projects/:projectId/canary/rollback',
      { preHandler: requireOperator },
      async (request) => {
        const projectId = parseProjectId(request.params);
        const parsedBody = emergencyRollbackBodySchema.safeParse(request.body);
        if (!parsedBody.success) {
          throw AppError.validation(
            'Invalid rollback request payload',
            parsedBody.error.issues.map((issue) => ({
              field: issue.path.map(String).join('.') || 'body',
              code: issue.code,
              message: issue.message,
            })),
          );
        }
        if (parsedBody.data?.webhookUrl !== undefined) {
          await assertSafeEgressUrl(parsedBody.data.webhookUrl, {
            allowLoopback: allowLoopbackEgress,
          });
        }
        const result = await rollbackEngine.executeRollback({
          projectId,
          triggerType: 'MANUAL_EMERGENCY',
          ...(request.user?.id !== undefined ? { actorUserId: request.user.id } : {}),
          ...(parsedBody.data?.reason !== undefined ? { reason: parsedBody.data.reason } : {}),
          ...(parsedBody.data?.webhookUrl !== undefined
            ? { webhookUrl: parsedBody.data.webhookUrl }
            : {}),
        });
        return {
          data: {
            incident: result.incident,
            trafficCutoverMs: result.trafficCutoverMs,
            rollbackDurationMs: result.rollbackDurationMs,
            quarantinedReleaseId: result.quarantinedReleaseId,
            webhookDelivered: result.webhookDelivered,
            webhookAttempts: result.webhookAttempts,
            proxySynced: result.proxySynced,
            ...(result.proxySyncError !== undefined
              ? { proxySyncError: result.proxySyncError }
              : {}),
          },
        };
      },
    );
  }

  if (prisma !== undefined) {
    app.get(
      '/api/v1/projects/:projectId/incidents',
      { preHandler: [authGuards.authenticate] },
      async (request) => {
        const projectId = parseProjectId(request.params);
        const project = await prisma.project.findUnique({
          where: { id: projectId },
          select: { id: true },
        });
        if (project === null) {
          throw AppError.notFound(`Project "${projectId}" not found`);
        }
        const incidents = await prisma.incident.findMany({
          where: { projectId },
          orderBy: { detectedAt: 'desc' },
        });
        return { data: incidents };
      },
    );

    app.get(
      '/api/v1/projects/:projectId/incidents/:incidentId',
      { preHandler: [authGuards.authenticate] },
      async (request) => {
        const { projectId, incidentId } = parseIncidentParams(request.params);
        const incident = await prisma.incident.findFirst({
          where: { id: incidentId, projectId },
        });
        if (incident === null) {
          throw AppError.notFound(`Incident "${incidentId}" not found`);
        }
        return { data: incident };
      },
    );
  }
}
