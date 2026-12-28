import { createHmac } from 'node:crypto';
import type { IncidentTimelineEvent, IncidentTimelinePhase } from '@canaryforge/shared';
import type { Incident } from '@prisma/client';
import type { Redis } from 'ioredis';
import {
  AuditAction,
  CanaryState,
  IncidentSeverity,
  IncidentStatus,
  IncidentTriggerReason,
  ProjectStatus,
  ReleaseStatus,
  ReleaseTrack,
  TrafficRuleMode,
  type Prisma,
  type PrismaClient,
  type UserRole,
} from '../db/prisma.js';
import { acquireRedisLock } from '../db/redis-lock.js';
import type { ContainerLifecycleService } from '../docker/lifecycle.js';
import { AppError } from '../errors/app-error.js';
import {
  syncProjectRouteToProxy,
  type ProxySyncDependencies,
  type ProxySyncLogger,
  type ProxySyncResult,
} from '../proxy-sync/publisher.js';
import { assertSafeEgressUrl } from '../security/ssrf.js';
import type { TelemetryAggregatorInstance } from '../telemetry/aggregator.js';
import type { SloBreachReasonCode, SloEvaluationResult } from './slo-evaluator.js';
import { PROJECT_TRANSITION_LOCK_PREFIX, type SloBreachContext } from './state-machine.js';

export type RollbackTriggerType = 'AUTO_SLO_BREACH' | 'MANUAL_EMERGENCY';

const DEFAULT_WEBHOOK_TIMEOUT_MS = 3_000;
const DEFAULT_WEBHOOK_MAX_ATTEMPTS = 3;
const DEFAULT_WEBHOOK_BASE_BACKOFF_MS = 100;
const DEFAULT_LOG_CAPTURE_TIMEOUT_MS = 2_000;
const DEFAULT_QUARANTINE_TIMEOUT_MS = 10_000;
const DEFAULT_LOG_TAIL_LINES = 50;
const DEFAULT_ROLLBACK_LOCK_TTL_MS = 15_000;
const PROXY_SYNC_RETRY_DELAY_MS = 100;
export const ROLLBACK_LOCK_KEY_PREFIX = PROJECT_TRANSITION_LOCK_PREFIX;
export const BREACH_STREAK_KEY_PREFIX = 'canaryforge:canary:breach-streak:';
const RUNNABLE_STATUSES: readonly ReleaseStatus[] = [
  ReleaseStatus.HEALTHY,
  ReleaseStatus.CANARY,
  ReleaseStatus.PROMOTED,
];

export interface ExecuteRollbackInput {
  readonly projectId: string;
  readonly triggerType: RollbackTriggerType;
  readonly breachResult?: SloEvaluationResult;
  readonly actorUserId?: string;
  readonly webhookUrl?: string;
  readonly reason?: string;
}

export interface RollbackEngineOptions {
  readonly prisma: PrismaClient;
  readonly redis: Redis;
  readonly lifecycleService?: Pick<
    ContainerLifecycleService,
    'getContainerLogs' | 'stopReleaseContainer'
  >;
  readonly telemetryAggregator?: TelemetryAggregatorInstance;
  readonly defaultWebhookUrl?: string;
  readonly webhookSigningSecret: string;
  readonly webhookTimeoutMs?: number;
  readonly webhookMaxAttempts?: number;
  readonly webhookBaseBackoffMs?: number;
  readonly logCaptureTimeoutMs?: number;
  readonly quarantineTimeoutMs?: number;
  readonly lockTtlMs?: number;
  readonly allowLoopbackWebhook?: boolean;
  readonly logger?: ProxySyncLogger;
  readonly upstreamHost?: string;
  readonly fetchImpl?: typeof fetch;
  readonly syncRouteFn?: (
    projectId: string,
    deps?: ProxySyncDependencies,
  ) => Promise<ProxySyncResult>;
}

export interface RollbackExecutionResult {
  readonly incident: Incident;
  readonly trafficCutoverMs: number;
  readonly rollbackDurationMs: number;
  readonly quarantinedReleaseId: string | null;
  readonly webhookDelivered: boolean;
  readonly webhookAttempts: number;
  readonly proxySynced: boolean;
  readonly proxySyncError?: string;
}

