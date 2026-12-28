import type { Redis } from 'ioredis';
import {
  AuditAction,
  CanaryState,
  ProjectStatus,
  ReleaseStatus,
  ReleaseTrack,
  TrafficRuleMode,
  type PrismaClient,
  type UserRole,
} from '../db/prisma.js';
import { AppError } from '../errors/app-error.js';
import { syncProjectRouteToProxy, type ProxySyncLogger } from '../proxy-sync/publisher.js';
import type { TelemetryAggregatorInstance } from '../telemetry/aggregator.js';
import {
  evaluateCanarySlo,
  extractRolloutPolicyFromProject,
  extractSloPolicyFromProject,
  toSloTrackSnapshot,
  type RolloutStepSpec,
  type SloEvaluationResult,
} from './slo-evaluator.js';

const RUNNABLE_RELEASE_STATUSES: readonly ReleaseStatus[] = [
  ReleaseStatus.HEALTHY,
  ReleaseStatus.CANARY,
  ReleaseStatus.PROMOTED,
];

export type CanaryRolloutState = 'IDLE' | 'CANARY_ACTIVE' | 'PAUSED' | 'PROMOTED' | 'ROLLED_BACK';

export interface SloBreachContext {
  readonly projectId: string;
  readonly projectSlug: string;
  readonly evaluation: SloEvaluationResult;
  readonly previousStableWeight: number;
  readonly previousCanaryWeight: number;
  readonly canaryReleaseId: string | null;
  readonly actorUserId: string | null;
}

export type OnSloBreachHandler = (context: SloBreachContext) => Promise<void>;

export interface CanaryRolloutStatusDto {
  readonly projectId: string;
  readonly projectSlug: string;
  readonly state: CanaryRolloutState;
  readonly dbState: CanaryState;
  readonly mode: TrafficRuleMode;
  readonly stableWeight: number;
  readonly canaryWeight: number;
  readonly currentStepIndex: number;
  readonly totalSteps: number;
  readonly steps: readonly RolloutStepSpec[];
  readonly stepDurationSeconds: number;
  readonly configVersion: number;
  readonly stepStartedAt: string;
  readonly latestSlo: SloEvaluationResult | null;
  readonly updatedAt: string;
}

export interface EvaluateProgressionResult {
  readonly action: 'NOOP' | 'HOLDING' | 'ADVANCED' | 'PROMOTED' | 'ROLLED_BACK';
  readonly projectId: string;
  readonly state: CanaryRolloutState;
  readonly stableWeight: number;
  readonly canaryWeight: number;
  readonly currentStepIndex: number;
  readonly evaluation?: SloEvaluationResult;
  readonly remainingMs?: number;
  readonly reason?: string;
}

export interface CanaryStateMachineOptions {
  readonly prisma: PrismaClient;
  readonly redis: Redis;
  readonly telemetryAggregator: TelemetryAggregatorInstance;
  readonly onSloBreach?: OnSloBreachHandler;
  readonly logger?: ProxySyncLogger;
  readonly upstreamHost?: string;
}

export interface CanaryStateMachineInstance {
  readonly getRolloutStatus: (projectId: string) => Promise<CanaryRolloutStatusDto>;
  readonly startCanaryRollout: (
    projectId: string,
    actorUserId?: string,
  ) => Promise<CanaryRolloutStatusDto>;
  readonly evaluateAndProgressRollout: (
    projectId: string,
    nowMs?: number,
  ) => Promise<EvaluateProgressionResult>;
  readonly promoteCanary: (
    projectId: string,
    actorUserId?: string,
  ) => Promise<CanaryRolloutStatusDto>;
  readonly pauseCanary: (
    projectId: string,
    actorUserId?: string,
  ) => Promise<CanaryRolloutStatusDto>;
  readonly resumeCanary: (
    projectId: string,
    actorUserId?: string,
  ) => Promise<CanaryRolloutStatusDto>;
  readonly updateTrafficWeights: (
    projectId: string,
    v1Weight: number,
    v2Weight: number,
    actorUserId?: string,
  ) => Promise<CanaryRolloutStatusDto>;
}

