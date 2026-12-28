import type Docker from 'dockerode';
import { getDockerClient, withDockerTimeout } from '../docker/client.js';

export const DEFAULT_STATS_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_STATS_TIMEOUT_MS = 5_000;

export interface ParsedContainerStats {
  readonly cpuPct: number;
  readonly memoryMb: number;
  readonly memoryLimitMb: number;
  readonly memoryPct: number;
}

export type ContainerTrack = 'v1' | 'v2';

export interface ContainerStatsSnapshot extends ParsedContainerStats {
  readonly containerId: string;
  readonly projectSlug: string;
  readonly releaseId: string | null;
  readonly versionLabel: string | null;
  readonly track: ContainerTrack | null;
  readonly updatedAt: string;
}

export interface DockerStatsLogger {
  readonly warn?: (obj: Record<string, unknown>, msg: string) => void;
  readonly debug?: (obj: Record<string, unknown>, msg: string) => void;
}

export interface DockerStatsPollerOptions {
  readonly docker?: Docker;
  readonly intervalMs?: number;
  readonly statsTimeoutMs?: number;
  readonly logger?: DockerStatsLogger;
}

export interface DockerStatsPollerInstance {
  readonly start: () => void;
  readonly stop: () => Promise<void>;
  readonly pollOnce: () => Promise<readonly ContainerStatsSnapshot[]>;
  readonly getProjectContainerStats: (projectSlug: string) => {
    readonly v1: ContainerStatsSnapshot | null;
    readonly v2: ContainerStatsSnapshot | null;
  };
  readonly getAllContainerStats: () => readonly ContainerStatsSnapshot[];
}

