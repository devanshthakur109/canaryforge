import type {
  CreateReleaseRequest,
  PaginatedMeta,
  PaginationQuery,
  Release,
} from '@canaryforge/shared';
import type { AuthenticatedUser } from '../auth/guards.js';
import {
  AuditAction,
  Prisma,
  ReleaseStatus,
  type PrismaClient,
  type ReleaseTrack,
} from '../db/prisma.js';
import { AppError } from '../errors/app-error.js';

export interface ReleaseAuditContext {
  readonly actor: AuthenticatedUser;
  readonly ipAddress: string;
  readonly requestId: string;
}

export interface UpdateReleaseInput {
  readonly status?: ReleaseStatus | undefined;
  readonly imageTag?: string | null | undefined;
  readonly containerId?: string | null | undefined;
  readonly containerName?: string | null | undefined;
  readonly hostPort?: number | null | undefined;
  readonly internalUrl?: string | null | undefined;
  readonly errorMessage?: string | null | undefined;
}

export const ALLOWED_RELEASE_TRANSITIONS: Readonly<
  Record<ReleaseStatus, readonly ReleaseStatus[]>
> = {
  PENDING: [
    ReleaseStatus.BUILDING,
    ReleaseStatus.STARTING,
    ReleaseStatus.STOPPED,
    ReleaseStatus.FAILED,
  ],
  BUILDING: [
    ReleaseStatus.BUILT,
    ReleaseStatus.STARTING,
    ReleaseStatus.HEALTHY,
    ReleaseStatus.STOPPED,
    ReleaseStatus.FAILED,
  ],
  BUILT: [
    ReleaseStatus.BUILDING,
    ReleaseStatus.STARTING,
    ReleaseStatus.HEALTHY,
    ReleaseStatus.STOPPED,
    ReleaseStatus.FAILED,
  ],
  STARTING: [ReleaseStatus.HEALTHY, ReleaseStatus.STOPPED, ReleaseStatus.FAILED],
  HEALTHY: [
    ReleaseStatus.CANARY,
    ReleaseStatus.PROMOTED,
    ReleaseStatus.QUARANTINED,
    ReleaseStatus.STOPPED,
    ReleaseStatus.FAILED,
  ],
  CANARY: [
    ReleaseStatus.PROMOTED,
    ReleaseStatus.QUARANTINED,
    ReleaseStatus.STOPPED,
    ReleaseStatus.FAILED,
  ],
  PROMOTED: [ReleaseStatus.HEALTHY, ReleaseStatus.QUARANTINED, ReleaseStatus.STOPPED],
  QUARANTINED: [ReleaseStatus.STOPPED],
  STOPPED: [ReleaseStatus.PENDING, ReleaseStatus.STARTING],
  FAILED: [ReleaseStatus.PENDING, ReleaseStatus.BUILDING, ReleaseStatus.STOPPED],
};

