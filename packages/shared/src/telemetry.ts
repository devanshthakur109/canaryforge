import { z } from 'zod';
import {
  canaryStateSchema,
  incidentSchema,
  releaseTrackSchema,
  trafficRuleModeSchema,
} from './domain.js';
import { apiErrorCodeSchema } from './errors.js';
import { isoDateTimeSchema, slugSchema, uuidSchema, weightSchema } from './primitives.js';

export const trackMetricsSchema = z.object({
  track: releaseTrackSchema,
  rps: z.number().min(0),
  totalRequests: z.number().int().min(0),
  error4xxCount: z.number().int().min(0),
  error5xxCount: z.number().int().min(0),
  error4xxRatePct: z.number().min(0).max(100),
  error5xxRatePct: z.number().min(0).max(100),
  p50Ms: z.number().min(0),
  p95Ms: z.number().min(0),
  p99Ms: z.number().min(0),
  cpuPct: z.number().min(0),
  memoryMb: z.number().min(0),
  memoryLimitMb: z.number().min(0),
  memoryPct: z.number().min(0).max(100),
});
export type TrackMetrics = z.infer<typeof trackMetricsSchema>;

export const telemetrySnapshotSchema = z.object({
  projectId: uuidSchema,
  projectSlug: slugSchema,
  timestamp: isoDateTimeSchema,
  windowSeconds: z.number().int().min(1).max(300),
  stableWeight: weightSchema,
  canaryWeight: weightSchema,
  canaryState: canaryStateSchema,
  v1: trackMetricsSchema,
  v2: trackMetricsSchema.nullable(),
});
export type TelemetrySnapshot = z.infer<typeof telemetrySnapshotSchema>;

export const buildLogLevelSchema = z.enum(['stdout', 'stderr', 'info', 'warn', 'error', 'system']);
export type BuildLogLevel = z.infer<typeof buildLogLevelSchema>;

export const buildLogEventSchema = z.object({
  streamId: z.string().min(1),
  projectId: uuidSchema,
  releaseId: uuidSchema,
  sequence: z.number().int().min(0),
  level: buildLogLevelSchema,
  line: z.string(),
  timestamp: isoDateTimeSchema,
  done: z.boolean().optional(),
  status: z.enum(['SUCCEEDED', 'FAILED']).optional(),
});
export type BuildLogEvent = z.infer<typeof buildLogEventSchema>;

export const wsServerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('telemetry'),
    payload: telemetrySnapshotSchema,
  }),
  z.object({
    type: z.literal('traffic_update'),
    payload: z.object({
      projectId: uuidSchema,
      stableWeight: weightSchema,
      canaryWeight: weightSchema,
      canaryState: canaryStateSchema,
      mode: trafficRuleModeSchema,
      timestamp: isoDateTimeSchema,
    }),
  }),
  z.object({
    type: z.literal('incident_alert'),
    payload: incidentSchema,
  }),
  z.object({
    type: z.literal('heartbeat'),
    payload: z.object({
      timestamp: isoDateTimeSchema,
    }),
  }),
  z.object({
    type: z.literal('error'),
    payload: z.object({
      code: apiErrorCodeSchema,
      message: z.string().min(1),
    }),
  }),
]);
export type WsServerMessage = z.infer<typeof wsServerMessageSchema>;

export const wsClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('subscribe'),
    projectId: uuidSchema,
  }),
  z.object({
    type: z.literal('unsubscribe'),
    projectId: uuidSchema,
  }),
  z.object({
    type: z.literal('ping'),
    timestamp: isoDateTimeSchema,
  }),
]);
export type WsClientMessage = z.infer<typeof wsClientMessageSchema>;

export const sseLogEventSchema = z.discriminatedUnion('event', [
  z.object({
    event: z.literal('log'),
    data: buildLogEventSchema,
  }),
  z.object({
    event: z.literal('heartbeat'),
    data: z.object({
      timestamp: isoDateTimeSchema,
    }),
  }),
  z.object({
    event: z.literal('complete'),
    data: z.object({
      releaseId: uuidSchema,
      status: z.enum(['SUCCEEDED', 'FAILED']),
      timestamp: isoDateTimeSchema,
    }),
  }),
]);
export type SseLogEvent = z.infer<typeof sseLogEventSchema>;
