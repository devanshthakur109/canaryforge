import { buildLogEventSchema, type BuildLogEvent, type BuildLogLevel } from '@canaryforge/shared';
import type { Redis } from 'ioredis';

export const MAX_BUFFERED_LOG_EVENTS = 1_000;
export const LOG_BUFFER_TTL_SECONDS = 3_600;

export function getBuildLogChannel(releaseId: string): string {
  return `canaryforge:build:${releaseId}`;
}

export function getBuildLogHistoryKey(releaseId: string): string {
  return `canaryforge:build:history:${releaseId}`;
}

export function getBuildLogSequenceKey(releaseId: string): string {
  return `canaryforge:build:seq:${releaseId}`;
}

export interface PublishBuildLogInput {
  readonly streamId: string;
  readonly projectId: string;
  readonly releaseId: string;
  readonly level: BuildLogLevel;
  readonly line: string;
  readonly done?: boolean;
  readonly status?: 'SUCCEEDED' | 'FAILED';
}

export interface BuildLogBus {
  resetStream(releaseId: string): Promise<void>;
  publish(input: PublishBuildLogInput): Promise<BuildLogEvent>;
  getBufferedEvents(releaseId: string): Promise<BuildLogEvent[]>;
  subscribe(options: SubscribeBuildLogsOptions): Promise<BuildLogSubscription>;
}

export interface SubscribeBuildLogsOptions {
  readonly releaseId: string;
  readonly onEvent: (event: BuildLogEvent) => void;
  readonly onError?: (error: Error) => void;
  readonly signal?: AbortSignal;
}

export interface BuildLogSubscription {
  close(): Promise<void>;
}

function parseLogEvent(raw: string): BuildLogEvent | null {
  try {
    const parsedJson: unknown = JSON.parse(raw);
    const result = buildLogEventSchema.safeParse(parsedJson);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export function createBuildLogBus(redis: Redis): BuildLogBus {
  const bus: BuildLogBus = {
    async resetStream(releaseId: string): Promise<void> {
      await redis.del(getBuildLogHistoryKey(releaseId), getBuildLogSequenceKey(releaseId));
    },

    async publish(input: PublishBuildLogInput): Promise<BuildLogEvent> {
      const sequenceKey = getBuildLogSequenceKey(input.releaseId);
      const historyKey = getBuildLogHistoryKey(input.releaseId);
      const channel = getBuildLogChannel(input.releaseId);

      const sequence = await redis.incr(sequenceKey);
      const event: BuildLogEvent = {
        streamId: input.streamId,
        projectId: input.projectId,
        releaseId: input.releaseId,
        sequence: Math.max(0, sequence - 1),
        level: input.level,
        line: input.line,
        timestamp: new Date().toISOString(),
        ...(input.done !== undefined ? { done: input.done } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
      };

      const serialized = JSON.stringify(event);
      const pipeline = redis.multi();
      pipeline.rpush(historyKey, serialized);
      pipeline.ltrim(historyKey, -MAX_BUFFERED_LOG_EVENTS, -1);
      pipeline.expire(historyKey, LOG_BUFFER_TTL_SECONDS);
      pipeline.expire(sequenceKey, LOG_BUFFER_TTL_SECONDS);
      pipeline.publish(channel, serialized);
      await pipeline.exec();

      return event;
    },

    async getBufferedEvents(releaseId: string): Promise<BuildLogEvent[]> {
      const entries = await redis.lrange(getBuildLogHistoryKey(releaseId), 0, -1);
      const events: BuildLogEvent[] = [];
      for (const entry of entries) {
        const parsed = parseLogEvent(entry);
        if (parsed !== null) {
          events.push(parsed);
        }
      }
      return events;
    },

    async subscribe(options: SubscribeBuildLogsOptions): Promise<BuildLogSubscription> {
      const channel = getBuildLogChannel(options.releaseId);
      const subscriber = redis.duplicate();
      const seenSequences = new Set<number>();
      let pendingLiveEvents: BuildLogEvent[] = [];
      let replayed = false;
      let closed = false;

      const emitIfNew = (event: BuildLogEvent): void => {
        if (closed || seenSequences.has(event.sequence)) {
          return;
        }
        seenSequences.add(event.sequence);
        options.onEvent(event);
      };

      const onSubscriberError = (error: Error): void => {
        if (!closed && options.onError !== undefined) {
          options.onError(error);
        }
      };

      subscriber.on('error', onSubscriberError);

      subscriber.on('message', (msgChannel: string, message: string) => {
        if (closed || msgChannel !== channel) {
          return;
        }
        const event = parseLogEvent(message);
        if (event === null) {
          return;
        }
        if (!replayed) {
          pendingLiveEvents.push(event);
          return;
        }
        emitIfNew(event);
      });

      const close = async (): Promise<void> => {
        if (closed) {
          return;
        }
        closed = true;
        if (options.signal !== undefined) {
          options.signal.removeEventListener('abort', handleAbort);
        }
        try {
          if (subscriber.status === 'ready') {
            await subscriber.unsubscribe(channel);
          }
          let timer: NodeJS.Timeout | undefined;
          try {
            await Promise.race([
              subscriber.quit(),
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                  reject(new Error('Subscriber quit timed out'));
                }, 2_000);
              }),
            ]);
          } finally {
            if (timer !== undefined) {
              clearTimeout(timer);
            }
          }
        } catch {
          subscriber.disconnect();
        }
      };

      const handleAbort = (): void => {
        void close();
      };

      if (options.signal !== undefined) {
        if (options.signal.aborted) {
          await close();
          return { close };
        }
        options.signal.addEventListener('abort', handleAbort, { once: true });
      }

      try {
        if (subscriber.status === 'wait') {
          await subscriber.connect();
        }

        // Subscribe BEFORE reading buffered history so zero events can drop in the gap.
        await subscriber.subscribe(channel);
        const buffered = await bus.getBufferedEvents(options.releaseId);

        for (const event of buffered) {
          emitIfNew(event);
        }
        replayed = true;

        const queued = pendingLiveEvents;
        pendingLiveEvents = [];
        for (const event of queued) {
          emitIfNew(event);
        }
      } catch (error: unknown) {
        await close();
        throw error;
      }

      return { close };
    },
  };

  return bus;
}