interface ReleaseRow {
  readonly id: string;
  readonly projectId: string;
  readonly version: string;
  readonly track: ReleaseTrack;
  readonly status: ReleaseStatus;
  readonly imageTag: string | null;
  readonly containerId: string | null;
  readonly containerName: string | null;
  readonly hostPort: number | null;
  readonly internalUrl: string | null;
  readonly errorMessage: string | null;
  readonly createdById: string;
  readonly startedAt: Date | null;
  readonly promotedAt: Date | null;
  readonly stoppedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

const RELEASE_SELECT = {
  id: true,
  projectId: true,
  version: true,
  track: true,
  status: true,
  imageTag: true,
  containerId: true,
  containerName: true,
  hostPort: true,
  internalUrl: true,
  errorMessage: true,
  createdById: true,
  startedAt: true,
  promotedAt: true,
  stoppedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

function toReleaseDto(row: ReleaseRow): Release {
  return {
    id: row.id,
    projectId: row.projectId,
    version: row.version,
    track: row.track,
    status: row.status,
    imageTag: row.imageTag,
    containerId: row.containerId,
    containerName: row.containerName,
    hostPort: row.hostPort,
    internalUrl: row.internalUrl,
    errorMessage: row.errorMessage,
    createdById: row.createdById,
    startedAt: row.startedAt?.toISOString() ?? null,
    promotedAt: row.promotedAt?.toISOString() ?? null,
    stoppedAt: row.stoppedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function auditActionForStatus(status: ReleaseStatus | undefined): AuditAction {
  switch (status) {
    case ReleaseStatus.PROMOTED:
      return AuditAction.RELEASE_PROMOTED;
    case ReleaseStatus.QUARANTINED:
      return AuditAction.RELEASE_QUARANTINED;
    case ReleaseStatus.STOPPED:
      return AuditAction.RELEASE_STOPPED;
    default:
      return AuditAction.RELEASE_DEPLOYED;
  }
}

export interface ReleasesService {
  listReleases(
    projectId: string,
    pagination: PaginationQuery,
  ): Promise<{ items: Release[]; meta: PaginatedMeta }>;
  getRelease(projectId: string, releaseId: string): Promise<Release>;
  createRelease(input: {
    readonly projectId: string;
    readonly data: CreateReleaseRequest;
    readonly ctx: ReleaseAuditContext;
  }): Promise<Release>;
  updateRelease(input: {
    readonly projectId: string;
    readonly releaseId: string;
    readonly data: UpdateReleaseInput;
    readonly ctx: ReleaseAuditContext;
  }): Promise<Release>;
}

export function createReleasesService(prisma: PrismaClient): ReleasesService {
  async function assertProjectExists(projectId: string): Promise<void> {
    const exists = await prisma.project.findUnique({
      where: { id: projectId },
      select: { id: true },
    });
    if (exists === null) {
      throw AppError.notFound('Project not found');
    }
  }

  return {
    async listReleases(
      projectId: string,
      pagination: PaginationQuery,
    ): Promise<{ items: Release[]; meta: PaginatedMeta }> {
      await assertProjectExists(projectId);
      const skip = (pagination.page - 1) * pagination.pageSize;
      const [rows, total] = await Promise.all([
        prisma.release.findMany({
          where: { projectId },
          skip,
          take: pagination.pageSize,
          orderBy: { createdAt: 'desc' },
          select: RELEASE_SELECT,
        }),
        prisma.release.count({ where: { projectId } }),
      ]);

      return {
        items: rows.map(toReleaseDto),
        meta: {
          page: pagination.page,
          pageSize: pagination.pageSize,
          total,
          totalPages: Math.ceil(total / pagination.pageSize),
        },
      };
    },

    async getRelease(projectId: string, releaseId: string): Promise<Release> {
      const row = await prisma.release.findFirst({
        where: { id: releaseId, projectId },
        select: RELEASE_SELECT,
      });
      if (row === null) {
        throw AppError.notFound('Release not found');
      }
      return toReleaseDto(row);
    },

    async createRelease({ projectId, data, ctx }): Promise<Release> {
      await assertProjectExists(projectId);

      try {
        return await prisma.$transaction(async (tx) => {
          const release = await tx.release.create({
            data: {
              projectId,
              version: data.version,
              track: data.track,
              status: ReleaseStatus.PENDING,
              imageTag: data.imageTag ?? null,
              dockerfilePath: data.dockerfilePath,
              buildContext: data.buildContext,
              createdById: ctx.actor.id,
            },
            select: RELEASE_SELECT,
          });

          await tx.auditLog.create({
            data: {
              actorId: ctx.actor.id,
              actorEmail: ctx.actor.email,
              actorRole: ctx.actor.role,
              action: AuditAction.RELEASE_CREATED,
              resourceType: 'release',
              resourceId: release.id,
              metadata: {
                projectId,
                version: release.version,
                track: release.track,
              },
              ipAddress: ctx.ipAddress,
              requestId: ctx.requestId,
            },
          });

          return toReleaseDto(release);
        });
      } catch (error: unknown) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw AppError.conflict(
            `Release version "${data.version}" already exists for this project`,
          );
        }
        throw error;
      }
    },

    async updateRelease({ projectId, releaseId, data, ctx }): Promise<Release> {
      return prisma.$transaction(async (tx) => {
        const existing = await tx.release.findFirst({
          where: { id: releaseId, projectId },
          select: { id: true, status: true, startedAt: true },
        });
        if (existing === null) {
          throw AppError.notFound('Release not found');
        }

        if (data.status !== undefined && data.status !== existing.status) {
          const allowed = ALLOWED_RELEASE_TRANSITIONS[existing.status];
          if (!allowed.includes(data.status)) {
            throw AppError.conflict(
              `Invalid release status transition from ${existing.status} to ${data.status}`,
            );
          }
        }

        const now = new Date();
        const nextStatus = data.status;
        const updateData: Prisma.ReleaseUpdateInput = {
          ...(nextStatus !== undefined ? { status: nextStatus } : {}),
          ...(data.imageTag !== undefined ? { imageTag: data.imageTag } : {}),
          ...(data.containerId !== undefined ? { containerId: data.containerId } : {}),
          ...(data.containerName !== undefined ? { containerName: data.containerName } : {}),
          ...(data.hostPort !== undefined ? { hostPort: data.hostPort } : {}),
          ...(data.internalUrl !== undefined ? { internalUrl: data.internalUrl } : {}),
          ...(data.errorMessage !== undefined ? { errorMessage: data.errorMessage } : {}),
        };

        if (
          (nextStatus === ReleaseStatus.STARTING || nextStatus === ReleaseStatus.HEALTHY) &&
          existing.startedAt === null
        ) {
          updateData.startedAt = now;
        }
        if (nextStatus === ReleaseStatus.PROMOTED) {
          updateData.promotedAt = now;
        }
        if (
          nextStatus === ReleaseStatus.STOPPED ||
          nextStatus === ReleaseStatus.QUARANTINED ||
          nextStatus === ReleaseStatus.FAILED
        ) {
          updateData.stoppedAt = now;
        }

        const updated = await tx.release.update({
          where: { id: existing.id },
          data: updateData,
          select: RELEASE_SELECT,
        });

        await tx.auditLog.create({
          data: {
            actorId: ctx.actor.id,
            actorEmail: ctx.actor.email,
            actorRole: ctx.actor.role,
            action: auditActionForStatus(nextStatus),
            resourceType: 'release',
            resourceId: updated.id,
            metadata: {
              projectId,
              previousStatus: existing.status,
              status: updated.status,
            },
            ipAddress: ctx.ipAddress,
            requestId: ctx.requestId,
          },
        });

        return toReleaseDto(updated);
      });
    },
  };
}
