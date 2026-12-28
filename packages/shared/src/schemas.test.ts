import { describe, expect, it } from 'vitest';
import {
  apiErrorResponseSchema,
  buildLogEventSchema,
  chaosConfigSchema,
  createProjectRequestSchema,
  createReleaseRequestSchema,
  hasRequiredRole,
  incidentSchema,
  loadTestRequestSchema,
  paginationQuerySchema,
  proxyConfigSyncMessageSchema,
  proxyRoutingConfigSchema,
  registerRequestSchema,
  safeParseCanaryConfig,
  secretMetadataSchema,
  sseLogEventSchema,
  telemetrySnapshotSchema,
  trafficRuleSchema,
  updateProjectRequestSchema,
  userPublicSchema,
  wsClientMessageSchema,
  wsServerMessageSchema,
} from './index.js';

const NOW = '2026-12-28T05:30:00.000Z';
const ID_1 = '11111111-1111-4111-8111-111111111111';
const ID_2 = '22222222-2222-4222-8222-222222222222';
const ID_3 = '33333333-3333-4333-8333-333333333333';

const SAMPLE_TRACK_METRICS = {
  track: 'V1' as const,
  rps: 42.5,
  totalRequests: 425,
  error4xxCount: 2,
  error5xxCount: 0,
  error4xxRatePct: 0.47,
  error5xxRatePct: 0,
  p50Ms: 18,
  p95Ms: 42,
  p99Ms: 75,
  cpuPct: 14.2,
  memoryMb: 64,
  memoryLimitMb: 256,
  memoryPct: 25,
};

const SAMPLE_INCIDENT = {
  id: ID_1,
  projectId: ID_2,
  releaseId: ID_3,
  severity: 'CRITICAL' as const,
  status: 'OPEN' as const,
  triggerReason: 'ERROR_RATE_SLO' as const,
  summary: 'Canary 5xx rate breached threshold (48.2% > 5%)',
  rootCause: 'Injected 5xx chaos spike on demo-service v2',
  metricsSnapshot: {
    baselineErrorRatePct: 0.2,
    canaryErrorRatePct: 48.2,
    baselineP95Ms: 35,
    canaryP95Ms: 820,
    canaryMemoryPct: 62,
    canaryCpuPct: 41,
    sampleCount: 120,
    rollbackDurationMs: 145,
  },
  timeline: [
    {
      timestamp: NOW,
      phase: 'DETECTED' as const,
      message: 'SLO breach detected on v2',
    },
    {
      timestamp: NOW,
      phase: 'TRAFFIC_SHIFTED' as const,
      message: 'Shifted 100% traffic back to v1',
      metadata: { stableWeight: 100, canaryWeight: 0 },
    },
  ],
  webhookDelivered: true,
  webhookAttempts: 1,
  detectedAt: NOW,
  rolledBackAt: NOW,
  resolvedAt: null,
  createdAt: NOW,
};