function round2(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.round(value * 100) / 100;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readHttpStatusCode(error: unknown): number | undefined {
  const record = asRecord(error);
  const status = record?.['statusCode'];
  return typeof status === 'number' ? status : undefined;
}

/**
 * Safely computes CPU% and working-set Memory metrics from a raw Dockerode stats payload.
 * Guards against zero/missing precpu_stats, missing online_cpus (common on Docker Desktop Windows),
 * and cgroup v1/v2 cache fields so NaN/Infinity never occur.
 */
export function parseDockerContainerStats(raw: unknown): ParsedContainerStats {
  const root = asRecord(raw);
  const cpuStats = asRecord(root?.['cpu_stats']);
  const preCpuStats = asRecord(root?.['precpu_stats']);
  const cpuUsage = asRecord(cpuStats?.['cpu_usage']);
  const preCpuUsage = asRecord(preCpuStats?.['cpu_usage']);

  const totalUsage = asFiniteNumber(cpuUsage?.['total_usage']) ?? 0;
  const preTotalUsage = asFiniteNumber(preCpuUsage?.['total_usage']) ?? 0;
  const systemUsage = asFiniteNumber(cpuStats?.['system_cpu_usage']) ?? 0;
  const preSystemUsage = asFiniteNumber(preCpuStats?.['system_cpu_usage']) ?? 0;

  const cpuDelta = totalUsage - preTotalUsage;
  const systemDelta = systemUsage - preSystemUsage;

  const rawOnlineCpus = asFiniteNumber(cpuStats?.['online_cpus']);
  const perCpuUsage = cpuUsage?.['percpu_usage'];
  const perCpuCount = Array.isArray(perCpuUsage) ? perCpuUsage.length : 0;
  const onlineCpus =
    rawOnlineCpus !== undefined && rawOnlineCpus > 0
      ? rawOnlineCpus
      : perCpuCount > 0
        ? perCpuCount
        : 1;

  const rawCpuPct =
    preSystemUsage > 0 && systemDelta > 0 && cpuDelta > 0
      ? (cpuDelta / systemDelta) * onlineCpus * 100
      : 0;

  const memoryStats = asRecord(root?.['memory_stats']);
  const memoryInnerStats = asRecord(memoryStats?.['stats']);
  const rawMemoryUsage = Math.max(0, asFiniteNumber(memoryStats?.['usage']) ?? 0);
  const rawCache =
    asFiniteNumber(memoryInnerStats?.['cache']) ??
    asFiniteNumber(memoryInnerStats?.['inactive_file']) ??
    0;
  const workingSetBytes = Math.max(0, rawMemoryUsage - Math.max(0, rawCache));
  const rawLimitBytes = asFiniteNumber(memoryStats?.['limit']) ?? 0;
  const limitBytes = rawLimitBytes > 0 ? rawLimitBytes : 0;

  const bytesPerMb = 1024 * 1024;
  const memoryMb = round2(workingSetBytes / bytesPerMb);
  const memoryLimitMb = round2(limitBytes / bytesPerMb);
  const memoryPct =
    limitBytes > 0 ? round2(Math.min(100, Math.max(0, (workingSetBytes / limitBytes) * 100))) : 0;

  return {
    cpuPct: round2(Math.max(0, rawCpuPct)),
    memoryMb,
    memoryLimitMb,
    memoryPct,
  };
}

const V1_VERSION_PATTERN = /^v1(?:$|[.\-_])/i;
const V2_VERSION_PATTERN = /^v2(?:$|[.\-_])/i;

/**
 * Resolves a container's deployment track ('v1' | 'v2') from Docker labels.
 * Prefers the explicit `canaryforge.track` label and falls back to semver/tagged
 * `canaryforge.version` values (e.g. `v1.0.0`, `v2-rc1`, `v2_canary`).
 */
export function resolveTrack(labels: Readonly<Record<string, string>>): ContainerTrack | null {
  const trackLabel = labels['canaryforge.track']?.trim().toLowerCase();
  if (trackLabel === 'v1') {
    return 'v1';
  }
  if (trackLabel === 'v2') {
    return 'v2';
  }

  const versionLabel = labels['canaryforge.version']?.trim();
  if (versionLabel !== undefined && versionLabel.length > 0) {
    if (V1_VERSION_PATTERN.test(versionLabel)) {
      return 'v1';
    }
    if (V2_VERSION_PATTERN.test(versionLabel)) {
      return 'v2';
    }
  }
  return null;
}

export function createDockerStatsPoller(
  options: DockerStatsPollerOptions = {},
): DockerStatsPollerInstance {
  const docker = options.docker ?? getDockerClient();
  const intervalMs = options.intervalMs ?? DEFAULT_STATS_POLL_INTERVAL_MS;
  const statsTimeoutMs = options.statsTimeoutMs ?? DEFAULT_STATS_TIMEOUT_MS;
  const logger = options.logger;

  let timer: NodeJS.Timeout | undefined;
  let polling = false;
  let stopping = false;
  let inFlight: Promise<readonly ContainerStatsSnapshot[]> | null = null;
  let latestSnapshot: ReadonlyMap<string, ContainerStatsSnapshot> = new Map();

  const pollOnce = async (): Promise<readonly ContainerStatsSnapshot[]> => {
    if (stopping || polling) {
      return Array.from(latestSnapshot.values());
    }
    polling = true;

    const work = (async (): Promise<readonly ContainerStatsSnapshot[]> => {
      try {
        const containers = await withDockerTimeout(
          docker.listContainers({
            all: false,
            filters: { label: ['canaryforge.managed=true'] },
          }),
          statsTimeoutMs,
          'listContainers(stats)',
        );

        const settled = await Promise.allSettled(
          containers.map(async (containerInfo): Promise<ContainerStatsSnapshot | null> => {
            const labels = containerInfo.Labels;
            const projectSlug = labels['canaryforge.project']?.trim();
            if (projectSlug === undefined || projectSlug === '') {
              return null;
            }

            try {
              const container = docker.getContainer(containerInfo.Id);
              const rawStats: unknown = await withDockerTimeout(
                container.stats({ stream: false }),
                statsTimeoutMs,
                `stats(${containerInfo.Id.slice(0, 12)})`,
              );
              const parsed = parseDockerContainerStats(rawStats);
              return {
                containerId: containerInfo.Id,
                projectSlug,
                releaseId: labels['canaryforge.releaseId']?.trim() ?? null,
                versionLabel: labels['canaryforge.version']?.trim() ?? null,
                track: resolveTrack(labels),
                updatedAt: new Date().toISOString(),
                ...parsed,
              };
            } catch (error: unknown) {
              const statusCode = readHttpStatusCode(error);
              if (statusCode === 404 || statusCode === 409) {
                logger?.debug?.(
                  { containerId: containerInfo.Id, statusCode },
                  'Ignoring container that exited during stats poll',
                );
                return null;
              }
              logger?.warn?.(
                {
                  containerId: containerInfo.Id,
                  error: error instanceof Error ? error.message : 'Unknown stats error',
                },
                'Failed to collect stats for managed container',
              );
              return null;
            }
          }),
        );

        const next = new Map<string, ContainerStatsSnapshot>();
        for (const entry of settled) {
          if (entry.status !== 'fulfilled' || entry.value === null) {
            continue;
          }
          next.set(entry.value.containerId, entry.value);
        }

        latestSnapshot = next;
        return Array.from(next.values());
      } catch (error: unknown) {
        logger?.warn?.(
          { error: error instanceof Error ? error.message : 'Unknown listContainers error' },
          'Docker stats poll loop failed; retaining last snapshot',
        );
        return Array.from(latestSnapshot.values());
      } finally {
        polling = false;
      }
    })();

    inFlight = work;
    try {
      return await work;
    } finally {
      if (inFlight === work) {
        inFlight = null;
      }
    }
  };

  const start = (): void => {
    if (stopping || timer !== undefined) {
      return;
    }
    void pollOnce();
    timer = setInterval(() => {
      void pollOnce();
    }, intervalMs);
    timer.unref();
  };

  const stop = async (): Promise<void> => {
    stopping = true;
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    if (inFlight !== null) {
      await inFlight.catch(() => []);
    }
  };

  const getProjectContainerStats = (
    projectSlug: string,
  ): {
    readonly v1: ContainerStatsSnapshot | null;
    readonly v2: ContainerStatsSnapshot | null;
  } => {
    let v1: ContainerStatsSnapshot | null = null;
    let v2: ContainerStatsSnapshot | null = null;

    for (const snapshot of latestSnapshot.values()) {
      if (snapshot.projectSlug !== projectSlug) {
        continue;
      }
      if (snapshot.track === 'v1') {
        v1 = snapshot;
      } else if (snapshot.track === 'v2') {
        v2 = snapshot;
      }
    }

    return { v1, v2 };
  };

  const getAllContainerStats = (): readonly ContainerStatsSnapshot[] =>
    Array.from(latestSnapshot.values());

  return {
    start,
    stop,
    pollOnce,
    getProjectContainerStats,
    getAllContainerStats,
  };
}
