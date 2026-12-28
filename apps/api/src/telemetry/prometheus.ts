import type { TrackMetrics } from '@canaryforge/shared';
import type { AggregatedProjectTelemetry } from './aggregator.js';

export const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

const BYTES_PER_MIB = 1024 * 1024;

export function escapePrometheusLabelValue(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('"', '\\"');
}

function formatNumber(value: number): string {
  return Number.isFinite(value) ? String(value) : '0';
}

function formatLabels(labels: Readonly<Record<string, string>>): string {
  const parts = Object.entries(labels).map(
    ([key, value]) => `${key}="${escapePrometheusLabelValue(value)}"`,
  );
  return `{${parts.join(',')}}`;
}

interface TrackSample {
  readonly projectSlug: string;
  readonly version: 'v1' | 'v2';
  readonly metrics: TrackMetrics;
}

function collectTrackSamples(projects: readonly AggregatedProjectTelemetry[]): TrackSample[] {
  const sorted = [...projects].sort((a, b) => a.projectSlug.localeCompare(b.projectSlug));
  const samples: TrackSample[] = [];
  for (const project of sorted) {
    samples.push({
      projectSlug: project.projectSlug,
      version: 'v1',
      metrics: project.v1,
    });
    if (project.v2 !== null) {
      samples.push({
        projectSlug: project.projectSlug,
        version: 'v2',
        metrics: project.v2,
      });
    }
  }
  return samples;
}

/**
 * Pure, deterministic Prometheus exposition formatter (0.0.4 text format).
 */
export function formatPrometheusMetrics(
  projects: readonly AggregatedProjectTelemetry[],
  wsConnectedClients: number,
): string {
  const samples = collectTrackSamples(projects);
  const lines: string[] = [];

  lines.push(
    '# HELP canaryforge_requests_total Total proxied HTTP requests observed in the active sliding window.',
    '# TYPE canaryforge_requests_total counter',
  );
  for (const sample of samples) {
    lines.push(
      `canaryforge_requests_total${formatLabels({ project: sample.projectSlug, version: sample.version })} ${formatNumber(sample.metrics.totalRequests)}`,
    );
  }

  lines.push(
    '# HELP canaryforge_rps Observed requests per second over the active sliding window.',
    '# TYPE canaryforge_rps gauge',
  );
  for (const sample of samples) {
    lines.push(
      `canaryforge_rps${formatLabels({ project: sample.projectSlug, version: sample.version })} ${formatNumber(sample.metrics.rps)}`,
    );
  }

  lines.push(
    '# HELP canaryforge_error_4xx_percent Percentage of HTTP 4xx responses in the active sliding window.',
    '# TYPE canaryforge_error_4xx_percent gauge',
  );
  for (const sample of samples) {
    lines.push(
      `canaryforge_error_4xx_percent${formatLabels({ project: sample.projectSlug, version: sample.version })} ${formatNumber(sample.metrics.error4xxRatePct)}`,
    );
  }

  lines.push(
    '# HELP canaryforge_error_5xx_percent Percentage of HTTP 5xx responses in the active sliding window.',
    '# TYPE canaryforge_error_5xx_percent gauge',
  );
  for (const sample of samples) {
    lines.push(
      `canaryforge_error_5xx_percent${formatLabels({ project: sample.projectSlug, version: sample.version })} ${formatNumber(sample.metrics.error5xxRatePct)}`,
    );
  }

  lines.push(
    '# HELP canaryforge_latency_ms Request latency quantiles in milliseconds.',
    '# TYPE canaryforge_latency_ms gauge',
  );
  for (const sample of samples) {
    const quantiles: readonly (readonly [string, number])[] = [
      ['0.5', sample.metrics.p50Ms],
      ['0.95', sample.metrics.p95Ms],
      ['0.99', sample.metrics.p99Ms],
    ];
    for (const [quantile, value] of quantiles) {
      lines.push(
        `canaryforge_latency_ms${formatLabels({ project: sample.projectSlug, version: sample.version, quantile })} ${formatNumber(value)}`,
      );
    }
  }

  lines.push(
    '# HELP canaryforge_container_cpu_percent Container CPU utilization percentage.',
    '# TYPE canaryforge_container_cpu_percent gauge',
  );
  for (const sample of samples) {
    lines.push(
      `canaryforge_container_cpu_percent${formatLabels({ project: sample.projectSlug, version: sample.version })} ${formatNumber(sample.metrics.cpuPct)}`,
    );
  }

  lines.push(
    '# HELP canaryforge_container_memory_bytes Container working-set memory usage in bytes.',
    '# TYPE canaryforge_container_memory_bytes gauge',
  );
  for (const sample of samples) {
    const bytes = Math.max(0, Math.round(sample.metrics.memoryMb * BYTES_PER_MIB));
    lines.push(
      `canaryforge_container_memory_bytes${formatLabels({ project: sample.projectSlug, version: sample.version })} ${formatNumber(bytes)}`,
    );
  }

  lines.push(
    '# HELP canaryforge_container_memory_percent Container memory usage percentage of limit.',
    '# TYPE canaryforge_container_memory_percent gauge',
  );
  for (const sample of samples) {
    lines.push(
      `canaryforge_container_memory_percent${formatLabels({ project: sample.projectSlug, version: sample.version })} ${formatNumber(sample.metrics.memoryPct)}`,
    );
  }

  lines.push(
    '# HELP canaryforge_ws_connected_clients Number of currently connected telemetry WebSocket clients.',
    '# TYPE canaryforge_ws_connected_clients gauge',
    `canaryforge_ws_connected_clients ${formatNumber(Math.max(0, wsConnectedClients))}`,
  );

  return `${lines.join('\n')}\n`;
}
