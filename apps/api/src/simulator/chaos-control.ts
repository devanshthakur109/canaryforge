import { z } from 'zod';
import type { AuthenticatedUser } from '../auth/guards.js';
import { AuditAction, ReleaseStatus, ReleaseTrack, type PrismaClient } from '../db/prisma.js';
import { AppError } from '../errors/app-error.js';

const DEFAULT_CHAOS_TIMEOUT_MS = 3_000;
const RUNNABLE_STATUSES: readonly ReleaseStatus[] = [
  ReleaseStatus.HEALTHY,
  ReleaseStatus.CANARY,
  ReleaseStatus.PROMOTED,
];

export const chaosVersionSchema = z.enum(['v1', 'v2']).default('v2');

export const chaosConfigPayloadSchema = z.object({
  version: chaosVersionSchema,
  errorRate: z.number().min(0).max(1).default(0),
  latencyMs: z.number().int().min(0).max(5_000).default(0),
  memoryMb: z.number().int().min(0).max(128).default(0),
  failHealth: z.boolean().default(false),
});

export const resetChaosPayloadSchema = z
  .object({
    version: chaosVersionSchema,
  })
  .optional();

export type ChaosTargetVersion = z.infer<typeof chaosVersionSchema>;
export type ChaosConfigPayload = z.infer<typeof chaosConfigPayloadSchema>;

export interface ChaosAuditContext {
  readonly actor: AuthenticatedUser;
  readonly ipAddress: string;
  readonly requestId: string;
}

export interface ChaosControlResult {
  readonly projectId: string;
  readonly releaseId: string;
  readonly version: ChaosTargetVersion;
  readonly releaseVersion: string;
  readonly hostPort: number;
  readonly chaos: unknown;
}

export interface ChaosControlOptions {
  readonly prisma: PrismaClient;
  readonly requestTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface ChaosControlService {
  readonly getChaosState: (
    projectId: string,
    version: ChaosTargetVersion,
  ) => Promise<ChaosControlResult>;
  readonly setChaosState: (
    projectId: string,
    payload: ChaosConfigPayload,
    ctx: ChaosAuditContext,
  ) => Promise<ChaosControlResult>;
  readonly resetChaosState: (
    projectId: string,
    version: ChaosTargetVersion,
    ctx: ChaosAuditContext,
  ) => Promise<ChaosControlResult>;
}

interface ResolvedChaosRelease {
  readonly id: string;
  readonly version: string;
  readonly hostPort: number;
}

async function resolveActiveReleaseForVersion(
  prisma: PrismaClient,
  projectId: string,
  version: ChaosTargetVersion,
): Promise<ResolvedChaosRelease> {
  const track = version === 'v1' ? ReleaseTrack.V1 : ReleaseTrack.V2;
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      id: true,
      activeStableRelease: {
        select: { id: true, version: true, status: true, hostPort: true },
      },
      activeCanaryRelease: {
        select: { id: true, version: true, status: true, hostPort: true },
      },
      releases: {
        where: { track },
        orderBy: [{ startedAt: 'desc' }, { updatedAt: 'desc' }],
        take: 1,
        select: { id: true, version: true, status: true, hostPort: true },
      },
    },
  });

  if (project === null) {
    throw AppError.notFound(`Project "${projectId}" not found`);
  }

  const preferred = version === 'v1' ? project.activeStableRelease : project.activeCanaryRelease;
  const release = preferred ?? project.releases[0] ?? null;

  if (release === null) {
    throw AppError.notFound(`No ${version} release exists for project "${projectId}"`);
  }

  if (!RUNNABLE_STATUSES.includes(release.status) || release.hostPort === null) {
    throw AppError.conflict(
      `Release ${release.version} (${version}) is not currently running with an assigned host port`,
    );
  }

  return {
    id: release.id,
    version: release.version,
    hostPort: release.hostPort,
  };
}

