import { canaryYamlSchema } from '@canaryforge/shared';
import type Docker from 'dockerode';
import type { AuthenticatedUser } from '../auth/guards.js';
import { AuditAction, ReleaseStatus, type PrismaClient } from '../db/prisma.js';
import { AppError } from '../errors/app-error.js';
import { isForbiddenSecretKey, type SecretsService } from '../secrets/service.js';
import { getDockerClient, mapDockerError, withDockerTimeout } from './client.js';
import {
  CANARYFORGE_MANAGED_LABEL,
  CANARYFORGE_PROJECT_LABEL,
  ensureProjectNetwork,
} from './network.js';

export const CANARYFORGE_RELEASE_ID_LABEL = 'canaryforge.releaseId';
export const CANARYFORGE_VERSION_LABEL = 'canaryforge.version';
export const CANARYFORGE_TRACK_LABEL = 'canaryforge.track';

const DEFAULT_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024; // 256 MiB
const DEFAULT_NANO_CPUS = 500_000_000; // 0.5 vCPU
const DEFAULT_STOP_TIMEOUT_SECONDS = 5;
const DEFAULT_DOCKER_OP_TIMEOUT_MS = 15_000;

export interface LifecycleAuditContext {
  readonly actor: AuthenticatedUser;
  readonly ipAddress: string;
  readonly requestId: string;
}

export interface HealthcheckOverride {
  readonly path?: string;
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
  readonly retries?: number;
}

export interface StartContainerInput {
  readonly projectId: string;
  readonly releaseId: string;
  readonly ctx: LifecycleAuditContext;
  readonly healthcheck?: HealthcheckOverride;
  readonly memoryLimitBytes?: number;
  readonly nanoCpus?: number;
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export interface StartedContainerResult {
  readonly releaseId: string;
  readonly projectId: string;
  readonly containerId: string;
  readonly containerName: string;
  readonly hostPort: number;
  readonly internalUrl: string;
  readonly networkName: string;
  readonly status: 'HEALTHY';
}

export interface StopContainerResult {
  readonly releaseId: string;
  readonly removed: boolean;
  readonly status: 'STOPPED';
}

export interface ContainerStatusResult {
  readonly releaseId: string;
  readonly releaseStatus: ReleaseStatus;
  readonly containerId: string | null;
  readonly containerName: string | null;
  readonly hostPort: number | null;
  readonly internalUrl: string | null;
  readonly running: boolean;
  readonly stateStatus: string;
  readonly exitCode: number | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
}

export interface ContainerLogEntry {
  readonly stream: 'stdout' | 'stderr';
  readonly message: string;
}

export interface OrphanCleanupResult {
  readonly removed: readonly {
    readonly id: string;
    readonly name: string;
    readonly releaseId: string | null;
    readonly state: string;
  }[];
  readonly preserved: number;
  readonly errors: readonly { readonly id: string; readonly message: string }[];
}

export interface ContainerLifecycleOptions {
  readonly prisma: PrismaClient;
  readonly secretsService: SecretsService;
  readonly dockerClient?: Docker;
}

export interface ContainerLifecycleService {
  startReleaseContainer(input: StartContainerInput): Promise<StartedContainerResult>;
  stopReleaseContainer(input: {
    readonly projectId: string;
    readonly releaseId: string;
    readonly ctx: LifecycleAuditContext;
  }): Promise<StopContainerResult>;
  getContainerStatus(projectId: string, releaseId: string): Promise<ContainerStatusResult>;
  getContainerLogs(
    projectId: string,
    releaseId: string,
    tail?: number,
  ): Promise<{
    readonly releaseId: string;
    readonly containerId: string;
    readonly entries: ContainerLogEntry[];
  }>;
  cleanupOrphanContainers(): Promise<OrphanCleanupResult>;
}

function getDockerHttpStatus(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null) {
    const status = (error as Record<string, unknown>)['statusCode'];
    if (typeof status === 'number') {
      return status;
    }
  }
  return undefined;
}

function sanitizeContainerName(projectSlug: string, releaseId: string, version: string): string {
  const safeVersion = version.replace(/[^a-zA-Z0-9_.-]/g, '-');
  return `canaryforge-rel-${projectSlug}-${releaseId.slice(0, 8)}-${safeVersion}`.slice(0, 120);
}

