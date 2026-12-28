import { safeParseCanaryConfig, type TrackMetrics } from '@canaryforge/shared';

export const DEFAULT_ROLLOUT_STEP_WEIGHTS = [10, 25, 50, 100] as const;
export const DEFAULT_STEP_DURATION_SECONDS = 30;

export const DEFAULT_SLO_POLICY = {
  maxErrorRatePct: 5,
  maxRelativeErrorDeltaPct: 2,
  maxP95LatencyMs: 500,
  maxLatencyMultiplier: 2.5,
  minSampleRequests: 10,
  consecutiveBreaches: 1,
} as const satisfies CanarySloPolicy;

export interface CanarySloPolicy {
  readonly maxErrorRatePct: number;
  readonly maxRelativeErrorDeltaPct: number;
  readonly maxP95LatencyMs: number;
  readonly maxLatencyMultiplier: number;
  readonly minSampleRequests: number;
  readonly consecutiveBreaches: number;
}

export interface RolloutStepSpec {
  readonly weight: number;
  readonly holdSeconds: number;
}

export interface ProjectRolloutPolicy {
  readonly steps: readonly RolloutStepSpec[];
  readonly autoPromote: boolean;
  readonly autoRollback: boolean;
}

export interface SloTrackSnapshot {
  readonly totalRequests: number;
  readonly error5xxRatePct: number;
  readonly p95LatencyMs: number;
  readonly rps?: number;
  readonly cpuPct?: number;
  readonly memoryPct?: number;
}

export type SloBreachReasonCode =
  | 'ERROR_RATE_EXCEEDED'
  | 'RELATIVE_ERROR_SPIKE'
  | 'P95_LATENCY_EXCEEDED'
  | 'RELATIVE_LATENCY_SPIKE';

export interface SloEvaluationResult {
  readonly healthy: boolean;
  readonly breached: boolean;
  readonly reasonCode?: SloBreachReasonCode;
  readonly summary: string;
  readonly evaluatedAt: string;
  readonly snapshot: {
    readonly v1: SloTrackSnapshot;
    readonly v2: SloTrackSnapshot | null;
    readonly thresholds: CanarySloPolicy;
  };
}

