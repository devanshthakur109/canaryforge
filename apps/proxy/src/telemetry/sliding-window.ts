import type { TargetVersion } from '../router.js';

export const DEFAULT_WINDOW_SECONDS = 60;
export const DEFAULT_MAX_SAMPLES_PER_BUCKET = 500;
export const PROXY_TELEMETRY_PATH = '/__canaryforge/telemetry';

export interface RequestMetricInput {
  readonly projectSlug: string;
  readonly version: TargetVersion;
  readonly statusCode: number;
  readonly latencyMs: number;
  readonly timestamp?: number | string;
}

export interface ProxyVersionMetrics {
  readonly version: TargetVersion;
  readonly totalRequests: number;
  readonly rps: number;
  readonly error4xxCount: number;
  readonly error5xxCount: number;
  readonly error4xxPct: number;
  readonly error5xxPct: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly windowSeconds: number;
}

export interface ProjectProxyTelemetrySnapshot {
  readonly projectSlug: string;
  readonly timestamp: string;
  readonly windowSeconds: number;
  readonly v1: ProxyVersionMetrics;
  readonly v2: ProxyVersionMetrics;
}

export interface SlidingWindowMetricsOptions {
  readonly windowSeconds?: number;
  readonly maxSamplesPerBucket?: number;
  readonly rng?: () => number;
}

interface TimeBucket {
  epochSecond: number;
  totalRequests: number;
  error4xxCount: number;
  error5xxCount: number;
  readonly samples: number[];
}

interface VersionSeries {
  readonly buckets: TimeBucket[];
}

interface ProjectSeries {
  readonly v1: VersionSeries;
  readonly v2: VersionSeries;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function createBucket(): TimeBucket {
  return {
    epochSecond: -1,
    totalRequests: 0,
    error4xxCount: 0,
    error5xxCount: 0,
    samples: [],
  };
}

function createVersionSeries(windowSeconds: number): VersionSeries {
  return {
    buckets: Array.from({ length: windowSeconds }, () => createBucket()),
  };
}

function toEpochSecond(timestamp: number | string | undefined): number {
  if (typeof timestamp === 'number' && Number.isFinite(timestamp)) {
    return Math.floor(timestamp / 1000);
  }
  if (typeof timestamp === 'string') {
    const parsed = Date.parse(timestamp);
    if (Number.isFinite(parsed)) {
      return Math.floor(parsed / 1000);
    }
  }
  return Math.floor(Date.now() / 1000);
}

interface WeightedSample {
  readonly value: number;
  readonly weight: number;
}

function computeWeightedPercentile(
  sortedSamples: readonly WeightedSample[],
  percentile: number,
  totalWeight: number,
): number {
  if (sortedSamples.length === 0 || totalWeight <= 0) {
    return 0;
  }
  const target = (percentile / 100) * totalWeight;
  let cumulative = 0;
  for (const sample of sortedSamples) {
    cumulative += sample.weight;
    if (cumulative >= target) {
      return round2(sample.value);
    }
  }
  const last = sortedSamples[sortedSamples.length - 1];
  return round2(last?.value ?? 0);
}

function emptyVersionMetrics(version: TargetVersion, windowSeconds: number): ProxyVersionMetrics {
  return {
    version,
    totalRequests: 0,
    rps: 0,
    error4xxCount: 0,
    error5xxCount: 0,
    error4xxPct: 0,
    error5xxPct: 0,
    p50Ms: 0,
    p95Ms: 0,
    p99Ms: 0,
    windowSeconds,
  };
}

/**
 * Memory-bounded sliding-window telemetry collector using a fixed ring of 1-second
 * buckets and per-bucket reservoir sampling keyed by projectSlug -> version.
 */
export class SlidingWindowMetrics {
  public readonly windowSeconds: number;
  public readonly maxSamplesPerBucket: number;
  private readonly rng: () => number;
  private readonly projects = new Map<string, ProjectSeries>();