function isManagedLabels(labels: Record<string, string> | undefined): boolean {
  return labels?.[CANARYFORGE_MANAGED_LABEL] === 'true';
}

export function demuxDockerLogs(buffer: Buffer): ContainerLogEntry[] {
  const entries: ContainerLogEntry[] = [];
  let offset = 0;
  let looksMultiplexed = buffer.length >= 8;

  while (looksMultiplexed && offset + 8 <= buffer.length) {
    const streamType = buffer[offset];
    const b1 = buffer[offset + 1];
    const b2 = buffer[offset + 2];
    const b3 = buffer[offset + 3];
    if ((streamType !== 1 && streamType !== 2) || b1 !== 0 || b2 !== 0 || b3 !== 0) {
      looksMultiplexed = false;
      break;
    }

    const payloadLength = buffer.readUInt32BE(offset + 4);
    const frameEnd = offset + 8 + payloadLength;
    if (frameEnd > buffer.length) {
      looksMultiplexed = false;
      break;
    }

    const text = buffer.subarray(offset + 8, frameEnd).toString('utf8');
    const lines = text.split(/\r?\n/).filter((line) => line.length > 0);
    const stream: 'stdout' | 'stderr' = streamType === 2 ? 'stderr' : 'stdout';
    for (const line of lines) {
      entries.push({ stream, message: line });
    }
    offset = frameEnd;
  }

  if (looksMultiplexed && offset === buffer.length) {
    return entries;
  }

  // Fallback for non-multiplexed TTY/raw UTF-8 buffers.
  const rawLines = buffer
    .toString('utf8')
    .split(/\r?\n/)
    .filter((line) => line.length > 0);
  return rawLines.map((message) => ({ stream: 'stdout', message }));
}

function extractAssignedHostPort(
  inspectInfo: Docker.ContainerInspectInfo,
  containerPort: number,
): number {
  const bindingKey = `${String(containerPort)}/tcp`;
  const ports = inspectInfo.NetworkSettings.Ports as
    Record<string, { HostIp?: string; HostPort?: string }[] | null | undefined> | undefined;
  const bindings = ports?.[bindingKey];
  const hostPortStr = bindings?.[0]?.HostPort;
  const parsed = hostPortStr !== undefined ? Number.parseInt(hostPortStr, 10) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new AppError({
      statusCode: 500,
      code: 'DOCKER_ERROR',
      message: `Container started without a valid dynamic host port binding for ${bindingKey}`,
    });
  }
  return parsed;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

async function fetchRawContainerLogs(container: Docker.Container, tail: number): Promise<Buffer> {
  const safeTail = Math.max(1, Math.min(1_000, Math.floor(tail)));
  const raw = await withDockerTimeout(
    container.logs({
      stdout: true,
      stderr: true,
      tail: safeTail,
      timestamps: false,
    }),
    DEFAULT_DOCKER_OP_TIMEOUT_MS,
    'container logs',
  );
  if (Buffer.isBuffer(raw)) {
    return raw;
  }
  return Buffer.from(String(raw), 'utf8');
}

async function stopAndRemoveManagedContainer(container: Docker.Container): Promise<boolean> {
  try {
    const info = await withDockerTimeout(container.inspect(), 5_000, 'container inspect');
    if (!isManagedLabels(info.Config.Labels)) {
      throw AppError.forbidden('Refusing to stop or remove a container not managed by CanaryForge');
    }
  } catch (error: unknown) {
    if (getDockerHttpStatus(error) === 404) {
      return false;
    }
    if (error instanceof AppError) {
      throw error;
    }
    throw mapDockerError(error, 'Failed to inspect container before removal');
  }

  try {
    await withDockerTimeout(
      container.stop({ t: DEFAULT_STOP_TIMEOUT_SECONDS }),
      (DEFAULT_STOP_TIMEOUT_SECONDS + 5) * 1_000,
      'container stop',
    );
  } catch (error: unknown) {
    const status = getDockerHttpStatus(error);
    if (status !== 304 && status !== 404) {
      // Proceed to forced removal so crashed/stuck containers cannot leak.
    }
  }

  try {
    await withDockerTimeout(container.remove({ force: true }), 10_000, 'container remove');
    return true;
  } catch (error: unknown) {
    if (getDockerHttpStatus(error) === 404) {
      return false;
    }
    throw mapDockerError(error, 'Failed to remove managed container');
  }
}

