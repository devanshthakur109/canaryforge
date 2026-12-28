import { z } from 'zod';
import { userRoleSchema } from './auth.js';
import {
  envVarKeySchema,
  headerNameSchema,
  httpPathSchema,
  httpUrlSchema,
  isoDateTimeSchema,
  portSchema,
  relativePathSchema,
  semverOrTagSchema,
  slugSchema,
  uuidSchema,
  weightSchema,
} from './primitives.js';

// --- Projects ---

export const projectStatusSchema = z.enum([
  'IDLE',
  'DEPLOYING',
  'CANARY_ACTIVE',
  'ROLLED_BACK',
  'FAILED',
]);
export type ProjectStatus = z.infer<typeof projectStatusSchema>;

export const createProjectRequestSchema = z.object({
  name: z.string().trim().min(2).max(100),
  slug: slugSchema,
  description: z.string().trim().max(500).optional(),
  repoPath: relativePathSchema.optional(),
  containerPort: portSchema.default(3000),
  healthcheckPath: httpPathSchema.default('/health'),
  canaryConfigYaml: z.string().min(1).max(65_536).optional(),
});
export type CreateProjectRequest = z.infer<typeof createProjectRequestSchema>;

export const updateProjectRequestSchema = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    repoPath: relativePathSchema.nullable().optional(),
    containerPort: portSchema.optional(),
    healthcheckPath: httpPathSchema.optional(),
    canaryConfigYaml: z.string().min(1).max(65_536).nullable().optional(),
  })
  .refine((value) => Object.values(value).some((entry) => entry !== undefined), {
    error: 'At least one field must be provided for update',
  });
export type UpdateProjectRequest = z.infer<typeof updateProjectRequestSchema>;