describe('shared schemas & contracts', () => {
  it('validates standardized API error envelopes and pagination defaults', () => {
    const parsedError = apiErrorResponseSchema.parse({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid payload',
        requestId: 'req-123',
        details: [{ field: 'slug', code: 'invalid_format', message: 'Bad slug' }],
        timestamp: NOW,
      },
    });
    expect(parsedError.error.code).toBe('VALIDATION_ERROR');
    expect(paginationQuerySchema.parse({})).toEqual({ page: 1, pageSize: 20 });
    expect(() => paginationQuerySchema.parse({ pageSize: 101 })).toThrow();
  });

  it('enforces RBAC role hierarchy and strips passwordHash from public user DTOs', () => {
    expect(hasRequiredRole('ADMIN', 'VIEWER')).toBe(true);
    expect(hasRequiredRole('ADMIN', 'DEVELOPER')).toBe(true);
    expect(hasRequiredRole('DEVELOPER', 'ADMIN')).toBe(false);
    expect(hasRequiredRole('VIEWER', 'DEVELOPER')).toBe(false);

    const parsedUser = userPublicSchema.parse({
      id: ID_1,
      email: 'ops@canaryforge.local',
      name: 'Ops Engineer',
      role: 'ADMIN',
      passwordHash: 'should-never-leak',
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect('passwordHash' in parsedUser).toBe(false);

    const reg = registerRequestSchema.parse({
      email: 'DEV@CanaryForge.local',
      password: 'strong-password-1234',
      name: 'Dev User',
    });
    expect(reg.email).toBe('dev@canaryforge.local');
    expect(() =>
      registerRequestSchema.parse({
        email: 'dev@canaryforge.local',
        password: 'short',
        name: 'Dev User',
      }),
    ).toThrow();
  });

  it('rejects path traversal, bad slugs, and empty PATCH payloads', () => {
    expect(() =>
      createProjectRequestSchema.parse({
        name: 'Bad Project',
        slug: 'Bad_Slug!',
      }),
    ).toThrow();

    expect(() =>
      createProjectRequestSchema.parse({
        name: 'Traversal Project',
        slug: 'demo-app',
        repoPath: '../etc/passwd',
      }),
    ).toThrow();

    expect(() =>
      createReleaseRequestSchema.parse({
        version: 'v2.0.0',
        dockerfilePath: '/abs/Dockerfile',
      }),
    ).toThrow();

    expect(() => updateProjectRequestSchema.parse({})).toThrow();
    expect(updateProjectRequestSchema.parse({ containerPort: 4000 }).containerPort).toBe(4000);
  });

  it('enforces weight sums and target presence on traffic rules and proxy configs', () => {
    expect(
      trafficRuleSchema.parse({
        id: ID_1,
        projectId: ID_2,
        stableWeight: 75,
        canaryWeight: 25,
        mode: 'AUTO_CANARY',
        canaryState: 'RAMPING',
        stickySession: { enabled: true, cookieName: 'cf_track', ttlSeconds: 1800 },
        currentStepIndex: 1,
        updatedAt: NOW,
      }).canaryWeight,
    ).toBe(25);

    expect(() =>
      trafficRuleSchema.parse({
        id: ID_1,
        projectId: ID_2,
        stableWeight: 70,
        canaryWeight: 25,
        mode: 'MANUAL',
        canaryState: 'PAUSED',
        stickySession: { enabled: false },
        currentStepIndex: 0,
        updatedAt: NOW,
      }),
    ).toThrow(/100/);

    const validProxyConfig = {
      configVersion: 3,
      projectId: ID_2,
      projectSlug: 'demo-service',
      updatedAt: NOW,
      stable: {
        releaseId: ID_1,
        version: 'v1.0.0',
        track: 'V1' as const,
        url: 'http://127.0.0.1:18081',
        healthy: true,
      },
      canary: null,
      stableWeight: 100,
      canaryWeight: 0,
      stickySession: { enabled: true, cookieName: 'cf_canary_track', ttlSeconds: 3600 },
      mode: 'MANUAL' as const,
    };

    expect(proxyRoutingConfigSchema.parse(validProxyConfig).stableWeight).toBe(100);
    expect(() =>
      proxyRoutingConfigSchema.parse({
        ...validProxyConfig,
        stableWeight: 90,
        canaryWeight: 10,
        canary: null,
      }),
    ).toThrow(/canary target/);
    expect(() =>
      proxyRoutingConfigSchema.parse({
        ...validProxyConfig,
        stable: null,
      }),
    ).toThrow(/stable target/);

    expect(
      proxyConfigSyncMessageSchema.parse({
        type: 'ROUTE_REMOVE',
        configVersion: 4,
        projectSlug: 'demo-service',
        emittedAt: NOW,
      }).type,
    ).toBe('ROUTE_REMOVE');
    expect(() =>
      proxyConfigSyncMessageSchema.parse({
        type: 'ROUTE_UPDATE',
        configVersion: 4,
        projectSlug: 'demo-service',
        emittedAt: NOW,
      }),
    ).toThrow();
  });

  it('strips secret values from secret metadata and validates incidents, chaos, and load tests', () => {
    const metadata = secretMetadataSchema.parse({
      id: ID_1,
      projectId: ID_2,
      key: 'API_TOKEN',
      value: 'plaintext-must-be-stripped',
      description: 'Internal token',
      version: 1,
      createdById: ID_3,
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect('value' in metadata).toBe(false);

    expect(incidentSchema.parse(SAMPLE_INCIDENT).triggerReason).toBe('ERROR_RATE_SLO');
    expect(
      chaosConfigSchema.parse({
        enabled: true,
        errorRatePct: 50,
        latencyMs: 750,
        memoryLeakMb: 128,
      }).enabled,
    ).toBe(true);
    expect(() =>
      chaosConfigSchema.parse({
        enabled: true,
        errorRatePct: 120,
        latencyMs: 0,
        memoryLeakMb: 0,
      }),
    ).toThrow();
    expect(loadTestRequestSchema.parse({ projectId: ID_2 }).concurrency).toBe(10);
  });

  it('validates telemetry snapshots, WebSocket messages, and SSE build log events', () => {
    const snapshot = telemetrySnapshotSchema.parse({
      projectId: ID_2,
      projectSlug: 'demo-service',
      timestamp: NOW,
      windowSeconds: 10,
      stableWeight: 90,
      canaryWeight: 10,
      canaryState: 'RAMPING',
      v1: SAMPLE_TRACK_METRICS,
      v2: { ...SAMPLE_TRACK_METRICS, track: 'V2' },
    });
    expect(snapshot.v2?.track).toBe('V2');

    expect(wsServerMessageSchema.parse({ type: 'telemetry', payload: snapshot }).type).toBe(
      'telemetry',
    );
    expect(
      wsServerMessageSchema.parse({ type: 'incident_alert', payload: SAMPLE_INCIDENT }).type,
    ).toBe('incident_alert');
    expect(wsClientMessageSchema.parse({ type: 'subscribe', projectId: ID_2 }).type).toBe(
      'subscribe',
    );
    expect(() =>
      wsClientMessageSchema.parse({ type: 'subscribe', projectId: 'not-uuid' }),
    ).toThrow();

    const logEvent = buildLogEventSchema.parse({
      streamId: 'build-1',
      projectId: ID_2,
      releaseId: ID_3,
      sequence: 0,
      level: 'stdout',
      line: 'Step 1/6 : FROM node:22-alpine',
      timestamp: NOW,
    });
    expect(sseLogEventSchema.parse({ event: 'log', data: logEvent }).event).toBe('log');
    expect(
      sseLogEventSchema.parse({
        event: 'complete',
        data: { releaseId: ID_3, status: 'SUCCEEDED', timestamp: NOW },
      }).event,
    ).toBe('complete');
  });

  it('validates canary.yaml rollout monotonicity, terminal 100% weight, SLO bounds, and header safety', () => {
    const valid = safeParseCanaryConfig({
      apiVersion: 'canaryforge.io/v1',
      service: { name: 'demo-service', port: 3000 },
      rollout: {
        steps: [
          { weight: 10, holdSeconds: 15 },
          { weight: 25, holdSeconds: 15 },
          { weight: 50, holdSeconds: 20 },
          { weight: 100, holdSeconds: 10 },
        ],
      },
    });
    expect(valid.success).toBe(true);
    if (valid.success) {
      expect(valid.data.slo.maxErrorRatePct).toBe(5);
      expect(valid.data.routing.forceHeaderName).toBe('X-Canary-Force');
      expect(valid.data.healthcheck.path).toBe('/health');
      expect(valid.data.rollout.autoRollback).toBe(true);
    }

    const nonIncreasing = safeParseCanaryConfig({
      apiVersion: 'canaryforge.io/v1',
      service: { name: 'demo-service', port: 3000 },
      rollout: {
        steps: [
          { weight: 25, holdSeconds: 10 },
          { weight: 25, holdSeconds: 10 },
          { weight: 100, holdSeconds: 10 },
        ],
      },
    });
    expect(nonIncreasing.success).toBe(false);

    const incompleteRollout = safeParseCanaryConfig({
      apiVersion: 'canaryforge.io/v1',
      service: { name: 'demo-service', port: 3000 },
      rollout: {
        steps: [
          { weight: 10, holdSeconds: 10 },
          { weight: 50, holdSeconds: 10 },
        ],
      },
    });
    expect(incompleteRollout.success).toBe(false);

    const badHeaderAndSlo = safeParseCanaryConfig({
      apiVersion: 'canaryforge.io/v1',
      service: { name: 'demo-service', port: 3000 },
      routing: { forceHeaderName: 'X-Bad\r\nInjected' },
      rollout: { steps: [{ weight: 100, holdSeconds: 10 }] },
      slo: { maxErrorRatePct: 0, maxP95LatencyRatio: 0.5 },
    });
    expect(badHeaderAndSlo.success).toBe(false);
    if (!badHeaderAndSlo.success) {
      expect(badHeaderAndSlo.issues.length).toBeGreaterThanOrEqual(3);
    }

    const badApiVersion = safeParseCanaryConfig({
      apiVersion: 'canaryforge.io/v99',
      service: { name: 'demo-service', port: 3000 },
      rollout: { steps: [{ weight: 100, holdSeconds: 10 }] },
    });
    expect(badApiVersion.success).toBe(false);
  });
});
