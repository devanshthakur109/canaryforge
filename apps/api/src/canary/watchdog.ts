import type { Redis } from 'ioredis';
import { CanaryState, TrafficRuleMode, type PrismaClient } from '../db/prisma.js';
import { acquireRedisLock } from '../db/redis-lock.js';
import type { CanaryStateMachineInstance } from './state-machine.js';

export const DEFAULT_WATCHDOG_INTERVAL_MS = 2_000;
export const DEFAULT_WATCHDOG_LOCK_TTL_MS = 10_000;
export const WATCHDOG_LOCK_KEY_PREFIX = 'canaryforge:lock:watchdog:';

export interface CanaryWatchdogLogger {
  readonly warn?: (obj: Record<string, unknown>, msg: string) => void;
  readonly error?: (obj: Record<string, unknown>, msg: string) => void;
}

export interface CanaryWatchdogOptions {
  readonly prisma: PrismaClient;
  readonly stateMachine: CanaryStateMachineInstance;
  readonly redis?: Redis;
  readonly intervalMs?: number;
  readonly lockTtlMs?: number;
  readonly logger?: CanaryWatchdogLogger;
}

export interface CanaryWatchdogInstance {
  readonly start: () => void;
  readonly tick: (nowMs?: number) => Promise<void>;
  readonly stop: () => Promise<void>;
  readonly isTickRunning: () => boolean;
}

export function createCanaryWatchdog(options: CanaryWatchdogOptions): CanaryWatchdogInstance {
  const { prisma, stateMachine, redis, logger } = options;
  const intervalMs = options.intervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
  const lockTtlMs = options.lockTtlMs ?? DEFAULT_WATCHDOG_LOCK_TTL_MS;

  const inFlightProjects = new Set<string>();
  let isTickRunning = false;
  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  let activeTickPromise: Promise<void> | null = null;

  const tick = async (nowMs?: number): Promise<void> => {
    if (stopping || isTickRunning) {
      return;
    }

    isTickRunning = true;
    const work = (async (): Promise<void> => {
      try {
        const activeRules = await prisma.trafficRule.findMany({
          where: {
            canaryState: CanaryState.RAMPING,
            mode: TrafficRuleMode.AUTO_CANARY,
          },
          select: { projectId: true },
        });

        await Promise.all(
          activeRules.map(async ({ projectId }) => {
            if (inFlightProjects.has(projectId)) {
              return;
            }
            inFlightProjects.add(projectId);
            let releaseLock: (() => Promise<void>) | undefined;
            try {
              if (redis !== undefined) {
                const lock = await acquireRedisLock(
                  redis,
                  `${WATCHDOG_LOCK_KEY_PREFIX}${projectId}`,
                  lockTtlMs,
                );
                if (!lock.acquired) {
                  return;
                }
                releaseLock = lock.release;
              }
              await stateMachine.evaluateAndProgressRollout(projectId, nowMs);
            } catch (error: unknown) {
              logger?.error?.(
                {
                  projectId,
                  error: error instanceof Error ? error.message : 'Unknown watchdog error',
                },
                'SLO watchdog evaluation failed for project',
              );
            } finally {
              if (releaseLock !== undefined) {
                await releaseLock();
              }
              inFlightProjects.delete(projectId);
            }
          }),
        );
      } catch (error: unknown) {
        logger?.warn?.(
          { error: error instanceof Error ? error.message : 'Unknown watchdog query error' },
          'SLO watchdog failed to query active canary rules',
        );
      } finally {
        isTickRunning = false;
      }
    })();

    activeTickPromise = work;
    try {
      await work;
    } finally {
      if (activeTickPromise === work) {
        activeTickPromise = null;
      }
    }
  };

  const start = (): void => {
    if (stopping || timer !== undefined) {
      return;
    }
    timer = setInterval(() => {
      void tick();
    }, intervalMs);
    timer.unref();
  };

  const stop = async (): Promise<void> => {
    stopping = true;
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    if (activeTickPromise !== null) {
      await activeTickPromise.catch(() => undefined);
    }
  };

  return {
    start,
    tick,
    stop,
    isTickRunning: () => isTickRunning,
  };
}