async function callContainerChaosEndpoint(
  fetchImpl: typeof fetch,
  url: string,
  method: 'GET' | 'POST',
  timeoutMs: number,
  body?: unknown,
): Promise<unknown> {
  try {
    const response = await fetchImpl(url, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      throw new AppError({
        statusCode: 502,
        code: 'DEPENDENCY_UNAVAILABLE',
        message: `Release chaos endpoint returned HTTP ${String(response.status)}`,
        expose: true,
      });
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      return await response.json();
    }
    return { status: 'ok', text: await response.text() };
  } catch (error: unknown) {
    if (error instanceof AppError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : 'Upstream connection failed';
    throw new AppError({
      statusCode: 502,
      code: 'DEPENDENCY_UNAVAILABLE',
      message: `Failed to reach release container chaos endpoint (${detail})`,
      expose: true,
      cause: error,
    });
  }
}

export function createChaosControlService(options: ChaosControlOptions): ChaosControlService {
  const { prisma } = options;
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_CHAOS_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const getChaosState = async (
    projectId: string,
    version: ChaosTargetVersion,
  ): Promise<ChaosControlResult> => {
    const release = await resolveActiveReleaseForVersion(prisma, projectId, version);
    const chaos = await callContainerChaosEndpoint(
      fetchImpl,
      `http://127.0.0.1:${String(release.hostPort)}/chaos`,
      'GET',
      timeoutMs,
    );
    return {
      projectId,
      releaseId: release.id,
      version,
      releaseVersion: release.version,
      hostPort: release.hostPort,
      chaos,
    };
  };

  const setChaosState = async (
    projectId: string,
    payload: ChaosConfigPayload,
    ctx: ChaosAuditContext,
  ): Promise<ChaosControlResult> => {
    const release = await resolveActiveReleaseForVersion(prisma, projectId, payload.version);
    const chaosBody = {
      errorRate: payload.errorRate,
      latencyMs: payload.latencyMs,
      memoryMb: payload.memoryMb,
      failHealth: payload.failHealth,
    };
    const chaos = await callContainerChaosEndpoint(
      fetchImpl,
      `http://127.0.0.1:${String(release.hostPort)}/chaos`,
      'POST',
      timeoutMs,
      chaosBody,
    );

    await prisma.auditLog.create({
      data: {
        actorId: ctx.actor.id,
        actorEmail: ctx.actor.email,
        actorRole: ctx.actor.role,
        action: AuditAction.CHAOS_UPDATED,
        resourceType: 'Release',
        resourceId: release.id,
        metadata: {
          projectId,
          operation: 'SET_CHAOS',
          version: payload.version,
          ...chaosBody,
        },
        ipAddress: ctx.ipAddress,
        requestId: ctx.requestId,
      },
    });

    return {
      projectId,
      releaseId: release.id,
      version: payload.version,
      releaseVersion: release.version,
      hostPort: release.hostPort,
      chaos,
    };
  };

  const resetChaosState = async (
    projectId: string,
    version: ChaosTargetVersion,
    ctx: ChaosAuditContext,
  ): Promise<ChaosControlResult> => {
    const release = await resolveActiveReleaseForVersion(prisma, projectId, version);
    const chaos = await callContainerChaosEndpoint(
      fetchImpl,
      `http://127.0.0.1:${String(release.hostPort)}/chaos/reset`,
      'POST',
      timeoutMs,
    );

    await prisma.auditLog.create({
      data: {
        actorId: ctx.actor.id,
        actorEmail: ctx.actor.email,
        actorRole: ctx.actor.role,
        action: AuditAction.CHAOS_UPDATED,
        resourceType: 'Release',
        resourceId: release.id,
        metadata: {
          projectId,
          operation: 'RESET_CHAOS',
          version,
        },
        ipAddress: ctx.ipAddress,
        requestId: ctx.requestId,
      },
    });

    return {
      projectId,
      releaseId: release.id,
      version,
      releaseVersion: release.version,
      hostPort: release.hostPort,
      chaos,
    };
  };

  return {
    getChaosState,
    setChaosState,
    resetChaosState,
  };
}