  public constructor(options: SlidingWindowMetricsOptions = {}) {
    const windowSeconds = options.windowSeconds ?? DEFAULT_WINDOW_SECONDS;
    const maxSamplesPerBucket = options.maxSamplesPerBucket ?? DEFAULT_MAX_SAMPLES_PER_BUCKET;

    if (!Number.isInteger(windowSeconds) || windowSeconds < 1 || windowSeconds > 3600) {
      throw new Error('windowSeconds must be an integer between 1 and 3600');
    }
    if (
      !Number.isInteger(maxSamplesPerBucket) ||
      maxSamplesPerBucket < 1 ||
      maxSamplesPerBucket > 50_000
    ) {
      throw new Error('maxSamplesPerBucket must be an integer between 1 and 50000');
    }

    this.windowSeconds = windowSeconds;
    this.maxSamplesPerBucket = maxSamplesPerBucket;
    this.rng = options.rng ?? Math.random;
  }

  public recordRequest(input: RequestMetricInput): void {
    const epochSecond = toEpochSecond(input.timestamp);
    const latencyMs =
      Number.isFinite(input.latencyMs) && input.latencyMs >= 0 ? input.latencyMs : 0;

    let project = this.projects.get(input.projectSlug);
    if (project === undefined) {
      project = {
        v1: createVersionSeries(this.windowSeconds),
        v2: createVersionSeries(this.windowSeconds),
      };
      this.projects.set(input.projectSlug, project);
    }

    const series = input.version === 'v1' ? project.v1 : project.v2;
    const slot = ((epochSecond % this.windowSeconds) + this.windowSeconds) % this.windowSeconds;
    const bucket = series.buckets[slot];
    if (bucket === undefined) {
      return;
    }

    if (bucket.epochSecond !== epochSecond) {
      // Ignore stale out-of-order events targeting an already-recycled newer second
      if (bucket.epochSecond > epochSecond) {
        return;
      }
      bucket.epochSecond = epochSecond;
      bucket.totalRequests = 0;
      bucket.error4xxCount = 0;
      bucket.error5xxCount = 0;
      bucket.samples.length = 0;
    }

    bucket.totalRequests += 1;
    if (input.statusCode >= 400 && input.statusCode < 500) {
      bucket.error4xxCount += 1;
    } else if (input.statusCode >= 500 && input.statusCode < 600) {
      bucket.error5xxCount += 1;
    }

    // Bounded reservoir sampling (Algorithm R) keeps memory strictly capped under high RPS
    if (bucket.samples.length < this.maxSamplesPerBucket) {
      bucket.samples.push(latencyMs);
    } else {
      const replaceIndex = Math.floor(this.rng() * bucket.totalRequests);
      if (replaceIndex < this.maxSamplesPerBucket) {
        bucket.samples[replaceIndex] = latencyMs;
      }
    }
  }