export interface RollbackEngineInstance {
  readonly executeRollback: (input: ExecuteRollbackInput) => Promise<RollbackExecutionResult>;
  readonly handleSloBreach: (context: SloBreachContext) => Promise<void>;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${String(timeoutMs)}ms`));
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function computeWebhookSignature(secret: string, rawBody: string): string {
  const digest = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  return `sha256=${digest}`;
}

export function mapBreachReasonToTrigger(
  triggerType: RollbackTriggerType,
  reasonCode: SloBreachReasonCode | undefined,
): IncidentTriggerReason {
  if (triggerType === 'MANUAL_EMERGENCY') {
    return IncidentTriggerReason.MANUAL_EMERGENCY;
  }
  switch (reasonCode) {
    case 'P95_LATENCY_EXCEEDED':
    case 'RELATIVE_LATENCY_SPIKE':
      return IncidentTriggerReason.P95_LATENCY_SLO;
    case 'ERROR_RATE_EXCEEDED':
    case 'RELATIVE_ERROR_SPIKE':
    default:
      return IncidentTriggerReason.ERROR_RATE_SLO;
  }
}

function readConfiguredWebhookUrl(canaryConfigJson: unknown): string | undefined {
  if (typeof canaryConfigJson !== 'object' || canaryConfigJson === null) {
    return undefined;
  }
  const notifications = (canaryConfigJson as Record<string, unknown>)['notifications'];
  if (typeof notifications !== 'object' || notifications === null) {
    return undefined;
  }
  const webhookUrl = (notifications as Record<string, unknown>)['webhookUrl'];
  return typeof webhookUrl === 'string' && webhookUrl.trim().length > 0
    ? webhookUrl.trim()
    : undefined;
}

function timelineEvent(
  phase: IncidentTimelinePhase,
  message: string,
  metadata?: Record<string, unknown>,
): IncidentTimelineEvent {
  return {
    timestamp: new Date().toISOString(),
    phase,
    message,
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

export function createRollbackEngine(options: RollbackEngineOptions): RollbackEngineInstance {
  const { prisma, redis, lifecycleService, telemetryAggregator, logger, upstreamHost } = options;
  const webhookSigningSecret = options.webhookSigningSecret;
  const defaultWebhookUrl = options.defaultWebhookUrl;
  const webhookTimeoutMs = options.webhookTimeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
  const webhookMaxAttempts = Math.max(
    1,
    options.webhookMaxAttempts ?? DEFAULT_WEBHOOK_MAX_ATTEMPTS,
  );
  const webhookBaseBackoffMs = Math.max(
    1,
    options.webhookBaseBackoffMs ?? DEFAULT_WEBHOOK_BASE_BACKOFF_MS,
  );
  const logCaptureTimeoutMs = options.logCaptureTimeoutMs ?? DEFAULT_LOG_CAPTURE_TIMEOUT_MS;
  const quarantineTimeoutMs = options.quarantineTimeoutMs ?? DEFAULT_QUARANTINE_TIMEOUT_MS;
  const lockTtlMs = options.lockTtlMs ?? DEFAULT_ROLLBACK_LOCK_TTL_MS;
  const allowLoopbackWebhook =
    options.allowLoopbackWebhook ?? process.env['NODE_ENV'] !== 'production';
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const syncRouteFn = options.syncRouteFn ?? syncProjectRouteToProxy;
  const inFlightRollbacks = new Map<string, Promise<RollbackExecutionResult>>();

  const syncDeps = {
    prisma,
    redis,
    ...(logger !== undefined ? { logger } : {}),
    ...(upstreamHost !== undefined ? { upstreamHost } : {}),
  };

  const resolveActor = async (
    actorUserId: string | undefined,
  ): Promise<{
    readonly id: string;
    readonly email: string;
    readonly role: UserRole;
  } | null> => {
    if (actorUserId === undefined) {
      return null;
    }
    return prisma.user.findUnique({
      where: { id: actorUserId },
      select: { id: true, email: true, role: true },
    });
  };

  const executeRollbackUnlocked = async (
    input: ExecuteRollbackInput,
  ): Promise<RollbackExecutionResult> => {
    const startedPerfMs = performance.now();
    const detectedAt = new Date();
    const timeline: IncidentTimelineEvent[] = [];

    const project = await prisma.project.findUnique({
      where: { id: input.projectId },
      select: {
        id: true,
        slug: true,
        canaryConfigJson: true,
        trafficRule: {
          select: {
            stableWeight: true,
            canaryWeight: true,
          },
        },
        activeCanaryRelease: {
          select: {
            id: true,
            version: true,
            containerId: true,
            status: true,
            createdById: true,
          },
        },
        releases: {
          where: {
            track: ReleaseTrack.V2,
            status: { in: [...RUNNABLE_STATUSES] },
          },
          orderBy: [{ startedAt: 'desc' }, { updatedAt: 'desc' }],
          take: 1,
          select: {
            id: true,
            version: true,
            containerId: true,
            status: true,
            createdById: true,
          },
        },
      },
    });

    if (project === null) {
      throw AppError.notFound(`Project "${input.projectId}" not found`);
    }

    const previousStableWeight = project.trafficRule?.stableWeight ?? 100;
    const previousCanaryWeight = project.trafficRule?.canaryWeight ?? 0;
    const canaryRelease = project.activeCanaryRelease ?? project.releases[0] ?? null;
    const triggerReason = mapBreachReasonToTrigger(
      input.triggerType,
      input.breachResult?.reasonCode,
    );
    const summary =
      input.breachResult?.summary ??
      input.reason ??
      (input.triggerType === 'MANUAL_EMERGENCY'
        ? `Manual emergency rollback executed for project "${project.slug}"`
        : `Autonomous SLO breach rollback triggered for project "${project.slug}"`);

    timeline.push(
      timelineEvent('DETECTED', summary, {
        triggerType: input.triggerType,
        reasonCode: input.breachResult?.reasonCode ?? null,
        previousStableWeight,
        previousCanaryWeight,
      }),
    );

    const actor = await resolveActor(input.actorUserId);

    // STEP 1 (<1s latency-critical traffic cutover FIRST — zero Docker/webhook I/O beforehand)
    timeline.push(
      timelineEvent('ROLLBACK_INITIATED', 'Shifting traffic to 100% v1 / 0% v2', {
        projectSlug: project.slug,
      }),
    );

    await prisma.$transaction(async (tx) => {
      await tx.trafficRule.upsert({
        where: { projectId: project.id },
        create: {
          projectId: project.id,
          stableWeight: 100,
          canaryWeight: 0,
          mode: TrafficRuleMode.ROLLBACK_LOCKED,
          canaryState: CanaryState.ROLLED_BACK,
          currentStepIndex: 0,
          configVersion: 1,
        },
        update: {
          stableWeight: 100,
          canaryWeight: 0,
          mode: TrafficRuleMode.ROLLBACK_LOCKED,
          canaryState: CanaryState.ROLLED_BACK,
          currentStepIndex: 0,
          configVersion: { increment: 1 },
        },
      });
      await tx.project.update({
        where: { id: project.id },
        data: {
          status: ProjectStatus.ROLLED_BACK,
          activeCanaryReleaseId: null,
        },
      });
    });

    let syncResult = await syncRouteFn(project.id, syncDeps);
    if (!syncResult.ok) {
      await sleep(PROXY_SYNC_RETRY_DELAY_MS);
      syncResult = await syncRouteFn(project.id, syncDeps);
    }

    const proxySynced = syncResult.ok;
    const proxySyncError = syncResult.ok ? undefined : syncResult.error;
    const trafficCutoverMs = round2(performance.now() - startedPerfMs);
    const rolledBackAt = new Date();

    // Clear any lingering consecutive breach counter once rollback cutover is recorded.
    await redis.del(`${BREACH_STREAK_KEY_PREFIX}${project.id}`).catch(() => undefined);

    if (proxySynced) {
      timeline.push(
        timelineEvent(
          'TRAFFIC_SHIFTED',
          `Proxy cut over to 100% v1 in ${String(trafficCutoverMs)}ms`,
          {
            trafficCutoverMs,
            stableWeight: 100,
            canaryWeight: 0,
            proxySynced: true,
          },
        ),
      );
    } else {
      timeline.push(
        timelineEvent(
          'PROXY_SYNC_FAILED',
          `DB shifted to 100% v1, but proxy Redis sync failed after retry (${proxySyncError ?? 'unknown error'})`,
          {
            trafficCutoverMs,
            stableWeight: 100,
            canaryWeight: 0,
            proxySynced: false,
            error: proxySyncError ?? 'unknown error',
          },
        ),
      );
    }

    // STEP 2 (Best-effort bounded v2 log capture + container stop & quarantine)
    let v2LogExcerpt: string[] = [];
    let containerStopped = false;
    let quarantinedReleaseId: string | null = null;

    if (canaryRelease !== null) {
      quarantinedReleaseId = canaryRelease.id;

      if (lifecycleService !== undefined && canaryRelease.containerId !== null) {
        try {
          const logs = await withTimeout(
            lifecycleService.getContainerLogs(project.id, canaryRelease.id, DEFAULT_LOG_TAIL_LINES),
            logCaptureTimeoutMs,
            'capture v2 container logs',
          );
          v2LogExcerpt = logs.entries
            .slice(-DEFAULT_LOG_TAIL_LINES)
            .map((entry) => `[${entry.stream}] ${entry.message}`);
        } catch (error: unknown) {
          logger?.warn?.(
            {
              projectId: project.id,
              releaseId: canaryRelease.id,
              error: error instanceof Error ? error.message : 'Log capture error',
            },
            'Best-effort v2 log capture failed during rollback',
          );
        }

        try {
          await withTimeout(
            lifecycleService.stopReleaseContainer({
              projectId: project.id,
              releaseId: canaryRelease.id,
              ctx: {
                actor: {
                  id: actor?.id ?? canaryRelease.createdById,
                  email: actor?.email ?? 'system@canaryforge.local',
                  role: actor?.role ?? 'ADMIN',
                  jti: 'rollback-engine',
                },
                ipAddress: '127.0.0.1',
                requestId: `rollback-${project.slug}`,
              },
            }),
            quarantineTimeoutMs,
            'stop v2 container',
          );
          containerStopped = true;
        } catch (error: unknown) {
          logger?.warn?.(
            {
              projectId: project.id,
              releaseId: canaryRelease.id,
              error: error instanceof Error ? error.message : 'Container stop error',
            },
            'Best-effort v2 container stop failed during quarantine',
          );
        }
      }

      await prisma.release.update({
        where: { id: canaryRelease.id },
        data: {
          status: ReleaseStatus.QUARANTINED,
          containerId: null,
          hostPort: null,
          internalUrl: null,
          stoppedAt: new Date(),
        },
      });

      timeline.push(
        timelineEvent('CANARY_QUARANTINED', `Quarantined v2 release ${canaryRelease.version}`, {
          releaseId: canaryRelease.id,
          version: canaryRelease.version,
          containerStopped,
          capturedLogLines: v2LogExcerpt.length,
        }),
      );
    }

    // STEP 3 (Persist structured Incident post-mortem + AuditLog)
    let fallbackTelemetry: {
      v1: { error5xxRatePct: number; p95Ms: number; totalRequests: number };
      v2: {
        error5xxRatePct: number;
        p95Ms: number;
        totalRequests: number;
        cpuPct: number;
        memoryPct: number;
      } | null;
    } | null = null;
    if (input.breachResult === undefined && telemetryAggregator !== undefined) {
      try {
        fallbackTelemetry = await telemetryAggregator.getProjectTelemetry(project.slug);
      } catch {
        fallbackTelemetry = null;
      }
    }

    const v1Snap = input.breachResult?.snapshot.v1;
    const v2Snap = input.breachResult?.snapshot.v2;
    const baselineErrorRatePct =
      v1Snap?.error5xxRatePct ?? fallbackTelemetry?.v1.error5xxRatePct ?? 0;
    const canaryErrorRatePct =
      v2Snap?.error5xxRatePct ?? fallbackTelemetry?.v2?.error5xxRatePct ?? 0;
    const baselineP95Ms = v1Snap?.p95LatencyMs ?? fallbackTelemetry?.v1.p95Ms ?? 0;
    const canaryP95Ms = v2Snap?.p95LatencyMs ?? fallbackTelemetry?.v2?.p95Ms ?? 0;
    const canaryMemoryPct = v2Snap?.memoryPct ?? fallbackTelemetry?.v2?.memoryPct ?? 0;
    const canaryCpuPct = v2Snap?.cpuPct ?? fallbackTelemetry?.v2?.cpuPct ?? 0;
    const sampleCount = v2Snap?.totalRequests ?? fallbackTelemetry?.v2?.totalRequests ?? 0;
    const preWebhookDurationMs = round2(performance.now() - startedPerfMs);

    const baseMetricsSnapshot = {
      baselineErrorRatePct,
      canaryErrorRatePct,
      baselineP95Ms,
      canaryP95Ms,
      canaryMemoryPct,
      canaryCpuPct,
      sampleCount,
      trafficCutoverMs,
      rollbackDurationMs: preWebhookDurationMs,
      proxySynced,
      ...(proxySyncError !== undefined ? { proxySyncError } : {}),
      thresholds: input.breachResult?.snapshot.thresholds ?? null,
      v1: v1Snap ?? fallbackTelemetry?.v1 ?? null,
      v2: v2Snap ?? fallbackTelemetry?.v2 ?? null,
      v2LogExcerpt,
    };

    const incident = await prisma.$transaction(async (tx) => {
      const created = await tx.incident.create({
        data: {
          projectId: project.id,
          releaseId: quarantinedReleaseId,
          severity: IncidentSeverity.CRITICAL,
          status: IncidentStatus.OPEN,
          triggerReason,
          summary,
          rootCause:
            input.breachResult?.reasonCode ??
            (input.triggerType === 'MANUAL_EMERGENCY' ? 'Operator emergency rollback' : null),
          metricsSnapshot: baseMetricsSnapshot as unknown as Prisma.InputJsonValue,
          timeline: timeline as unknown as Prisma.InputJsonValue,
          webhookDelivered: false,
          webhookAttempts: 0,
          detectedAt,
          rolledBackAt,
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: actor?.id ?? null,
          actorEmail: actor?.email ?? null,
          actorRole: actor?.role ?? null,
          action: AuditAction.EMERGENCY_ROLLBACK,
          resourceType: 'Project',
          resourceId: project.id,
          metadata: {
            incidentId: created.id,
            triggerType: input.triggerType,
            triggerReason,
            reasonCode: input.breachResult?.reasonCode ?? null,
            trafficCutoverMs,
            previousStableWeight,
            previousCanaryWeight,
            quarantinedReleaseId,
          },
        },
      });

      return created;
    });

    // STEP 4 (Retry-safe HMAC-signed webhook dispatch; failure never reverts rollback)
    const targetWebhookUrl =
      input.webhookUrl ?? readConfiguredWebhookUrl(project.canaryConfigJson) ?? defaultWebhookUrl;
    let webhookDelivered = false;
    let webhookAttempts = 0;

    if (targetWebhookUrl !== undefined) {
      const payloadBody = JSON.stringify({
        event: 'canary.rollback',
        incidentId: incident.id,
        projectId: project.id,
        projectSlug: project.slug,
        triggerType: input.triggerType,
        triggerReason,
        summary,
        quarantinedReleaseId,
        trafficCutoverMs,
        rollbackDurationMs: preWebhookDurationMs,
        timestamp: new Date().toISOString(),
      });
      const signature = computeWebhookSignature(webhookSigningSecret, payloadBody);
      let lastError = '';

      for (let attempt = 1; attempt <= webhookMaxAttempts; attempt += 1) {
        webhookAttempts = attempt;
        try {
          // Defense-in-depth SSRF check right before outbound dispatch.
          await assertSafeEgressUrl(targetWebhookUrl, { allowLoopback: allowLoopbackWebhook });
          const response = await fetchImpl(targetWebhookUrl, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-canaryforge-event': 'canary.rollback',
              'x-canaryforge-signature': signature,
              'x-canaryforge-attempt': String(attempt),
            },
            body: payloadBody,
            signal: AbortSignal.timeout(webhookTimeoutMs),
          });
          if (response.ok) {
            webhookDelivered = true;
            timeline.push(
              timelineEvent(
                'WEBHOOK_DISPATCHED',
                `Alert webhook delivered on attempt ${String(attempt)}`,
                {
                  webhookUrl: targetWebhookUrl,
                  attempt,
                  statusCode: response.status,
                },
              ),
            );
            break;
          }
          lastError = `HTTP ${String(response.status)}`;
        } catch (error: unknown) {
          lastError = error instanceof Error ? error.message : 'Webhook request failed';
        }

        if (attempt < webhookMaxAttempts) {
          await sleep(webhookBaseBackoffMs * 2 ** (attempt - 1));
        }
      }

      if (!webhookDelivered) {
        timeline.push(
          timelineEvent(
            'WEBHOOK_FAILED',
            `Alert webhook failed after ${String(webhookAttempts)} attempts (${lastError})`,
            {
              webhookUrl: targetWebhookUrl,
              attempts: webhookAttempts,
              lastError,
            },
          ),
        );
      }
    }

    const totalRollbackDurationMs = round2(performance.now() - startedPerfMs);
    const updatedIncident = await prisma.incident.update({
      where: { id: incident.id },
      data: {
        webhookDelivered,
        webhookAttempts,
        timeline: timeline as unknown as Prisma.InputJsonValue,
        metricsSnapshot: {
          ...baseMetricsSnapshot,
          rollbackDurationMs: totalRollbackDurationMs,
        } as unknown as Prisma.InputJsonValue,
      },
    });

    return {
      incident: updatedIncident,
      trafficCutoverMs,
      rollbackDurationMs: totalRollbackDurationMs,
      quarantinedReleaseId,
      webhookDelivered,
      webhookAttempts,
      proxySynced,
      ...(proxySyncError !== undefined ? { proxySyncError } : {}),
    };
  };

  const executeRollback = (input: ExecuteRollbackInput): Promise<RollbackExecutionResult> => {
    const existing = inFlightRollbacks.get(input.projectId);
    if (existing !== undefined) {
      if (input.triggerType === 'MANUAL_EMERGENCY') {
        return Promise.reject(AppError.conflict('Rollback already in progress for this project'));
      }
      return existing;
    }

    const work = (async (): Promise<RollbackExecutionResult> => {
      const lock = await acquireRedisLock(
        redis,
        `${PROJECT_TRANSITION_LOCK_PREFIX}${input.projectId}`,
        lockTtlMs,
      );
      if (!lock.acquired) {
        throw AppError.conflict('Rollback already in progress for this project');
      }

      const renewIntervalMs = Math.max(1_000, Math.floor(lockTtlMs / 3));
      const renewTimer = setInterval(() => {
        void lock.extend(lockTtlMs);
      }, renewIntervalMs);
      renewTimer.unref();

      try {
        return await executeRollbackUnlocked(input);
      } finally {
        clearInterval(renewTimer);
        await lock.release();
      }
    })();

    inFlightRollbacks.set(input.projectId, work);
    void work.finally(() => {
      if (inFlightRollbacks.get(input.projectId) === work) {
        inFlightRollbacks.delete(input.projectId);
      }
    });
    return work;
  };

  const handleSloBreach = async (context: SloBreachContext): Promise<void> => {
    try {
      await executeRollback({
        projectId: context.projectId,
        triggerType: 'AUTO_SLO_BREACH',
        breachResult: context.evaluation,
        ...(context.actorUserId !== null ? { actorUserId: context.actorUserId } : {}),
      });
    } catch (error: unknown) {
      if (error instanceof AppError && error.statusCode === 409) {
        logger?.warn?.(
          { projectId: context.projectId },
          'Skipping duplicate SLO breach rollback while another rollback holds the lock',
        );
        return;
      }
      throw error;
    }
  };

  return {
    executeRollback,
    handleSloBreach,
  };
}