export function toRolloutState(dbState: CanaryState): CanaryRolloutState {
  switch (dbState) {
    case CanaryState.RAMPING:
    case CanaryState.PROMOTING:
      return 'CANARY_ACTIVE';
    case CanaryState.PAUSED:
      return 'PAUSED';
    case CanaryState.PROMOTED:
      return 'PROMOTED';
    case CanaryState.ROLLING_BACK:
    case CanaryState.ROLLED_BACK:
      return 'ROLLED_BACK';
    case CanaryState.IDLE:
      return 'IDLE';
  }
}

interface ActorIdentity {
  readonly actorId: string | null;
  readonly actorEmail: string | null;
  readonly actorRole: UserRole | null;
}

interface RunnableReleaseRow {
  readonly id: string;
  readonly track: ReleaseTrack;
  readonly status: ReleaseStatus;
  readonly hostPort: number | null;
  readonly internalUrl: string | null;
}

function isRunnableRelease(release: RunnableReleaseRow | null): release is RunnableReleaseRow {
  if (release === null) {
    return false;
  }
  return (
    RUNNABLE_RELEASE_STATUSES.includes(release.status) &&
    (release.hostPort !== null || release.internalUrl !== null)
  );
}

async function resolveActor(
  prisma: PrismaClient,
  actorUserId: string | undefined,
): Promise<ActorIdentity> {
  if (actorUserId === undefined) {
    return { actorId: null, actorEmail: null, actorRole: null };
  }
  const user = await prisma.user.findUnique({
    where: { id: actorUserId },
    select: { id: true, email: true, role: true },
  });
  if (user === null) {
    return { actorId: actorUserId, actorEmail: null, actorRole: null };
  }
  return { actorId: user.id, actorEmail: user.email, actorRole: user.role };
}

async function loadProjectWithReleases(prisma: PrismaClient, projectId: string) {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      id: true,
      slug: true,
      status: true,
      canaryConfigJson: true,
      activeStableRelease: {
        select: {
          id: true,
          track: true,
          status: true,
          hostPort: true,
          internalUrl: true,
        },
      },
      activeCanaryRelease: {
        select: {
          id: true,
          track: true,
          status: true,
          hostPort: true,
          internalUrl: true,
        },
      },
      releases: {
        where: {
          status: { in: [...RUNNABLE_RELEASE_STATUSES] },
          OR: [{ hostPort: { not: null } }, { internalUrl: { not: null } }],
        },
        orderBy: [{ startedAt: 'desc' }, { updatedAt: 'desc' }],
        select: {
          id: true,
          track: true,
          status: true,
          hostPort: true,
          internalUrl: true,
        },
      },
      trafficRule: true,
    },
  });

  if (project === null) {
    throw AppError.notFound(`Project "${projectId}" not found`);
  }

  const v1Release =
    (isRunnableRelease(project.activeStableRelease) ? project.activeStableRelease : null) ??
    project.releases.find((r) => r.track === ReleaseTrack.V1) ??
    null;

  const v2Release =
    (isRunnableRelease(project.activeCanaryRelease) ? project.activeCanaryRelease : null) ??
    project.releases.find((r) => r.track === ReleaseTrack.V2 && r.id !== v1Release?.id) ??
    null;

  return { project, v1Release, v2Release };
}