export const projectSchema = z.object({
  id: uuidSchema,
  name: z.string().min(1),
  slug: slugSchema,
  description: z.string().nullable(),
  repoPath: z.string().nullable(),
  containerPort: portSchema,
  healthcheckPath: httpPathSchema,
  status: projectStatusSchema,
  canaryConfigYaml: z.string().nullable(),
  activeStableReleaseId: uuidSchema.nullable(),
  activeCanaryReleaseId: uuidSchema.nullable(),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type Project = z.infer<typeof projectSchema>;

// --- Releases ---

export const releaseTrackSchema = z.enum(['V1', 'V2']);
export type ReleaseTrack = z.infer<typeof releaseTrackSchema>;

export const releaseStatusSchema = z.enum([
  'PENDING',
  'BUILDING',
  'BUILT',
  'STARTING',
  'HEALTHY',
  'CANARY',
  'PROMOTED',
  'QUARANTINED',
  'STOPPED',
  'FAILED',
]);
export type ReleaseStatus = z.infer<typeof releaseStatusSchema>;

export const createReleaseRequestSchema = z.object({
  version: semverOrTagSchema,
  track: releaseTrackSchema.default('V2'),
  imageTag: z.string().trim().min(1).max(255).optional(),
  dockerfilePath: relativePathSchema.default('Dockerfile'),
  buildContext: relativePathSchema.default('.'),
  envOverrides: z.record(envVarKeySchema, z.string().max(4096)).optional(),
});
export type CreateReleaseRequest = z.infer<typeof createReleaseRequestSchema>;

export const releaseSchema = z.object({
  id: uuidSchema,
  projectId: uuidSchema,
  version: semverOrTagSchema,
  track: releaseTrackSchema,
  status: releaseStatusSchema,
  imageTag: z.string().nullable(),
  containerId: z.string().nullable(),
  containerName: z.string().nullable(),
  hostPort: portSchema.nullable(),
  internalUrl: httpUrlSchema.nullable(),
  errorMessage: z.string().nullable(),
  createdById: uuidSchema,
  startedAt: isoDateTimeSchema.nullable(),
  promotedAt: isoDateTimeSchema.nullable(),
  stoppedAt: isoDateTimeSchema.nullable(),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type Release = z.infer<typeof releaseSchema>;

// --- Traffic Rules & Edge Proxy Routing Config ---

export const trafficRuleModeSchema = z.enum(['MANUAL', 'AUTO_CANARY', 'FROZEN', 'ROLLBACK_LOCKED']);
export type TrafficRuleMode = z.infer<typeof trafficRuleModeSchema>;

export const canaryStateSchema = z.enum([
  'IDLE',
  'RAMPING',
  'PAUSED',
  'PROMOTING',
  'PROMOTED',
  'ROLLING_BACK',
  'ROLLED_BACK',
]);
export type CanaryState = z.infer<typeof canaryStateSchema>;

export const stickySessionConfigSchema = z.object({
  enabled: z.boolean().default(true),
  cookieName: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, { error: 'Cookie name must be 1-64 URL-safe characters' })
    .default('cf_canary_track'),
  ttlSeconds: z.number().int().min(60).max(86_400).default(3600),
});
export type StickySessionConfig = z.infer<typeof stickySessionConfigSchema>;

export const trafficRuleSchema = z
  .object({
    id: uuidSchema,
    projectId: uuidSchema,
    stableWeight: weightSchema,
    canaryWeight: weightSchema,
    mode: trafficRuleModeSchema,
    canaryState: canaryStateSchema,
    forceHeaderName: headerNameSchema.default('X-Canary-Force'),
    stickySession: stickySessionConfigSchema,
    currentStepIndex: z.number().int().min(0).max(20),
    updatedAt: isoDateTimeSchema,
  })
  .superRefine((rule, ctx) => {
    if (rule.stableWeight + rule.canaryWeight !== 100) {
      ctx.addIssue({
        code: 'custom',
        path: ['canaryWeight'],
        message: 'stableWeight + canaryWeight must equal 100',
      });
    }
  });
export type TrafficRule = z.infer<typeof trafficRuleSchema>;

export const updateTrafficRuleRequestSchema = z
  .object({
    stableWeight: weightSchema,
    canaryWeight: weightSchema,
    mode: trafficRuleModeSchema.optional(),
    stickySession: stickySessionConfigSchema.optional(),
    reason: z.string().trim().max(300).optional(),
  })
  .superRefine((rule, ctx) => {
    if (rule.stableWeight + rule.canaryWeight !== 100) {
      ctx.addIssue({
        code: 'custom',
        path: ['canaryWeight'],
        message: 'stableWeight + canaryWeight must equal 100',
      });
    }
  });
export type UpdateTrafficRuleRequest = z.infer<typeof updateTrafficRuleRequestSchema>;

export const proxyRouteTargetSchema = z.object({
  releaseId: uuidSchema,
  version: semverOrTagSchema,
  track: releaseTrackSchema,
  url: httpUrlSchema,
  healthy: z.boolean(),
});
export type ProxyRouteTarget = z.infer<typeof proxyRouteTargetSchema>;

export const proxyRoutingConfigSchema = z
  .object({
    configVersion: z.number().int().min(1),
    projectId: uuidSchema,
    projectSlug: slugSchema,
    updatedAt: isoDateTimeSchema,
    stable: proxyRouteTargetSchema.nullable(),
    canary: proxyRouteTargetSchema.nullable(),
    stableWeight: weightSchema,
    canaryWeight: weightSchema,
    forceHeaderName: headerNameSchema.default('X-Canary-Force'),
    stickySession: stickySessionConfigSchema,
    mode: trafficRuleModeSchema,
  })
  .superRefine((config, ctx) => {
    if (config.stableWeight + config.canaryWeight !== 100) {
      ctx.addIssue({
        code: 'custom',
        path: ['canaryWeight'],
        message: 'stableWeight + canaryWeight must equal 100',
      });
    }
    if (config.stableWeight > 0 && config.stable === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['stable'],
        message: 'stable target must be present when stableWeight > 0',
      });
    }
    if (config.canaryWeight > 0 && config.canary === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['canary'],
        message: 'canary target must be present when canaryWeight > 0',
      });
    }
  });