  private summarizeSeries(
    series: VersionSeries | undefined,
    version: TargetVersion,
    nowSec: number,
  ): ProxyVersionMetrics {
    if (series === undefined) {
      return emptyVersionMetrics(version, this.windowSeconds);
    }

    const cutoffSec = nowSec - this.windowSeconds + 1;
    let totalRequests = 0;
    let error4xxCount = 0;
    let error5xxCount = 0;
    let earliestActiveSec: number | undefined;
    let totalSampleWeight = 0;
    const weightedSamples: WeightedSample[] = [];

    for (const bucket of series.buckets) {
      if (bucket.epochSecond < cutoffSec || bucket.epochSecond > nowSec) {
        continue;
      }
      if (bucket.totalRequests === 0) {
        continue;
      }
      if (earliestActiveSec === undefined || bucket.epochSecond < earliestActiveSec) {
        earliestActiveSec = bucket.epochSecond;
      }
      totalRequests += bucket.totalRequests;
      error4xxCount += bucket.error4xxCount;
      error5xxCount += bucket.error5xxCount;
      if (bucket.samples.length > 0) {
        const sampleWeight = bucket.totalRequests / bucket.samples.length;
        for (const sample of bucket.samples) {
          weightedSamples.push({ value: sample, weight: sampleWeight });
        }
        totalSampleWeight += bucket.totalRequests;
      }
    }

    if (totalRequests === 0 || earliestActiveSec === undefined) {
      return emptyVersionMetrics(version, this.windowSeconds);
    }

    const activeWindowSeconds = Math.min(
      this.windowSeconds,
      Math.max(1, nowSec - earliestActiveSec + 1),
    );
    weightedSamples.sort((a, b) => a.value - b.value);

    return {
      version,
      totalRequests,
      rps: round2(totalRequests / activeWindowSeconds),
      error4xxCount,
      error5xxCount,
      error4xxPct: round2((error4xxCount / totalRequests) * 100),
      error5xxPct: round2((error5xxCount / totalRequests) * 100),
      p50Ms: computeWeightedPercentile(weightedSamples, 50, totalSampleWeight),
      p95Ms: computeWeightedPercentile(weightedSamples, 95, totalSampleWeight),
      p99Ms: computeWeightedPercentile(weightedSamples, 99, totalSampleWeight),
      windowSeconds: this.windowSeconds,
    };
  }

  public getSnapshot(
    projectSlug: string,
    nowMs: number = Date.now(),
  ): ProjectProxyTelemetrySnapshot {
    const nowSec = Math.floor(nowMs / 1000);
    const project = this.projects.get(projectSlug);
    return {
      projectSlug,
      timestamp: new Date(nowMs).toISOString(),
      windowSeconds: this.windowSeconds,
      v1: this.summarizeSeries(project?.v1, 'v1', nowSec),
      v2: this.summarizeSeries(project?.v2, 'v2', nowSec),
    };
  }

  public getProjectSlugs(): readonly string[] {
    return Array.from(this.projects.keys());
  }

  public getAllSnapshots(
    nowMs: number = Date.now(),
  ): Readonly<Record<string, ProjectProxyTelemetrySnapshot>> {
    const result: Record<string, ProjectProxyTelemetrySnapshot> = {};
    for (const slug of this.projects.keys()) {
      result[slug] = this.getSnapshot(slug, nowMs);
    }
    return result;
  }

  public getStoredSampleCount(projectSlug: string, version: TargetVersion): number {
    const project = this.projects.get(projectSlug);
    if (project === undefined) {
      return 0;
    }
    const series = version === 'v1' ? project.v1 : project.v2;
    let total = 0;
    for (const bucket of series.buckets) {
      total += bucket.samples.length;
    }
    return total;
  }

  public removeProject(projectSlug: string): boolean {
    return this.projects.delete(projectSlug);
  }

  public pruneStaleProjects(
    nowMs: number = Date.now(),
    maxIdleSeconds: number = this.windowSeconds,
  ): number {
    const cutoffSec = Math.floor(nowMs / 1000) - Math.max(1, maxIdleSeconds) + 1;
    let removed = 0;

    for (const [slug, project] of this.projects.entries()) {
      let latestEpochSec = -1;
      for (const bucket of project.v1.buckets) {
        if (bucket.epochSecond > latestEpochSec) {
          latestEpochSec = bucket.epochSecond;
        }
      }
      for (const bucket of project.v2.buckets) {
        if (bucket.epochSecond > latestEpochSec) {
          latestEpochSec = bucket.epochSecond;
        }
      }
      if (latestEpochSec < cutoffSec) {
        this.projects.delete(slug);
        removed += 1;
      }
    }

    return removed;
  }

  public reset(): void {
    this.projects.clear();
  }
}

export function createSlidingWindowMetrics(
  options?: SlidingWindowMetricsOptions,
): SlidingWindowMetrics {
  return new SlidingWindowMetrics(options);
}