export function createContainerLifecycleService(
  options: ContainerLifecycleOptions,
): ContainerLifecycleService {
  const { prisma, secretsService } = options;
  const docker = options.dockerClient ?? getDockerClient();
  const activeStarts = new Set<string>();

  async function findManagedContainersForRelease(
    releaseId: string,
  ): Promise<Docker.ContainerInfo[]> {
    const list = await withDockerTimeout(
      docker.listContainers({
        all: true,
        filters: {
          label: [
            `${CANARYFORGE_MANAGED_LABEL}=true`,
            `${CANARYFORGE_RELEASE_ID_LABEL}=${releaseId}`,
          ],
        },
      }),
      DEFAULT_DOCKER_OP_TIMEOUT_MS,
      'container list',
    );
    return list.filter((c) => isManagedLabels(c.Labels));
  }

  return {
    async startReleaseContainer(input: StartContainerInput): Promise<StartedContainerResult> {
      if (activeStarts.has(input.releaseId)) {
        throw AppError.conflict('Container startup is already in progress for this release');
      }

      const release = await prisma.release.findFirst({
        where: { id: input.releaseId, projectId: input.projectId },
        include: {
          project: {
            select: {
              id: true,
              slug: true,
              containerPort: true,
              healthcheckPath: true,
              canaryConfigJson: true,
            },
          },
        },
      });

      if (release === null) {
        throw AppError.notFound('Project or release not found');
      }

      if (release.imageTag === null || release.imageTag.length === 0) {
        throw AppError.conflict('Release does not have a built Docker image tag yet');
      }

      const runnableStatuses: readonly ReleaseStatus[] = [
        ReleaseStatus.BUILT,
        ReleaseStatus.STOPPED,
        ReleaseStatus.FAILED,
        ReleaseStatus.PENDING,
      ];
      if (!runnableStatuses.includes(release.status)) {
        throw AppError.conflict(`Cannot start container while release status is ${release.status}`);
      }

      activeStarts.add(input.releaseId);
      let createdContainer: Docker.Container | undefined;
      let containerId: string | undefined;

      try {
        const network = await ensureProjectNetwork(release.project.slug, docker);

        // Remove any prior exited/stale managed containers for this same release.
        const stale = await findManagedContainersForRelease(release.id);
        for (const item of stale) {
          await stopAndRemoveManagedContainer(docker.getContainer(item.Id));
        }

        // Load decrypted secrets strictly for container Env injection — never log these values!
        const decryptedSecrets = await secretsService.getDecryptedSecretsMap(release.projectId);
        const safeSecrets: Record<string, string> = {};
        for (const [secretKey, secretValue] of Object.entries(decryptedSecrets)) {
          if (isForbiddenSecretKey(secretKey)) {
            process.stderr.write(
              `Skipping forbidden secret key "${secretKey}" during container env injection for release ${release.id}\n`,
            );
            continue;
          }
          safeSecrets[secretKey] = secretValue;
        }
        const containerPort = release.project.containerPort;
        const containerName = sanitizeContainerName(
          release.project.slug,
          release.id,
          release.version,
        );

        const mergedEnv: Record<string, string> = {
          ...safeSecrets,
          ...(input.extraEnv ?? {}),
          PORT: String(containerPort),
          CANARYFORGE_PROJECT: release.project.slug,
          CANARYFORGE_VERSION: release.version,
        };
        const envList = Object.entries(mergedEnv).map(([k, v]) => `${k}=${v}`);

        await prisma.release.update({
          where: { id: release.id },
          data: {
            status: ReleaseStatus.STARTING,
            containerName,
            errorMessage: null,
            startedAt: new Date(),
            stoppedAt: null,
          },
        });

        const portKey = `${String(containerPort)}/tcp`;
        createdContainer = await withDockerTimeout(
          docker.createContainer({
            name: containerName,
            Image: release.imageTag,
            Env: envList,
            ExposedPorts: { [portKey]: {} },
            Labels: {
              [CANARYFORGE_MANAGED_LABEL]: 'true',
              [CANARYFORGE_PROJECT_LABEL]: release.project.slug,
              [CANARYFORGE_RELEASE_ID_LABEL]: release.id,
              [CANARYFORGE_VERSION_LABEL]: release.version,
              [CANARYFORGE_TRACK_LABEL]: release.track.toLowerCase(),
            },
            HostConfig: {
              NetworkMode: network.name,
              PortBindings: {
                [portKey]: [{ HostIp: '127.0.0.1', HostPort: '0' }],
              },
              Memory: input.memoryLimitBytes ?? DEFAULT_MEMORY_LIMIT_BYTES,
              NanoCpus: input.nanoCpus ?? DEFAULT_NANO_CPUS,
              SecurityOpt: ['no-new-privileges'],
              RestartPolicy: { Name: 'no' },
            },
          }),
          DEFAULT_DOCKER_OP_TIMEOUT_MS,
          'container create',
        );
        containerId = createdContainer.id;

        await withDockerTimeout(
          createdContainer.start(),
          DEFAULT_DOCKER_OP_TIMEOUT_MS,
          'container start',
        );

        const inspectInfo = await withDockerTimeout(
          createdContainer.inspect(),
          5_000,
          'container inspect',
        );
        const hostPort = extractAssignedHostPort(inspectInfo, containerPort);
        const internalUrl = `http://127.0.0.1:${String(hostPort)}`;

        const parsedConfig = canaryYamlSchema.safeParse(release.project.canaryConfigJson);
        const defaultHealthPath = parsedConfig.success
          ? parsedConfig.data.healthcheck.path
          : release.project.healthcheckPath;
        const healthPath = input.healthcheck?.path ?? defaultHealthPath;
        const intervalMs =
          input.healthcheck?.intervalMs ??
          (parsedConfig.success ? parsedConfig.data.healthcheck.intervalSeconds * 1_000 : 1_000);
        const timeoutMs =
          input.healthcheck?.timeoutMs ??
          (parsedConfig.success ? parsedConfig.data.healthcheck.timeoutSeconds * 1_000 : 2_000);
        const retries =
          input.healthcheck?.retries ??
          (parsedConfig.success ? parsedConfig.data.healthcheck.retries : 10);

        const healthUrl = `${internalUrl}${healthPath.startsWith('/') ? healthPath : `/${healthPath}`}`;
        let healthy = false;
        let failureReason = `Healthcheck did not pass after ${String(retries)} attempts`;

        for (let attempt = 1; attempt <= retries; attempt += 1) {
          const stateInspect = await withDockerTimeout(
            createdContainer.inspect(),
            5_000,
            'container state inspect',
          );
          if (!stateInspect.State.Running) {
            failureReason = `Container exited early during startup (exitCode=${String(stateInspect.State.ExitCode)})`;
            break;
          }

          try {
            const response = await fetch(healthUrl, {
              method: 'GET',
              signal: AbortSignal.timeout(timeoutMs),
            });
            if (response.status >= 200 && response.status < 300) {
              healthy = true;
              break;
            }
            failureReason = `Healthcheck returned HTTP ${String(response.status)}`;
          } catch (error: unknown) {
            failureReason =
              error instanceof Error ? `Healthcheck error: ${error.message}` : 'Healthcheck failed';
          }

          if (attempt < retries) {
            await sleep(intervalMs);
          }
        }

        if (!healthy) {
          let tailSnippet = '';
          try {
            const logBuf = await fetchRawContainerLogs(createdContainer, 30);
            const entries = demuxDockerLogs(logBuf);
            if (entries.length > 0) {
              tailSnippet = ` | logs: ${entries
                .slice(-5)
                .map((e) => e.message)
                .join(' ; ')}`;
            }
          } catch {
            // Keep original health failure reason if log fetch fails.
          }

          await stopAndRemoveManagedContainer(createdContainer).catch(() => undefined);
          createdContainer = undefined;

          const errorMessage = `${failureReason}${tailSnippet}`.slice(0, 1000);
          await prisma.$transaction([
            prisma.release.update({
              where: { id: release.id },
              data: {
                status: ReleaseStatus.FAILED,
                containerId: null,
                hostPort: null,
                internalUrl: null,
                errorMessage,
                stoppedAt: new Date(),
              },
            }),
            prisma.auditLog.create({
              data: {
                actorId: input.ctx.actor.id,
                actorEmail: input.ctx.actor.email,
                actorRole: input.ctx.actor.role,
                action: AuditAction.RELEASE_DEPLOYED,
                resourceType: 'release',
                resourceId: release.id,
                metadata: {
                  stage: 'container_start_failed',
                  projectId: release.projectId,
                  reason: failureReason,
                },
                ipAddress: input.ctx.ipAddress,
                requestId: input.ctx.requestId,
              },
            }),
          ]);

          throw new AppError({
            statusCode: 502,
            code: 'DOCKER_ERROR',
            message: errorMessage,
            expose: true,
          });
        }

        await prisma.$transaction([
          prisma.release.update({
            where: { id: release.id },
            data: {
              status: ReleaseStatus.HEALTHY,
              containerId,
              containerName,
              hostPort,
              internalUrl,
              errorMessage: null,
            },
          }),
          prisma.auditLog.create({
            data: {
              actorId: input.ctx.actor.id,
              actorEmail: input.ctx.actor.email,
              actorRole: input.ctx.actor.role,
              action: AuditAction.RELEASE_DEPLOYED,
              resourceType: 'release',
              resourceId: release.id,
              metadata: {
                stage: 'container_started',
                projectId: release.projectId,
                containerId,
                hostPort,
                networkName: network.name,
              },
              ipAddress: input.ctx.ipAddress,
              requestId: input.ctx.requestId,
            },
          }),
        ]);

        return {
          releaseId: release.id,
          projectId: release.projectId,
          containerId,
          containerName,
          hostPort,
          internalUrl,
          networkName: network.name,
          status: 'HEALTHY',
        };
      } catch (error: unknown) {
        if (createdContainer !== undefined) {
          await stopAndRemoveManagedContainer(createdContainer).catch(() => undefined);
          await prisma.release
            .update({
              where: { id: release.id },
              data: {
                status: ReleaseStatus.FAILED,
                containerId: null,
                hostPort: null,
                internalUrl: null,
                errorMessage: (error instanceof Error
                  ? error.message
                  : 'Container startup failed'
                ).slice(0, 1000),
                stoppedAt: new Date(),
              },
            })
            .catch(() => undefined);
        }
        throw error instanceof AppError
          ? error
          : mapDockerError(error, 'Failed to start container');
      } finally {
        activeStarts.delete(input.releaseId);
      }
    },

    async stopReleaseContainer({ projectId, releaseId, ctx }): Promise<StopContainerResult> {
      const release = await prisma.release.findFirst({
        where: { id: releaseId, projectId },
        select: { id: true, status: true, containerId: true },
      });
      if (release === null) {
        throw AppError.notFound('Project or release not found');
      }

      let removed = false;
      if (release.containerId !== null) {
        removed = await stopAndRemoveManagedContainer(docker.getContainer(release.containerId));
      }

      const matching = await findManagedContainersForRelease(release.id);
      for (const item of matching) {
        const wasRemoved = await stopAndRemoveManagedContainer(docker.getContainer(item.Id));
        removed = removed || wasRemoved;
      }

      await prisma.$transaction([
        prisma.release.update({
          where: { id: release.id },
          data: {
            status: ReleaseStatus.STOPPED,
            containerId: null,
            hostPort: null,
            internalUrl: null,
            stoppedAt: new Date(),
          },
        }),
        prisma.auditLog.create({
          data: {
            actorId: ctx.actor.id,
            actorEmail: ctx.actor.email,
            actorRole: ctx.actor.role,
            action: AuditAction.RELEASE_STOPPED,
            resourceType: 'release',
            resourceId: release.id,
            metadata: {
              projectId,
              previousStatus: release.status,
              removed,
            },
            ipAddress: ctx.ipAddress,
            requestId: ctx.requestId,
          },
        }),
      ]);

      return { releaseId: release.id, removed, status: 'STOPPED' };
    },

    async getContainerStatus(projectId: string, releaseId: string): Promise<ContainerStatusResult> {
      const release = await prisma.release.findFirst({
        where: { id: releaseId, projectId },
        select: {
          id: true,
          status: true,
          containerId: true,
          containerName: true,
          hostPort: true,
          internalUrl: true,
        },
      });
      if (release === null) {
        throw AppError.notFound('Project or release not found');
      }

      if (release.containerId === null) {
        return {
          releaseId: release.id,
          releaseStatus: release.status,
          containerId: null,
          containerName: release.containerName,
          hostPort: release.hostPort,
          internalUrl: release.internalUrl,
          running: false,
          stateStatus: 'absent',
          exitCode: null,
          startedAt: null,
          finishedAt: null,
        };
      }

      try {
        const info = await withDockerTimeout(
          docker.getContainer(release.containerId).inspect(),
          5_000,
          'container inspect',
        );
        return {
          releaseId: release.id,
          releaseStatus: release.status,
          containerId: info.Id,
          containerName: info.Name.replace(/^\//, ''),
          hostPort: release.hostPort,
          internalUrl: release.internalUrl,
          running: info.State.Running,
          stateStatus: info.State.Status,
          exitCode: info.State.ExitCode,
          startedAt: info.State.StartedAt || null,
          finishedAt: info.State.FinishedAt || null,
        };
      } catch (error: unknown) {
        if (getDockerHttpStatus(error) === 404) {
          return {
            releaseId: release.id,
            releaseStatus: release.status,
            containerId: release.containerId,
            containerName: release.containerName,
            hostPort: release.hostPort,
            internalUrl: release.internalUrl,
            running: false,
            stateStatus: 'missing',
            exitCode: null,
            startedAt: null,
            finishedAt: null,
          };
        }
        throw mapDockerError(error, 'Failed to inspect container status');
      }
    },

    async getContainerLogs(
      projectId: string,
      releaseId: string,
      tail = 100,
    ): Promise<{
      readonly releaseId: string;
      readonly containerId: string;
      readonly entries: ContainerLogEntry[];
    }> {
      const release = await prisma.release.findFirst({
        where: { id: releaseId, projectId },
        select: { id: true, containerId: true },
      });
      if (release === null) {
        throw AppError.notFound('Project or release not found');
      }
      if (release.containerId === null) {
        throw AppError.notFound('Release does not currently have an active container');
      }

      try {
        const buffer = await fetchRawContainerLogs(docker.getContainer(release.containerId), tail);
        return {
          releaseId: release.id,
          containerId: release.containerId,
          entries: demuxDockerLogs(buffer),
        };
      } catch (error: unknown) {
        throw mapDockerError(error, 'Failed to fetch container logs');
      }
    },

    async cleanupOrphanContainers(): Promise<OrphanCleanupResult> {
      const managedContainers = await withDockerTimeout(
        docker.listContainers({
          all: true,
          filters: { label: [`${CANARYFORGE_MANAGED_LABEL}=true`] },
        }),
        DEFAULT_DOCKER_OP_TIMEOUT_MS,
        'managed container list',
      );

      const activeReleases = await prisma.release.findMany({
        where: {
          status: {
            in: [
              ReleaseStatus.STARTING,
              ReleaseStatus.HEALTHY,
              ReleaseStatus.CANARY,
              ReleaseStatus.PROMOTED,
            ],
          },
          containerId: { not: null },
        },
        select: { containerId: true },
      });

      const activeContainerIds = new Set<string>(
        activeReleases.map((row) => row.containerId).filter((id): id is string => id !== null),
      );

      const removed: {
        id: string;
        name: string;
        releaseId: string | null;
        state: string;
      }[] = [];
      const errors: { id: string; message: string }[] = [];
      let preserved = 0;

      for (const info of managedContainers) {
        // Defense-in-depth: never touch anything lacking the explicit managed label.
        if (!isManagedLabels(info.Labels)) {
          continue;
        }

        if (activeContainerIds.has(info.Id) && info.State === 'running') {
          preserved += 1;
          continue;
        }

        const displayName = (info.Names[0] ?? info.Id).replace(/^\//, '');
        const labelReleaseId = info.Labels[CANARYFORGE_RELEASE_ID_LABEL] ?? null;
        try {
          const didRemove = await stopAndRemoveManagedContainer(docker.getContainer(info.Id));
          if (didRemove) {
            removed.push({
              id: info.Id,
              name: displayName,
              releaseId: labelReleaseId,
              state: info.State,
            });
          }
        } catch (error: unknown) {
          errors.push({
            id: info.Id,
            message: error instanceof Error ? error.message : 'Failed to remove orphan container',
          });
        }
      }

      return { removed, preserved, errors };
    },
  };
}
