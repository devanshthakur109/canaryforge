import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { semverOrTagSchema, slugSchema } from '@canaryforge/shared';
import type Docker from 'dockerode';
import tar from 'tar-fs';
import type { AuthenticatedUser } from '../auth/guards.js';
import { AuditAction, ReleaseStatus, type PrismaClient } from '../db/prisma.js';
import { AppError } from '../errors/app-error.js';
import type { BuildLogBus } from './build-logs.js';
import { CANARYFORGE_MANAGED_LABEL, CANARYFORGE_PROJECT_LABEL } from './network.js';
import { getDockerClient, mapDockerError } from './client.js';

export const CANARYFORGE_RELEASE_LABEL = 'canaryforge.release';
export const CANARYFORGE_VERSION_LABEL = 'canaryforge.version';

const IGNORED_PATH_SEGMENTS = new Set(['.git', 'node_modules']);

export interface BuildAuditContext {
  readonly actor: AuthenticatedUser;
  readonly ipAddress: string;
  readonly requestId: string;
}

export interface StartBuildInput {
  readonly projectId: string;
  readonly releaseId: string;
  readonly buildContext?: string | undefined;
  readonly dockerfilePath?: string | undefined;
  readonly ctx: BuildAuditContext;
}

export interface StartedBuildHandle {
  readonly releaseId: string;
  readonly projectId: string;
  readonly imageTag: string;
  readonly streamId: string;
  readonly streamUrl: string;
  readonly completion: Promise<BuildCompletionResult>;
}

export interface BuildCompletionResult {
  readonly status: 'BUILT' | 'FAILED';
  readonly imageTag: string;
  readonly imageId: string | null;
  readonly errorMessage?: string;
}

export interface ValidatedBuildPaths {
  readonly contextDir: string;
  readonly dockerfileAbsolute: string;
  readonly dockerfileRelativePosix: string;
}

interface DockerBuildEventLine {
  readonly stream?: string;
  readonly status?: string;
  readonly id?: string;
  readonly progress?: string;
  readonly aux?: { readonly ID?: string };
  readonly error?: string;
  readonly errorDetail?: { readonly message?: string; readonly code?: number };
}

export function getReleaseImageTag(projectSlug: string, version: string): string {
  const safeSlug = slugSchema.parse(projectSlug);
  const safeVersion = semverOrTagSchema.parse(version);
  return `canaryforge/${safeSlug}:${safeVersion}`;
}