export function createCanaryStateMachine(
  options: CanaryStateMachineOptions,
): CanaryStateMachineInstance {
  const { prisma, redis, telemetryAggregator, logger, upstreamHost } = options;
  const syncDeps = {
    prisma,
    redis,
    ...(logger !== undefined ? { logger } : {}),
    ...(upstreamHost !== undefined ? { upstreamHost } : {}),
  };

  const stepStartedAtMs = new Map<string, number>();
  const latestEvaluations = new Map<string, SloEvaluationResult>();

  const defaultRollbackHandler: OnSloBreachHandler = async (context) => {
    await prisma.$transaction(async (tx) => {
      await tx.trafficRule.updateMany({
        where: { projectId: context.projectId },
        data: {
          stableWeight: 100,
          canaryWeight: 0,
          mode: TrafficRuleMode.ROLLBACK_LOCKED,
          canaryState: CanaryState.ROLLED_BACK,
          currentStepIndex: 0,
          configVersion: { increment: 1 },
        },
      });
      await tx.project.update({
        where: { id: context.projectId },
        data: { status: ProjectStatus.ROLLED_BACK },
      });
      await tx.auditLog.create({
        data: {
          actorId: context.actorUserId,
          actorEmail: null,
          actorRole: null,
          action: AuditAction.EMERGENCY_ROLLBACK,
          resourceType: 'Project',
          resourceId: context.projectId,
          metadata: {
            source: 'slo_watchdog',
            reasonCode: context.evaluation.reasonCode ?? null,
            summary: context.evaluation.summary,
            previousStableWeight: context.previousStableWeight,
            previousCanaryWeight: context.previousCanaryWeight,
            newStableWeight: 100,
            newCanaryWeight: 0,
          },
        },
      });
    });

    await syncProjectRouteToProxy(context.projectId, syncDeps);
  };

  const onSloBreach = options.onSloBreach ?? defaultRollbackHandler;

  const toStatusDto = (
    projectId: string,
    projectSlug: string,
    canaryConfigJson: unknown,
    rule: {
      readonly stableWeight: number;
      readonly canaryWeight: number;
      readonly mode: TrafficRuleMode;
      readonly canaryState: CanaryState;
      readonly currentStepIndex: number;
      readonly configVersion: number;
      readonly updatedAt: Date;
    },
  ): CanaryRolloutStatusDto => {
    const rolloutPolicy = extractRolloutPolicyFromProject(canaryConfigJson);
    const currentStep =
      rolloutPolicy.steps[rule.currentStepIndex] ??
      rolloutPolicy.steps[rolloutPolicy.steps.length - 1];
    const startedMs = stepStartedAtMs.get(projectId) ?? rule.updatedAt.getTime();
    return {
      projectId,
      projectSlug,
      state: toRolloutState(rule.canaryState),
      dbState: rule.canaryState,
      mode: rule.mode,
      stableWeight: rule.stableWeight,
      canaryWeight: rule.canaryWeight,
      currentStepIndex: rule.currentStepIndex,
      totalSteps: rolloutPolicy.steps.length,
      steps: rolloutPolicy.steps,
      stepDurationSeconds: currentStep?.holdSeconds ?? 30,
      configVersion: rule.configVersion,
      stepStartedAt: new Date(startedMs).toISOString(),
      latestSlo: latestEvaluations.get(projectId) ?? null,
      updatedAt: rule.updatedAt.toISOString(),
    };
  };

  const getRolloutStatus = async (projectId: string): Promise<CanaryRolloutStatusDto> => {
    const { project } = await loadProjectWithReleases(prisma, projectId);
    const rule =
      project.trafficRule ??
      (await prisma.trafficRule.create({
        data: {
          projectId: project.id,
          stableWeight: 100,
          canaryWeight: 0,
          mode: TrafficRuleMode.MANUAL,
          canaryState: CanaryState.IDLE,
        },
      }));
    return toStatusDto(project.id, project.slug, project.canaryConfigJson, rule);
  };

  const startCanaryRollout = async (
    projectId: string,
    actorUserId?: string,
  ): Promise<CanaryRolloutStatusDto> => {
    const { project, v1Release, v2Release } = await loadProjectWithReleases(prisma, projectId);
    if (v1Release === null) {
      throw AppError.conflict('Cannot start canary rollout without an active running v1 release');
    }
    if (v2Release === null) {
      throw AppError.conflict('Cannot start canary rollout without an active running v2 release');
    }

    const rolloutPolicy = extractRolloutPolicyFromProject(project.canaryConfigJson);
    const firstStep = rolloutPolicy.steps[0];
    if (firstStep === undefined) {
      throw AppError.badRequest('Rollout steps configuration must contain at least one step');
    }

    const initialCanaryWeight = firstStep.weight;
    const initialStableWeight = 100 - initialCanaryWeight;
    const initialDbState = initialCanaryWeight >= 100 ? CanaryState.PROMOTED : CanaryState.RAMPING;
    const initialMode =
      initialCanaryWeight >= 100 ? TrafficRuleMode.MANUAL : TrafficRuleMode.AUTO_CANARY;
    const actor = await resolveActor(prisma, actorUserId);

    const updatedRule = await prisma.$transaction(async (tx) => {
      const rule = await tx.trafficRule.upsert({
        where: { projectId: project.id },
        create: {
          projectId: project.id,
          stableWeight: initialStableWeight,
          canaryWeight: initialCanaryWeight,
          mode: initialMode,
          canaryState: initialDbState,
          currentStepIndex: 0,
          configVersion: 1,
        },
        update: {
          stableWeight: initialStableWeight,
          canaryWeight: initialCanaryWeight,
          mode: initialMode,
          canaryState: initialDbState,
          currentStepIndex: 0,
          configVersion: { increment: 1 },
        },
      });

      await tx.project.update({
        where: { id: project.id },
        data: {
          activeStableReleaseId: v1Release.id,
          activeCanaryReleaseId: v2Release.id,
          status:
            initialDbState === CanaryState.PROMOTED
              ? ProjectStatus.IDLE
              : ProjectStatus.CANARY_ACTIVE,
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: actor.actorId,
          actorEmail: actor.actorEmail,
          actorRole: actor.actorRole,
          action: AuditAction.TRAFFIC_RULE_UPDATED,
          resourceType: 'Project',
          resourceId: project.id,
          metadata: {
            event: 'CANARY_ROLLOUT_STARTED',
            stableWeight: initialStableWeight,
            canaryWeight: initialCanaryWeight,
            stepIndex: 0,
            holdSeconds: firstStep.holdSeconds,
          },
        },
      });

      return rule;
    });

    stepStartedAtMs.set(project.id, updatedRule.updatedAt.getTime());
    await syncProjectRouteToProxy(project.id, syncDeps);
    return toStatusDto(project.id, project.slug, project.canaryConfigJson, updatedRule);
  };

  const evaluateAndProgressRollout = async (
    projectId: string,
    nowMs: number = Date.now(),
  ): Promise<EvaluateProgressionResult> => {
    const { project, v2Release } = await loadProjectWithReleases(prisma, projectId);
    const rule = project.trafficRule;
    if (rule?.canaryState !== CanaryState.RAMPING || rule.mode !== TrafficRuleMode.AUTO_CANARY) {
      const currentState = rule !== null ? toRolloutState(rule.canaryState) : 'IDLE';
      return {
        action: 'NOOP',
        projectId: project.id,
        state: currentState,
        stableWeight: rule?.stableWeight ?? 100,
        canaryWeight: rule?.canaryWeight ?? 0,
        currentStepIndex: rule?.currentStepIndex ?? 0,
        reason: 'Project is not actively auto-ramping',
      };
    }

    const telemetry = await telemetryAggregator.getProjectTelemetry(project.slug);
    const sloPolicy = extractSloPolicyFromProject(project.canaryConfigJson);
    const rolloutPolicy = extractRolloutPolicyFromProject(project.canaryConfigJson);
    const evaluation = evaluateCanarySlo({
      v1: toSloTrackSnapshot(telemetry.v1),
      v2: telemetry.v2 !== null ? toSloTrackSnapshot(telemetry.v2) : null,
      thresholds: sloPolicy,
      evaluatedAt: new Date(nowMs).toISOString(),
    });
    latestEvaluations.set(project.id, evaluation);

    if (evaluation.breached) {
      stepStartedAtMs.delete(project.id);
      await onSloBreach({
        projectId: project.id,
        projectSlug: project.slug,
        evaluation,
        previousStableWeight: rule.stableWeight,
        previousCanaryWeight: rule.canaryWeight,
        canaryReleaseId: v2Release?.id ?? null,
        actorUserId: null,
      });

      return {
        action: 'ROLLED_BACK',
        projectId: project.id,
        state: 'ROLLED_BACK',
        stableWeight: 100,
        canaryWeight: 0,
        currentStepIndex: 0,
        evaluation,
      };
    }

    const stepStartMs = stepStartedAtMs.get(project.id) ?? rule.updatedAt.getTime();
    const currentStep =
      rolloutPolicy.steps[rule.currentStepIndex] ??
      rolloutPolicy.steps[rolloutPolicy.steps.length - 1];
    const holdDurationMs = (currentStep?.holdSeconds ?? 30) * 1000;
    const elapsedMs = nowMs - stepStartMs;

    if (elapsedMs < holdDurationMs) {
      return {
        action: 'HOLDING',
        projectId: project.id,
        state: 'CANARY_ACTIVE',
        stableWeight: rule.stableWeight,
        canaryWeight: rule.canaryWeight,
        currentStepIndex: rule.currentStepIndex,
        evaluation,
        remainingMs: Math.max(0, holdDurationMs - elapsedMs),
      };
    }

    const nextIndex = rule.currentStepIndex + 1;
    const nextStep = rolloutPolicy.steps[nextIndex];
    const shouldPromote =
      nextStep === undefined || nextStep.weight >= 100 || (currentStep?.weight ?? 0) >= 100;

    if (shouldPromote) {
      if (!rolloutPolicy.autoPromote && nextStep === undefined) {
        return {
          action: 'HOLDING',
          projectId: project.id,
          state: 'CANARY_ACTIVE',
          stableWeight: rule.stableWeight,
          canaryWeight: rule.canaryWeight,
          currentStepIndex: rule.currentStepIndex,
          evaluation,
          remainingMs: 0,
          reason: 'Awaiting manual promotion (autoPromote is disabled)',
        };
      }

      const finalIndex = Math.min(nextIndex, rolloutPolicy.steps.length - 1);
      await prisma.$transaction(async (tx) => {
        const updateRes = await tx.trafficRule.updateMany({
          where: { projectId: project.id, canaryState: CanaryState.RAMPING },
          data: {
            stableWeight: 0,
            canaryWeight: 100,
            mode: TrafficRuleMode.MANUAL,
            canaryState: CanaryState.PROMOTED,
            currentStepIndex: finalIndex,
            configVersion: { increment: 1 },
          },
        });
        if (updateRes.count === 0) {
          return;
        }
        await tx.project.update({
          where: { id: project.id },
          data: { status: ProjectStatus.IDLE },
        });
        await tx.auditLog.create({
          data: {
            actorId: null,
            actorEmail: null,
            actorRole: null,
            action: AuditAction.RELEASE_PROMOTED,
            resourceType: 'Project',
            resourceId: project.id,
            metadata: {
              source: 'slo_watchdog',
              previousStableWeight: rule.stableWeight,
              previousCanaryWeight: rule.canaryWeight,
              stableWeight: 0,
              canaryWeight: 100,
            },
          },
        });
      });

      stepStartedAtMs.delete(project.id);
      await syncProjectRouteToProxy(project.id, syncDeps);
      return {
        action: 'PROMOTED',
        projectId: project.id,
        state: 'PROMOTED',
        stableWeight: 0,
        canaryWeight: 100,
        currentStepIndex: finalIndex,
        evaluation,
      };
    }

    const nextCanaryWeight = nextStep.weight;
    const nextStableWeight = 100 - nextCanaryWeight;
    await prisma.$transaction(async (tx) => {
      const updateRes = await tx.trafficRule.updateMany({
        where: { projectId: project.id, canaryState: CanaryState.RAMPING },
        data: {
          stableWeight: nextStableWeight,
          canaryWeight: nextCanaryWeight,
          currentStepIndex: nextIndex,
          configVersion: { increment: 1 },
        },
      });
      if (updateRes.count === 0) {
        return;
      }
      await tx.auditLog.create({
        data: {
          actorId: null,
          actorEmail: null,
          actorRole: null,
          action: AuditAction.TRAFFIC_RULE_UPDATED,
          resourceType: 'Project',
          resourceId: project.id,
          metadata: {
            source: 'slo_watchdog',
            event: 'CANARY_STEP_ADVANCED',
            previousStepIndex: rule.currentStepIndex,
            newStepIndex: nextIndex,
            stableWeight: nextStableWeight,
            canaryWeight: nextCanaryWeight,
          },
        },
      });
    });

    stepStartedAtMs.set(project.id, nowMs);
    await syncProjectRouteToProxy(project.id, syncDeps);
    return {
      action: 'ADVANCED',
      projectId: project.id,
      state: 'CANARY_ACTIVE',
      stableWeight: nextStableWeight,
      canaryWeight: nextCanaryWeight,
      currentStepIndex: nextIndex,
      evaluation,
    };
  };

  const promoteCanary = async (
    projectId: string,
    actorUserId?: string,
  ): Promise<CanaryRolloutStatusDto> => {
    const { project, v2Release } = await loadProjectWithReleases(prisma, projectId);
    if (v2Release === null) {
      throw AppError.conflict('Cannot promote canary without an active running v2 release');
    }

    const rolloutPolicy = extractRolloutPolicyFromProject(project.canaryConfigJson);
    const finalIndex = Math.max(0, rolloutPolicy.steps.length - 1);
    const actor = await resolveActor(prisma, actorUserId);

    const updatedRule = await prisma.$transaction(async (tx) => {
      const rule = await tx.trafficRule.upsert({
        where: { projectId: project.id },
        create: {
          projectId: project.id,
          stableWeight: 0,
          canaryWeight: 100,
          mode: TrafficRuleMode.MANUAL,
          canaryState: CanaryState.PROMOTED,
          currentStepIndex: finalIndex,
          configVersion: 1,
        },
        update: {
          stableWeight: 0,
          canaryWeight: 100,
          mode: TrafficRuleMode.MANUAL,
          canaryState: CanaryState.PROMOTED,
          currentStepIndex: finalIndex,
          configVersion: { increment: 1 },
        },
      });
      await tx.project.update({
        where: { id: project.id },
        data: { status: ProjectStatus.IDLE },
      });
      await tx.auditLog.create({
        data: {
          actorId: actor.actorId,
          actorEmail: actor.actorEmail,
          actorRole: actor.actorRole,
          action: AuditAction.RELEASE_PROMOTED,
          resourceType: 'Project',
          resourceId: project.id,
          metadata: {
            source: 'manual',
            stableWeight: 0,
            canaryWeight: 100,
          },
        },
      });
      return rule;
    });

    stepStartedAtMs.delete(project.id);
    await syncProjectRouteToProxy(project.id, syncDeps);
    return toStatusDto(project.id, project.slug, project.canaryConfigJson, updatedRule);
  };

  const pauseCanary = async (
    projectId: string,
    actorUserId?: string,
  ): Promise<CanaryRolloutStatusDto> => {
    const { project } = await loadProjectWithReleases(prisma, projectId);
    if (project.trafficRule?.canaryState !== CanaryState.RAMPING) {
      throw AppError.conflict('Canary rollout can only be paused while active');
    }

    const actor = await resolveActor(prisma, actorUserId);
    const updatedRule = await prisma.$transaction(async (tx) => {
      const rule = await tx.trafficRule.update({
        where: { projectId: project.id },
        data: {
          canaryState: CanaryState.PAUSED,
          mode: TrafficRuleMode.FROZEN,
          configVersion: { increment: 1 },
        },
      });
      await tx.auditLog.create({
        data: {
          actorId: actor.actorId,
          actorEmail: actor.actorEmail,
          actorRole: actor.actorRole,
          action: AuditAction.TRAFFIC_RULE_UPDATED,
          resourceType: 'Project',
          resourceId: project.id,
          metadata: {
            event: 'CANARY_ROLLOUT_PAUSED',
            stableWeight: rule.stableWeight,
            canaryWeight: rule.canaryWeight,
          },
        },
      });
      return rule;
    });

    await syncProjectRouteToProxy(project.id, syncDeps);
    return toStatusDto(project.id, project.slug, project.canaryConfigJson, updatedRule);
  };

  const resumeCanary = async (
    projectId: string,
    actorUserId?: string,
  ): Promise<CanaryRolloutStatusDto> => {
    const { project } = await loadProjectWithReleases(prisma, projectId);
    if (project.trafficRule?.canaryState !== CanaryState.PAUSED) {
      throw AppError.conflict('Canary rollout can only be resumed while paused');
    }

    const actor = await resolveActor(prisma, actorUserId);
    const updatedRule = await prisma.$transaction(async (tx) => {
      const rule = await tx.trafficRule.update({
        where: { projectId: project.id },
        data: {
          canaryState: CanaryState.RAMPING,
          mode: TrafficRuleMode.AUTO_CANARY,
          configVersion: { increment: 1 },
        },
      });
      await tx.auditLog.create({
        data: {
          actorId: actor.actorId,
          actorEmail: actor.actorEmail,
          actorRole: actor.actorRole,
          action: AuditAction.TRAFFIC_RULE_UPDATED,
          resourceType: 'Project',
          resourceId: project.id,
          metadata: {
            event: 'CANARY_ROLLOUT_RESUMED',
            stableWeight: rule.stableWeight,
            canaryWeight: rule.canaryWeight,
          },
        },
      });
      return rule;
    });

    stepStartedAtMs.set(project.id, updatedRule.updatedAt.getTime());
    await syncProjectRouteToProxy(project.id, syncDeps);
    return toStatusDto(project.id, project.slug, project.canaryConfigJson, updatedRule);
  };

  const updateTrafficWeights = async (
    projectId: string,
    v1Weight: number,
    v2Weight: number,
    actorUserId?: string,
  ): Promise<CanaryRolloutStatusDto> => {
    if (
      !Number.isInteger(v1Weight) ||
      !Number.isInteger(v2Weight) ||
      v1Weight < 0 ||
      v2Weight < 0 ||
      v1Weight + v2Weight !== 100
    ) {
      throw AppError.badRequest(
        'v1Weight and v2Weight must be non-negative integers summing to 100',
      );
    }

    const { project, v1Release, v2Release } = await loadProjectWithReleases(prisma, projectId);
    if (v1Weight > 0 && v1Release === null) {
      throw AppError.conflict('Cannot assign weight to v1 without an active running v1 release');
    }
    if (v2Weight > 0 && v2Release === null) {
      throw AppError.conflict('Cannot assign weight to v2 without an active running v2 release');
    }

    const nextState =
      v2Weight === 100
        ? CanaryState.PROMOTED
        : v2Weight === 0
          ? CanaryState.IDLE
          : CanaryState.RAMPING;
    const actor = await resolveActor(prisma, actorUserId);

    const updatedRule = await prisma.$transaction(async (tx) => {
      const rule = await tx.trafficRule.upsert({
        where: { projectId: project.id },
        create: {
          projectId: project.id,
          stableWeight: v1Weight,
          canaryWeight: v2Weight,
          mode: TrafficRuleMode.MANUAL,
          canaryState: nextState,
          currentStepIndex: 0,
          configVersion: 1,
        },
        update: {
          stableWeight: v1Weight,
          canaryWeight: v2Weight,
          mode: TrafficRuleMode.MANUAL,
          canaryState: nextState,
          configVersion: { increment: 1 },
        },
      });
      await tx.project.update({
        where: { id: project.id },
        data: {
          status: v2Weight > 0 && v2Weight < 100 ? ProjectStatus.CANARY_ACTIVE : ProjectStatus.IDLE,
        },
      });
      await tx.auditLog.create({
        data: {
          actorId: actor.actorId,
          actorEmail: actor.actorEmail,
          actorRole: actor.actorRole,
          action: AuditAction.TRAFFIC_RULE_UPDATED,
          resourceType: 'Project',
          resourceId: project.id,
          metadata: {
            event: 'MANUAL_TRAFFIC_SPLIT',
            stableWeight: v1Weight,
            canaryWeight: v2Weight,
          },
        },
      });
      return rule;
    });

    stepStartedAtMs.set(project.id, updatedRule.updatedAt.getTime());
    await syncProjectRouteToProxy(project.id, syncDeps);
    return toStatusDto(project.id, project.slug, project.canaryConfigJson, updatedRule);
  };

  return {
    getRolloutStatus,
    startCanaryRollout,
    evaluateAndProgressRollout,
    promoteCanary,
    pauseCanary,
    resumeCanary,
    updateTrafficWeights,
  };
}