export interface EvaluateCanarySloInput {
  readonly v1: SloTrackSnapshot;
  readonly v2: SloTrackSnapshot | null;
  readonly thresholds?: Partial<CanarySloPolicy>;
  readonly evaluatedAt?: string;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function toSloTrackSnapshot(metrics: TrackMetrics): SloTrackSnapshot {
  return {
    totalRequests: metrics.totalRequests,
    error5xxRatePct: metrics.error5xxRatePct,
    p95LatencyMs: metrics.p95Ms,
    rps: metrics.rps,
    cpuPct: metrics.cpuPct,
    memoryPct: metrics.memoryPct,
  };
}

export function extractSloPolicyFromProject(canaryConfigJson: unknown): CanarySloPolicy {
  if (canaryConfigJson === null || canaryConfigJson === undefined) {
    return { ...DEFAULT_SLO_POLICY };
  }
  const parsed = safeParseCanaryConfig(canaryConfigJson);
  if (!parsed.success) {
    return { ...DEFAULT_SLO_POLICY };
  }
  const { slo } = parsed.data;
  return {
    maxErrorRatePct: slo.maxErrorRatePct,
    maxRelativeErrorDeltaPct: slo.maxErrorRateDeltaPct,
    maxP95LatencyMs: slo.maxP95LatencyMs,
    maxLatencyMultiplier: slo.maxP95LatencyRatio,
    minSampleRequests: slo.minSampleRequests,
    consecutiveBreaches: slo.consecutiveBreaches,
  };
}

export function extractRolloutPolicyFromProject(canaryConfigJson: unknown): ProjectRolloutPolicy {
  if (canaryConfigJson !== null && canaryConfigJson !== undefined) {
    const parsed = safeParseCanaryConfig(canaryConfigJson);
    if (parsed.success) {
      return {
        steps: parsed.data.rollout.steps.map((step) => ({
          weight: step.weight,
          holdSeconds: step.holdSeconds,
        })),
        autoPromote: parsed.data.rollout.autoPromote,
        autoRollback: parsed.data.rollout.autoRollback,
      };
    }
  }

  return {
    steps: DEFAULT_ROLLOUT_STEP_WEIGHTS.map((weight) => ({
      weight,
      holdSeconds: DEFAULT_STEP_DURATION_SECONDS,
    })),
    autoPromote: true,
    autoRollback: true,
  };
}

/**
 * Pure, deterministic SLO evaluator comparing canary (v2) metrics against baseline (v1).
 */
export function evaluateCanarySlo(input: EvaluateCanarySloInput): SloEvaluationResult {
  const thresholds: CanarySloPolicy = {
    maxErrorRatePct: input.thresholds?.maxErrorRatePct ?? DEFAULT_SLO_POLICY.maxErrorRatePct,
    maxRelativeErrorDeltaPct:
      input.thresholds?.maxRelativeErrorDeltaPct ?? DEFAULT_SLO_POLICY.maxRelativeErrorDeltaPct,
    maxP95LatencyMs: input.thresholds?.maxP95LatencyMs ?? DEFAULT_SLO_POLICY.maxP95LatencyMs,
    maxLatencyMultiplier:
      input.thresholds?.maxLatencyMultiplier ?? DEFAULT_SLO_POLICY.maxLatencyMultiplier,
    minSampleRequests: input.thresholds?.minSampleRequests ?? DEFAULT_SLO_POLICY.minSampleRequests,
    consecutiveBreaches:
      input.thresholds?.consecutiveBreaches ?? DEFAULT_SLO_POLICY.consecutiveBreaches,
  };
  const evaluatedAt = input.evaluatedAt ?? new Date().toISOString();
  const { v1, v2 } = input;
  const snapshot = { v1, v2, thresholds };

  if (v2 === null || v2.totalRequests < thresholds.minSampleRequests) {
    const sampleCount = v2?.totalRequests ?? 0;
    return {
      healthy: true,
      breached: false,
      summary: `Insufficient v2 sample size (${String(sampleCount)}/${String(thresholds.minSampleRequests)} requests); holding SLO evaluation`,
      evaluatedAt,
      snapshot,
    };
  }

  if (v2.error5xxRatePct > thresholds.maxErrorRatePct) {
    return {
      healthy: false,
      breached: true,
      reasonCode: 'ERROR_RATE_EXCEEDED',
      summary: `v2 5xx error rate ${String(round2(v2.error5xxRatePct))}% exceeded threshold ${String(thresholds.maxErrorRatePct)}%`,
      evaluatedAt,
      snapshot,
    };
  }

  const errorDelta = round2(v2.error5xxRatePct - v1.error5xxRatePct);
  if (errorDelta > thresholds.maxRelativeErrorDeltaPct) {
    return {
      healthy: false,
      breached: true,
      reasonCode: 'RELATIVE_ERROR_SPIKE',
      summary: `v2 5xx error rate spiked +${String(errorDelta)}% above v1 baseline (max delta ${String(thresholds.maxRelativeErrorDeltaPct)}%)`,
      evaluatedAt,
      snapshot,
    };
  }

  if (v2.p95LatencyMs > thresholds.maxP95LatencyMs) {
    return {
      healthy: false,
      breached: true,
      reasonCode: 'P95_LATENCY_EXCEEDED',
      summary: `v2 p95 latency ${String(round2(v2.p95LatencyMs))}ms exceeded threshold ${String(thresholds.maxP95LatencyMs)}ms`,
      evaluatedAt,
      snapshot,
    };
  }

  if (v1.p95LatencyMs > 0 && v2.p95LatencyMs > v1.p95LatencyMs * thresholds.maxLatencyMultiplier) {
    const ratio = round2(v2.p95LatencyMs / v1.p95LatencyMs);
    return {
      healthy: false,
      breached: true,
      reasonCode: 'RELATIVE_LATENCY_SPIKE',
      summary: `v2 p95 latency ${String(round2(v2.p95LatencyMs))}ms is ${String(ratio)}x v1 baseline ${String(round2(v1.p95LatencyMs))}ms (max ${String(thresholds.maxLatencyMultiplier)}x)`,
      evaluatedAt,
      snapshot,
    };
  }

  return {
    healthy: true,
    breached: false,
    summary: `Canary v2 healthy (5xx ${String(round2(v2.error5xxRatePct))}%, p95 ${String(round2(v2.p95LatencyMs))}ms across ${String(v2.totalRequests)} requests)`,
    evaluatedAt,
    snapshot,
  };
}