export type ProxyRoutingConfig = z.infer<typeof proxyRoutingConfigSchema>;

export const proxyConfigSyncMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ROUTE_UPDATE'),
    configVersion: z.number().int().min(1),
    projectSlug: slugSchema,
    config: proxyRoutingConfigSchema,
    emittedAt: isoDateTimeSchema,
  }),
  z.object({
    type: z.literal('ROUTE_REMOVE'),
    configVersion: z.number().int().min(1),
    projectSlug: slugSchema,
    emittedAt: isoDateTimeSchema,
  }),
]);
export type ProxyConfigSyncMessage = z.infer<typeof proxyConfigSyncMessageSchema>;

// --- Secrets Vault Metadata (never includes plaintext/ciphertext) ---

export const secretMetadataSchema = z.object({
  id: uuidSchema,
  projectId: uuidSchema,
  key: envVarKeySchema,
  description: z.string().nullable(),
  version: z.number().int().min(1),
  createdById: uuidSchema,
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type SecretMetadata = z.infer<typeof secretMetadataSchema>;

export const createSecretRequestSchema = z.object({
  key: envVarKeySchema,
  value: z.string().min(1, { error: 'Secret value must not be empty' }).max(16_384),
  description: z.string().trim().max(300).optional(),
});
export type CreateSecretRequest = z.infer<typeof createSecretRequestSchema>;

export const updateSecretRequestSchema = z.object({
  value: z.string().min(1, { error: 'Secret value must not be empty' }).max(16_384),
  description: z.string().trim().max(300).nullable().optional(),
});
export type UpdateSecretRequest = z.infer<typeof updateSecretRequestSchema>;

// --- Incidents & Post-Mortem ---

export const incidentSeveritySchema = z.enum(['WARNING', 'CRITICAL']);
export type IncidentSeverity = z.infer<typeof incidentSeveritySchema>;

export const incidentStatusSchema = z.enum(['OPEN', 'ACKNOWLEDGED', 'RESOLVED']);
export type IncidentStatus = z.infer<typeof incidentStatusSchema>;

export const incidentTriggerReasonSchema = z.enum([
  'ERROR_RATE_SLO',
  'P95_LATENCY_SLO',
  'MEMORY_SLO',
  'CPU_SLO',
  'HEALTHCHECK_FAILED',
  'MANUAL_EMERGENCY',
]);
export type IncidentTriggerReason = z.infer<typeof incidentTriggerReasonSchema>;

export const incidentTimelinePhaseSchema = z.enum([
  'DETECTED',
  'ROLLBACK_INITIATED',
  'TRAFFIC_SHIFTED',
  'PROXY_SYNC_FAILED',
  'CANARY_QUARANTINED',
  'WEBHOOK_DISPATCHED',
  'WEBHOOK_FAILED',
  'RESOLVED',
]);
export type IncidentTimelinePhase = z.infer<typeof incidentTimelinePhaseSchema>;

export const incidentTimelineEventSchema = z.object({
  timestamp: isoDateTimeSchema,
  phase: incidentTimelinePhaseSchema,
  message: z.string().min(1),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type IncidentTimelineEvent = z.infer<typeof incidentTimelineEventSchema>;

export const incidentMetricsSnapshotSchema = z.object({
  baselineErrorRatePct: z.number().min(0).max(100),
  canaryErrorRatePct: z.number().min(0).max(100),
  baselineP95Ms: z.number().min(0),
  canaryP95Ms: z.number().min(0),
  canaryMemoryPct: z.number().min(0).max(100),
  canaryCpuPct: z.number().min(0),
  sampleCount: z.number().int().min(0),
  rollbackDurationMs: z.number().min(0),
});
export type IncidentMetricsSnapshot = z.infer<typeof incidentMetricsSnapshotSchema>;

export const incidentSchema = z.object({
  id: uuidSchema,
  projectId: uuidSchema,
  releaseId: uuidSchema.nullable(),
  severity: incidentSeveritySchema,
  status: incidentStatusSchema,
  triggerReason: incidentTriggerReasonSchema,
  summary: z.string().min(1),
  rootCause: z.string().nullable(),
  metricsSnapshot: incidentMetricsSnapshotSchema,
  timeline: z.array(incidentTimelineEventSchema),
  webhookDelivered: z.boolean(),
  webhookAttempts: z.number().int().min(0),
  detectedAt: isoDateTimeSchema,
  rolledBackAt: isoDateTimeSchema.nullable(),
  resolvedAt: isoDateTimeSchema.nullable(),
  createdAt: isoDateTimeSchema,
});
export type Incident = z.infer<typeof incidentSchema>;

export const acknowledgeIncidentRequestSchema = z.object({
  note: z.string().trim().max(500).optional(),
});
export type AcknowledgeIncidentRequest = z.infer<typeof acknowledgeIncidentRequestSchema>;

// --- Audit Logs ---

export const auditActionSchema = z.enum([
  'AUTH_LOGIN',
  'AUTH_REGISTER',
  'AUTH_LOGOUT',
  'PROJECT_CREATED',
  'PROJECT_UPDATED',
  'PROJECT_DELETED',
  'RELEASE_CREATED',
  'RELEASE_DEPLOYED',
  'RELEASE_PROMOTED',
  'RELEASE_QUARANTINED',
  'RELEASE_STOPPED',
  'TRAFFIC_RULE_UPDATED',
  'EMERGENCY_ROLLBACK',
  'SECRET_CREATED',
  'SECRET_UPDATED',
  'SECRET_DELETED',
  'CANARY_CONFIG_VALIDATED',
  'CHAOS_UPDATED',
  'LOAD_TEST_TRIGGERED',
  'INCIDENT_ACKNOWLEDGED',
]);
export type AuditAction = z.infer<typeof auditActionSchema>;

export const auditLogSchema = z.object({
  id: uuidSchema,
  actorId: uuidSchema.nullable(),
  actorEmail: z.string().nullable(),
  actorRole: userRoleSchema.nullable(),
  action: auditActionSchema,
  resourceType: z.string().min(1),
  resourceId: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  ipAddress: z.string().nullable(),
  requestId: z.string().nullable(),
  createdAt: isoDateTimeSchema,
});
export type AuditLog = z.infer<typeof auditLogSchema>;

// --- Chaos & Load Generator Controls ---

export const chaosConfigSchema = z.object({
  enabled: z.boolean(),
  errorRatePct: z.number().min(0).max(100),
  latencyMs: z.number().int().min(0).max(10_000),
  memoryLeakMb: z.number().int().min(0).max(512),
});
export type ChaosConfig = z.infer<typeof chaosConfigSchema>;

export const loadTestRequestSchema = z.object({
  projectId: uuidSchema,
  concurrency: z.number().int().min(1).max(100).default(10),
  durationSeconds: z.number().int().min(1).max(120).default(15),
  targetPath: httpPathSchema.default('/'),
  forceTrack: releaseTrackSchema.optional(),
});
export type LoadTestRequest = z.infer<typeof loadTestRequestSchema>;

export const loadTestResultSchema = z.object({
  requestCount: z.number().int().min(0),
  successCount: z.number().int().min(0),
  error4xxCount: z.number().int().min(0),
  error5xxCount: z.number().int().min(0),
  networkErrorCount: z.number().int().min(0),
  avgLatencyMs: z.number().min(0),
  p95LatencyMs: z.number().min(0),
  durationMs: z.number().min(0),
  trackDistribution: z.object({
    v1: z.number().int().min(0),
    v2: z.number().int().min(0),
    unknown: z.number().int().min(0),
  }),
});
export type LoadTestResult = z.infer<typeof loadTestResultSchema>;