function isPathInside(parent: string, candidate: string): boolean {
  const normParent = process.platform === 'win32' ? parent.toLowerCase() : parent;
  const normCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const rel = relative(normParent, normCandidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function hasTraversalSegments(rawPath: string): boolean {
  return (
    rawPath.includes('\0') ||
    isAbsolute(rawPath) ||
    rawPath.startsWith('\\') ||
    /^[A-Za-z]:/.test(rawPath) ||
    rawPath.split(/[\\/]/).includes('..')
  );
}

export function resolveAndValidateBuildPaths(options: {
  readonly allowedRoots: readonly string[];
  readonly projectRepoPath: string | null;
  readonly buildContext: string;
  readonly dockerfilePath: string;
}): ValidatedBuildPaths {
  if (hasTraversalSegments(options.buildContext)) {
    throw AppError.badRequest('Invalid buildContext path: traversal or absolute paths are denied');
  }
  if (hasTraversalSegments(options.dockerfilePath)) {
    throw AppError.badRequest('Invalid dockerfilePath: traversal or absolute paths are denied');
  }
  if (options.projectRepoPath !== null && hasTraversalSegments(options.projectRepoPath)) {
    throw AppError.badRequest('Invalid project repoPath: traversal or absolute paths are denied');
  }

  const normalizedRoots = options.allowedRoots
    .filter((root) => existsSync(root))
    .map((root) => realpathSync(resolve(root)));

  if (normalizedRoots.length === 0) {
    throw AppError.badRequest('No valid build root directories are configured');
  }

  const baseRelative = options.projectRepoPath ?? '.';
  const rawBaseCandidates = normalizedRoots.map((root) =>
    resolve(root, baseRelative, options.buildContext),
  );

  let matchedRoot: string | undefined;
  let resolvedContextDir: string | undefined;

  for (let i = 0; i < normalizedRoots.length; i += 1) {
    const root = normalizedRoots[i];
    const candidate = rawBaseCandidates[i];
    if (root === undefined || candidate === undefined || !isPathInside(root, candidate)) {
      continue;
    }
    if (!existsSync(candidate)) {
      continue;
    }
    const realCandidate = realpathSync(candidate);
    if (!isPathInside(root, realCandidate)) {
      throw AppError.badRequest('buildContext resolves outside allowed workspace root');
    }
    const stats = statSync(realCandidate);
    if (!stats.isDirectory()) {
      throw AppError.badRequest('buildContext must be a directory');
    }
    matchedRoot = root;
    resolvedContextDir = realCandidate;
    break;
  }

  if (matchedRoot === undefined || resolvedContextDir === undefined) {
    throw AppError.badRequest('buildContext directory does not exist inside allowed roots');
  }

  const candidateDockerfile = resolve(resolvedContextDir, options.dockerfilePath);
  if (!isPathInside(resolvedContextDir, candidateDockerfile) || !existsSync(candidateDockerfile)) {
    throw AppError.badRequest('Dockerfile does not exist within buildContext');
  }

  const realDockerfile = realpathSync(candidateDockerfile);
  if (
    !isPathInside(resolvedContextDir, realDockerfile) ||
    !isPathInside(matchedRoot, realDockerfile)
  ) {
    throw AppError.badRequest('Dockerfile resolves outside buildContext');
  }

  if (!statSync(realDockerfile).isFile()) {
    throw AppError.badRequest('dockerfilePath must reference a regular file');
  }

  const dockerfileRelativePosix = relative(resolvedContextDir, realDockerfile).split(sep).join('/');

  return {
    contextDir: resolvedContextDir,
    dockerfileAbsolute: realDockerfile,
    dockerfileRelativePosix,
  };
}

function shouldIgnoreBuildEntry(entryPath: string): boolean {
  const segments = entryPath.split(/[\\/]/).filter((part) => part.length > 0);
  for (const segment of segments) {
    if (IGNORED_PATH_SEGMENTS.has(segment)) {
      return true;
    }
    if (segment === '.env') {
      return true;
    }
    if (segment.startsWith('.env.') && segment !== '.env.example') {
      return true;
    }
  }
  return false;
}

export interface ParsedNdjsonResult {
  readonly events: readonly DockerBuildEventLine[];
  readonly remainder: string;
}

export function parseNdjsonLines(buffer: string, chunk: string): ParsedNdjsonResult {
  const combined = buffer + chunk;
  const lines = combined.split(/\r?\n/);
  const remainder = lines.pop() ?? '';
  const events: DockerBuildEventLine[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'object' && parsed !== null) {
        events.push(parsed);
      }
    } catch {
      events.push({ stream: trimmed });
    }
  }

  return { events, remainder };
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

export async function removeImage(
  tagOrId: string,
  client: Docker = getDockerClient(),
): Promise<{ readonly removed: boolean; readonly image: string }> {
  try {
    await client.getImage(tagOrId).remove({ force: true });
    return { removed: true, image: tagOrId };
  } catch (error: unknown) {
    if (getDockerHttpStatus(error) === 404) {
      return { removed: false, image: tagOrId };
    }
    throw mapDockerError(error, `Failed to remove image "${tagOrId}"`);
  }
}

export interface DockerBuilderOptions {
  readonly prisma: PrismaClient;
  readonly logBus: BuildLogBus;
  readonly allowedBuildRoots: readonly string[];
  readonly dockerClient?: Docker;
}

export interface DockerBuilder {
  startReleaseBuild(input: StartBuildInput): Promise<StartedBuildHandle>;
  isBuildActive(releaseId: string): boolean;
}

export function createDockerBuilder(options: DockerBuilderOptions): DockerBuilder {
  const { prisma, logBus, allowedBuildRoots } = options;
  const docker = options.dockerClient ?? getDockerClient();
  const activeBuilds = new Set<string>();

  return {
    isBuildActive(releaseId: string): boolean {
      return activeBuilds.has(releaseId);
    },

    async startReleaseBuild(input: StartBuildInput): Promise<StartedBuildHandle> {
      if (activeBuilds.has(input.releaseId)) {
        throw AppError.conflict('A build is already running for this release');
      }

      const release = await prisma.release.findFirst({
        where: { id: input.releaseId, projectId: input.projectId },
        include: {
          project: {
            select: { id: true, slug: true, repoPath: true },
          },
        },
      });

      if (release === null) {
        throw AppError.notFound('Project or release not found');
      }

      if (
        release.status !== ReleaseStatus.PENDING &&
        release.status !== ReleaseStatus.FAILED &&
        release.status !== ReleaseStatus.BUILT
      ) {
        throw AppError.conflict(`Cannot start a build while release status is ${release.status}`);
      }

      const buildContext = input.buildContext ?? release.buildContext;
      const dockerfilePath = input.dockerfilePath ?? release.dockerfilePath;

      // Validate paths strictly BEFORE marking BUILDING or returning 202.
      const paths = resolveAndValidateBuildPaths({
        allowedRoots: allowedBuildRoots,
        projectRepoPath: release.project.repoPath,
        buildContext,
        dockerfilePath,
      });

      const imageTag = getReleaseImageTag(release.project.slug, release.version);
      const streamId = `build-${release.id}-${String(Date.now())}`;
      const streamUrl = `/api/v1/projects/${release.projectId}/releases/${release.id}/build/logs`;

      activeBuilds.add(input.releaseId);

      try {
        await prisma.$transaction([
          prisma.release.update({
            where: { id: release.id },
            data: {
              status: ReleaseStatus.BUILDING,
              imageTag,
              buildContext,
              dockerfilePath,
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
                stage: 'build_started',
                projectId: release.projectId,
                imageTag,
                streamId,
              },
              ipAddress: input.ctx.ipAddress,
              requestId: input.ctx.requestId,
            },
          }),
        ]);
        await logBus.resetStream(release.id);
        await logBus.publish({
          streamId,
          projectId: release.projectId,
          releaseId: release.id,
          level: 'system',
          line: `Starting Docker build for ${imageTag} (${paths.dockerfileRelativePosix})`,
        });
      } catch (error: unknown) {
        activeBuilds.delete(input.releaseId);
        throw error;
      }

      const completion = (async (): Promise<BuildCompletionResult> => {
        const buildState: { imageId: string | null; streamErrorMessage: string | null } = {
          imageId: null,
          streamErrorMessage: null,
        };
        let remainder = '';

        try {
          const tarStream = tar.pack(paths.contextDir, {
            ignore: (entryName: string) => shouldIgnoreBuildEntry(entryName),
          });

          const buildStream = await docker.buildImage(tarStream, {
            t: imageTag,
            dockerfile: paths.dockerfileRelativePosix,
            labels: {
              [CANARYFORGE_MANAGED_LABEL]: 'true',
              [CANARYFORGE_PROJECT_LABEL]: release.project.slug,
              [CANARYFORGE_RELEASE_LABEL]: release.id,
              [CANARYFORGE_VERSION_LABEL]: release.version,
            },
          });

          const processEvents = async (events: readonly DockerBuildEventLine[]): Promise<void> => {
            for (const evt of events) {
              if (evt.aux?.ID !== undefined && evt.aux.ID.length > 0) {
                buildState.imageId = evt.aux.ID;
              }
              if (typeof evt.stream === 'string') {
                const cleaned = evt.stream.replace(/\r?\n$/, '');
                if (cleaned.length > 0) {
                  await logBus.publish({
                    streamId,
                    projectId: release.projectId,
                    releaseId: release.id,
                    level: 'stdout',
                    line: cleaned,
                  });
                }
              } else if (typeof evt.status === 'string' && evt.status.length > 0) {
                const parts = [evt.id, evt.status, evt.progress].filter(
                  (part): part is string => typeof part === 'string' && part.length > 0,
                );
                await logBus.publish({
                  streamId,
                  projectId: release.projectId,
                  releaseId: release.id,
                  level: 'info',
                  line: parts.join(' '),
                });
              }

              const errMsg = evt.errorDetail?.message ?? evt.error;
              if (typeof errMsg === 'string' && errMsg.length > 0) {
                buildState.streamErrorMessage = errMsg;
                await logBus.publish({
                  streamId,
                  projectId: release.projectId,
                  releaseId: release.id,
                  level: 'error',
                  line: errMsg,
                });
              }
            }
          };

          await new Promise<void>((resolveStream, rejectStream) => {
            let pendingChain: Promise<void> = Promise.resolve();

            buildStream.on('data', (chunk: Buffer | string) => {
              const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
              const parsed = parseNdjsonLines(remainder, text);
              remainder = parsed.remainder;
              if (parsed.events.length > 0) {
                pendingChain = pendingChain.then(() => processEvents(parsed.events));
              }
            });

            buildStream.on('error', (error: Error) => {
              rejectStream(error);
            });

            buildStream.on('end', () => {
              if (remainder.trim().length > 0) {
                const tail = parseNdjsonLines(remainder, '\n');
                remainder = '';
                if (tail.events.length > 0) {
                  pendingChain = pendingChain.then(() => processEvents(tail.events));
                }
              }
              pendingChain.then(resolveStream).catch(rejectStream);
            });
          });

          if (buildState.streamErrorMessage !== null) {
            throw new Error(buildState.streamErrorMessage);
          }

          if (buildState.imageId === null) {
            const inspected = await docker.getImage(imageTag).inspect();
            buildState.imageId = inspected.Id;
          }

          const finalImageId = buildState.imageId;

          await prisma.$transaction([
            prisma.release.update({
              where: { id: release.id },
              data: {
                status: ReleaseStatus.BUILT,
                imageTag,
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
                  stage: 'build_succeeded',
                  projectId: release.projectId,
                  imageTag,
                  imageId: finalImageId,
                },
                ipAddress: input.ctx.ipAddress,
                requestId: input.ctx.requestId,
              },
            }),
          ]);

          await logBus.publish({
            streamId,
            projectId: release.projectId,
            releaseId: release.id,
            level: 'system',
            line: `Build succeeded: ${imageTag} (${finalImageId})`,
            done: true,
            status: 'SUCCEEDED',
          });

          return { status: 'BUILT', imageTag, imageId: finalImageId };
        } catch (error: unknown) {
          const rawMessage = error instanceof Error ? error.message : 'Docker image build failed';
          const truncatedMessage = rawMessage.slice(0, 1000);

          if (buildState.streamErrorMessage === null) {
            await logBus
              .publish({
                streamId,
                projectId: release.projectId,
                releaseId: release.id,
                level: 'error',
                line: truncatedMessage,
              })
              .catch(() => undefined);
          }

          await prisma
            .$transaction([
              prisma.release.update({
                where: { id: release.id },
                data: {
                  status: ReleaseStatus.FAILED,
                  errorMessage: truncatedMessage,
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
                    stage: 'build_failed',
                    projectId: release.projectId,
                    imageTag,
                    error: truncatedMessage,
                  },
                  ipAddress: input.ctx.ipAddress,
                  requestId: input.ctx.requestId,
                },
              }),
            ])
            .catch(() => undefined);

          await logBus
            .publish({
              streamId,
              projectId: release.projectId,
              releaseId: release.id,
              level: 'system',
              line: `Build failed: ${truncatedMessage}`,
              done: true,
              status: 'FAILED',
            })
            .catch(() => undefined);

          return {
            status: 'FAILED',
            imageTag,
            imageId: null,
            errorMessage: truncatedMessage,
          };
        } finally {
          activeBuilds.delete(input.releaseId);
        }
      })();

      return {
        releaseId: release.id,
        projectId: release.projectId,
        imageTag,
        streamId,
        streamUrl,
        completion,
      };
    },
  };
}
