import {
  uuidSchema,
  type CanaryYamlConfig,
  type CreateProjectRequest,
  type PaginatedMeta,
  type PaginationQuery,
  type Project,
  type UpdateProjectRequest,
} from '@canaryforge/shared';
import type { AuthenticatedUser } from '../auth/guards.js';
import {
  AuditAction,
  CanaryState,
  Prisma,
  TrafficRuleMode,
  type PrismaClient,
  type ProjectStatus,
} from '../db/prisma.js';
import { AppError } from '../errors/app-error.js';
import { parseAndValidateCanaryYaml } from './canary-yaml.js';

export interface ProjectAuditContext {
  readonly actor: AuthenticatedUser;
  readonly ipAddress: string;
  readonly requestId: string;
}

interface ProjectRow {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly description: string | null;
  readonly repoPath: string | null;
  readonly containerPort: number;
  readonly healthcheckPath: string;
  readonly status: ProjectStatus;
  readonly canaryConfigYaml: string | null;
  readonly activeStableReleaseId: string | null;
  readonly activeCanaryReleaseId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

const PROJECT_SELECT = {
  id: true,
  name: true,
  slug: true,
  description: true,
  repoPath: true,
  containerPort: true,
  healthcheckPath: true,
  status: true,
  canaryConfigYaml: true,
  activeStableReleaseId: true,
  activeCanaryReleaseId: true,
  createdAt: true,
  updatedAt: true,
} as const;

function toProjectDto(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    repoPath: row.repoPath,
    containerPort: row.containerPort,
    healthcheckPath: row.healthcheckPath,
    status: row.status,
    canaryConfigYaml: row.canaryConfigYaml,
    activeStableReleaseId: row.activeStableReleaseId,
    activeCanaryReleaseId: row.activeCanaryReleaseId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface ProjectsService {
  listProjects(pagination: PaginationQuery): Promise<{ items: Project[]; meta: PaginatedMeta }>;
  getProject(idOrSlug: string): Promise<Project>;
  createProject(input: {
    readonly data: CreateProjectRequest;
    readonly ctx: ProjectAuditContext;
  }): Promise<Project>;
  updateProject(input: {
    readonly projectId: string;
    readonly data: UpdateProjectRequest;
    readonly ctx: ProjectAuditContext;
  }): Promise<Project>;
  applyCanaryConfig(input: {
    readonly projectId: string;
    readonly yaml: string;
    readonly ctx: ProjectAuditContext;
  }): Promise<{ project: Project; config: CanaryYamlConfig }>;
  deleteProject(input: {
    readonly projectId: string;
    readonly ctx: ProjectAuditContext;
  }): Promise<void>;
}

export function createProjectsService(prisma: PrismaClient): ProjectsService {
  return {
    async listProjects(
      pagination: PaginationQuery,
    ): Promise<{ items: Project[]; meta: PaginatedMeta }> {
      const skip = (pagination.page - 1) * pagination.pageSize;
      const [rows, total] = await Promise.all([
        prisma.project.findMany({
          skip,
          take: pagination.pageSize,
          orderBy: { createdAt: 'desc' },
          select: PROJECT_SELECT,
        }),
        prisma.project.count(),
      ]);

      return {
        items: rows.map(toProjectDto),
        meta: {
          page: pagination.page,
          pageSize: pagination.pageSize,
          total,
          totalPages: Math.ceil(total / pagination.pageSize),
        },
      };
    },

    async getProject(idOrSlug: string): Promise<Project> {
      const isUuid = uuidSchema.safeParse(idOrSlug).success;
      const row = await prisma.project.findUnique({
        where: isUuid ? { id: idOrSlug } : { slug: idOrSlug },
        select: PROJECT_SELECT,
      });
      if (row === null) {
        throw AppError.notFound('Project not found');
      }
      return toProjectDto(row);
    },

    async createProject({ data, ctx }): Promise<Project> {
      const parsedConfig =
        data.canaryConfigYaml !== undefined
          ? parseAndValidateCanaryYaml(data.canaryConfigYaml)
          : undefined;

      try {
        return await prisma.$transaction(async (tx) => {
          const project = await tx.project.create({
            data: {
              name: data.name,
              slug: data.slug,
              description: data.description ?? null,
              repoPath: data.repoPath ?? null,
              containerPort: data.containerPort,
              healthcheckPath: data.healthcheckPath,
              canaryConfigYaml: data.canaryConfigYaml ?? null,
              ...(parsedConfig !== undefined ? { canaryConfigJson: parsedConfig } : {}),
              trafficRule: {
                create: {
                  stableWeight: 100,
                  canaryWeight: 0,
                  mode: TrafficRuleMode.MANUAL,
                  canaryState: CanaryState.IDLE,
                  forceHeaderName: parsedConfig?.routing.forceHeaderName ?? 'X-Canary-Force',
                  stickyEnabled: true,
                  stickyCookieName: parsedConfig?.routing.stickyCookieName ?? 'cf_canary_track',
                  stickyTtlSeconds: parsedConfig?.routing.stickyTtlSeconds ?? 3600,
                  currentStepIndex: 0,
                  configVersion: 1,
                },
              },
            },
            select: PROJECT_SELECT,
          });

          await tx.auditLog.create({
            data: {
              actorId: ctx.actor.id,
              actorEmail: ctx.actor.email,
              actorRole: ctx.actor.role,
              action: AuditAction.PROJECT_CREATED,
              resourceType: 'project',
              resourceId: project.id,
              metadata: {
                slug: project.slug,
                containerPort: project.containerPort,
                hasCanaryConfig: parsedConfig !== undefined,
              },
              ipAddress: ctx.ipAddress,
              requestId: ctx.requestId,
            },
          });

          return toProjectDto(project);
        });
      } catch (error: unknown) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw AppError.conflict(`Project with slug "${data.slug}" already exists`);
        }
        throw error;
      }
    },

    async updateProject({ projectId, data, ctx }): Promise<Project> {
      const parsedConfig =
        typeof data.canaryConfigYaml === 'string'
          ? parseAndValidateCanaryYaml(data.canaryConfigYaml)
          : undefined;

      try {
        return await prisma.$transaction(async (tx) => {
          const updateData: Prisma.ProjectUpdateInput = {
            ...(data.name !== undefined ? { name: data.name } : {}),
            ...(data.description !== undefined ? { description: data.description } : {}),
            ...(data.repoPath !== undefined ? { repoPath: data.repoPath } : {}),
            ...(data.containerPort !== undefined ? { containerPort: data.containerPort } : {}),
            ...(data.healthcheckPath !== undefined
              ? { healthcheckPath: data.healthcheckPath }
              : {}),
          };

          if (data.canaryConfigYaml === null) {
            updateData.canaryConfigYaml = null;
            updateData.canaryConfigJson = Prisma.DbNull;
          } else if (data.canaryConfigYaml !== undefined && parsedConfig !== undefined) {
            updateData.canaryConfigYaml = data.canaryConfigYaml;
            updateData.canaryConfigJson = parsedConfig;
          }

          const updated = await tx.project.update({
            where: { id: projectId },
            data: updateData,
            select: PROJECT_SELECT,
          });

          const changedFields = Object.entries(data)
            .filter(([, value]) => value !== undefined)
            .map(([key]) => key);

          await tx.auditLog.create({
            data: {
              actorId: ctx.actor.id,
              actorEmail: ctx.actor.email,
              actorRole: ctx.actor.role,
              action: AuditAction.PROJECT_UPDATED,
              resourceType: 'project',
              resourceId: updated.id,
              metadata: { changedFields },
              ipAddress: ctx.ipAddress,
              requestId: ctx.requestId,
            },
          });

          return toProjectDto(updated);
        });
      } catch (error: unknown) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
          throw AppError.notFound('Project not found');
        }
        throw error;
      }
    },

    async applyCanaryConfig({
      projectId,
      yaml,
      ctx,
    }): Promise<{ project: Project; config: CanaryYamlConfig }> {
      const config = parseAndValidateCanaryYaml(yaml);

      try {
        return await prisma.$transaction(async (tx) => {
          const updated = await tx.project.update({
            where: { id: projectId },
            data: {
              canaryConfigYaml: yaml,
              canaryConfigJson: config,
            },
            select: PROJECT_SELECT,
          });

          await tx.trafficRule.updateMany({
            where: { projectId },
            data: {
              forceHeaderName: config.routing.forceHeaderName,
              stickyCookieName: config.routing.stickyCookieName,
              stickyTtlSeconds: config.routing.stickyTtlSeconds,
              configVersion: { increment: 1 },
            },
          });

          await tx.auditLog.create({
            data: {
              actorId: ctx.actor.id,
              actorEmail: ctx.actor.email,
              actorRole: ctx.actor.role,
              action: AuditAction.CANARY_CONFIG_VALIDATED,
              resourceType: 'project',
              resourceId: updated.id,
              metadata: {
                applied: true,
                serviceName: config.service.name,
                stepCount: config.rollout.steps.length,
              },
              ipAddress: ctx.ipAddress,
              requestId: ctx.requestId,
            },
          });

          return { project: toProjectDto(updated), config };
        });
      } catch (error: unknown) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
          throw AppError.notFound('Project not found');
        }
        throw error;
      }
    },

    async deleteProject({ projectId, ctx }): Promise<void> {
      try {
        await prisma.$transaction(async (tx) => {
          const deleted = await tx.project.delete({
            where: { id: projectId },
            select: { id: true, slug: true },
          });

          await tx.auditLog.create({
            data: {
              actorId: ctx.actor.id,
              actorEmail: ctx.actor.email,
              actorRole: ctx.actor.role,
              action: AuditAction.PROJECT_DELETED,
              resourceType: 'project',
              resourceId: deleted.id,
              metadata: { slug: deleted.slug },
              ipAddress: ctx.ipAddress,
              requestId: ctx.requestId,
            },
          });
        });
      } catch (error: unknown) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
          throw AppError.notFound('Project not found');
        }
        throw error;
      }
    },
  };
}
