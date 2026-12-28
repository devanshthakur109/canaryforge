import { uuidSchema, type BuildLogEvent } from '@canaryforge/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthGuards } from '../auth/guards.js';
import { UserRole, type PrismaClient } from '../db/prisma.js';
import { AppError } from '../errors/app-error.js';
import type { BuildLogBus, BuildLogSubscription } from './build-logs.js';
import type { DockerBuilder } from './builder.js';

export interface BuildRoutesOptions {
  readonly prisma: PrismaClient;
  readonly builder: DockerBuilder;
  readonly logBus: BuildLogBus;
  readonly authGuards: AuthGuards;
  readonly sseHeartbeatMs?: number;
}

const DEFAULT_SSE_HEARTBEAT_MS = 15_000;

const releaseParamsSchema = z.object({
  projectId: uuidSchema,
  releaseId: uuidSchema,
});

// Intentionally accepts raw strings so path-traversal attempts reach resolveAndValidateBuildPaths cleanly.
const triggerBuildBodySchema = z
  .object({
    buildContext: z.string().trim().min(1).max(256).optional(),
    dockerfilePath: z.string().trim().min(1).max(256).optional(),
  })
  .optional();

function formatSseFrame(eventName: string, payload: unknown): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
}

export function registerBuildRoutes(app: FastifyInstance, options: BuildRoutesOptions): void {
  const { prisma, builder, logBus, authGuards } = options;
  const heartbeatMs = options.sseHeartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS;

  app.post(
    '/api/v1/projects/:projectId/releases/:releaseId/build',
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
      const body = triggerBuildBodySchema.parse(request.body);

      const handle = await builder.startReleaseBuild({
        projectId: params.projectId,
        releaseId: params.releaseId,
        buildContext: body?.buildContext,
        dockerfilePath: body?.dockerfilePath,
        ctx: {
          actor: request.user,
          ipAddress: request.ip,
          requestId: request.id,
        },
      });

      void handle.completion.catch((error: unknown) => {
        request.log.error({ err: error, releaseId: handle.releaseId }, 'Background build error');
      });

      return reply.code(202).send({
        releaseId: handle.releaseId,
        projectId: handle.projectId,
        imageTag: handle.imageTag,
        streamId: handle.streamId,
        streamUrl: handle.streamUrl,
        status: 'BUILDING',
      });
    },
  );

  app.get(
    '/api/v1/projects/:projectId/releases/:releaseId/build/logs',
    { preHandler: [authGuards.authenticate] },
    async (request, reply) => {
      const params = releaseParamsSchema.parse(request.params);

      const release = await prisma.release.findFirst({
        where: { id: params.releaseId, projectId: params.projectId },
        select: { id: true },
      });
      if (release === null) {
        throw AppError.notFound('Project or release not found');
      }

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Request-Id': request.id,
      });
      res.flushHeaders();
      res.write(': connected\n\n');

      const streamState = { closed: false };
      let subscription: BuildLogSubscription | undefined;
      let heartbeatTimer: NodeJS.Timeout | undefined;

      const writeSafe = (chunk: string): void => {
        if (streamState.closed || res.destroyed || res.writableEnded) {
          return;
        }
        res.write(chunk);
      };

      const teardown = (): void => {
        if (streamState.closed) {
          return;
        }
        streamState.closed = true;
        if (heartbeatTimer !== undefined) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = undefined;
        }
        if (subscription !== undefined) {
          const activeSub = subscription;
          subscription = undefined;
          void activeSub.close();
        }
        if (!res.destroyed && !res.writableEnded) {
          res.end();
        }
      };

      request.raw.once('close', teardown);

      heartbeatTimer = setInterval(() => {
        writeSafe(`: heartbeat ${new Date().toISOString()}\n\n`);
      }, heartbeatMs);
      heartbeatTimer.unref();

      const onEvent = (event: BuildLogEvent): void => {
        writeSafe(formatSseFrame('log', event));
        if (event.done === true) {
          writeSafe(
            formatSseFrame('complete', {
              releaseId: event.releaseId,
              status: event.status ?? 'SUCCEEDED',
              timestamp: event.timestamp,
            }),
          );
          teardown();
        }
      };

      try {
        subscription = await logBus.subscribe({
          releaseId: params.releaseId,
          onEvent,
          onError: (error) => {
            request.log.warn({ err: error, releaseId: params.releaseId }, 'Build log Redis error');
          },
        });
        if (streamState.closed) {
          await subscription.close();
        }
      } catch (error: unknown) {
        request.log.error(
          { err: error, releaseId: params.releaseId },
          'Failed to subscribe to build log stream',
        );
        teardown();
      }
    },
  );
}
