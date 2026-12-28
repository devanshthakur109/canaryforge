import { z } from 'zod';
import {
  headerNameSchema,
  httpPathSchema,
  httpUrlSchema,
  portSchema,
  relativePathSchema,
  slugSchema,
} from './primitives.js';

export const canaryStepSchema = z.object({
  weight: z.number().int().min(1).max(100),
  holdSeconds: z.number().int().min(1).max(3600),
});
export type CanaryStep = z.infer<typeof canaryStepSchema>;

export const canarySloThresholdsSchema = z.object({
  maxErrorRatePct: z.number().gt(0).max(100).default(5),
  maxErrorRateDeltaPct: z.number().min(0).max(100).default(2),
  maxP95LatencyMs: z.number().int().min(10).max(60_000).default(500),
  maxP95LatencyRatio: z.number().min(1).max(20).default(2.5),
  maxMemoryPct: z.number().min(10).max(100).default(90),
  maxCpuPct: z.number().min(10).max(1600).default(95),
  minSampleRequests: z.number().int().min(1).max(10_000).default(10),
  consecutiveBreaches: z.number().int().min(1).max(20).default(2),
});
export type CanarySloThresholds = z.infer<typeof canarySloThresholdsSchema>;

export const canaryHealthcheckSchema = z.object({
  path: httpPathSchema.default('/health'),
  intervalSeconds: z.number().int().min(1).max(60).default(2),
  timeoutSeconds: z.number().int().min(1).max(30).default(2),
  retries: z.number().int().min(1).max(20).default(10),
});
export type CanaryHealthcheck = z.infer<typeof canaryHealthcheckSchema>;

export const canaryRoutingSchema = z.object({
  forceHeaderName: headerNameSchema.default('X-Canary-Force'),
  stickyCookieName: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, { error: 'Cookie name must be 1-64 URL-safe characters' })
    .default('cf_canary_track'),
  stickyTtlSeconds: z.number().int().min(60).max(86_400).default(3600),
});
export type CanaryRoutingConfig = z.infer<typeof canaryRoutingSchema>;

export const canaryNotificationsSchema = z.object({
  webhookUrl: httpUrlSchema.optional(),
  retryCount: z.number().int().min(0).max(5).default(3),
});
export type CanaryNotificationsConfig = z.infer<typeof canaryNotificationsSchema>;

export const canaryYamlSchema = z.object({
  apiVersion: z.literal('canaryforge.io/v1'),
  service: z.object({
    name: slugSchema,
    port: portSchema,
    dockerfile: relativePathSchema.default('Dockerfile'),
    context: relativePathSchema.default('.'),
  }),
  healthcheck: canaryHealthcheckSchema.default({
    path: '/health',
    intervalSeconds: 2,
    timeoutSeconds: 2,
    retries: 10,
  }),
  routing: canaryRoutingSchema.default({
    forceHeaderName: 'X-Canary-Force',
    stickyCookieName: 'cf_canary_track',
    stickyTtlSeconds: 3600,
  }),
  rollout: z.object({
    steps: z
      .array(canaryStepSchema)
      .min(1, { error: 'At least one rollout step is required' })
      .max(20, { error: 'At most 20 rollout steps are allowed' })
      .superRefine((steps, ctx) => {
        for (let i = 1; i < steps.length; i += 1) {
          const prev = steps[i - 1];
          const curr = steps[i];
          if (prev !== undefined && curr !== undefined && curr.weight <= prev.weight) {
            ctx.addIssue({
              code: 'custom',
              path: [i, 'weight'],
              message: 'Rollout step weights must be strictly increasing',
            });
          }
        }
        const last = steps[steps.length - 1];
        if (last !== undefined && last.weight !== 100) {
          ctx.addIssue({
            code: 'custom',
            path: [steps.length - 1, 'weight'],
            message: 'Final rollout step weight must be 100',
          });
        }
      }),
    autoPromote: z.boolean().default(true),
    autoRollback: z.boolean().default(true),
  }),
  slo: canarySloThresholdsSchema.default({
    maxErrorRatePct: 5,
    maxErrorRateDeltaPct: 2,
    maxP95LatencyMs: 500,
    maxP95LatencyRatio: 2.5,
    maxMemoryPct: 90,
    maxCpuPct: 95,
    minSampleRequests: 10,
    consecutiveBreaches: 2,
  }),
  notifications: canaryNotificationsSchema.optional(),
});
export type CanaryYamlConfig = z.infer<typeof canaryYamlSchema>;

export interface CanaryConfigValidationIssue {
  readonly path: string;
  readonly message: string;
}

export type CanaryConfigParseResult =
  | { readonly success: true; readonly data: CanaryYamlConfig }
  | { readonly success: false; readonly issues: readonly CanaryConfigValidationIssue[] };

export function safeParseCanaryConfig(input: unknown): CanaryConfigParseResult {
  const result = canaryYamlSchema.safeParse(input);
  if (result.success) {
    return { success: true, data: result.data };
  }
  return {
    success: false,
    issues: result.error.issues.map((issue) => ({
      path: issue.path.map(String).join('.'),
      message: issue.message,
    })),
  };
}
