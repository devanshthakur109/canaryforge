import { z } from 'zod';

export interface EnvIssue {
  readonly path: string;
  readonly message: string;
}

export class EnvValidationError extends Error {
  public readonly issues: readonly EnvIssue[];

  public constructor(issues: readonly EnvIssue[]) {
    const summary = issues.map((issue) => `${issue.path || '<root>'}: ${issue.message}`).join('; ');
    super(`Invalid environment configuration: ${summary}`);
    this.name = 'EnvValidationError';
    this.issues = issues;
  }
}

const emptyToUndefined = (value: unknown): unknown => {
  if (typeof value === 'string' && value.trim() === '') {
    return undefined;
  }
  return value;
};

const strictIntInRange = (min: number, max: number, label: string) =>
  z.preprocess(
    emptyToUndefined,
    z
      .union([z.number(), z.string().trim().regex(/^\d+$/, `${label} must be a whole integer`)])
      .transform((value) => (typeof value === 'number' ? value : Number.parseInt(value, 10)))
      .refine((value) => Number.isInteger(value) && value >= min && value <= max, {
        error: `${label} must be an integer between ${String(min)} and ${String(max)}`,
      }),
  );

const urlWithProtocols = (protocols: readonly string[], label: string) =>
  z
    .string()
    .trim()
    .min(1, `${label} must not be empty`)
    .refine(
      (value) => {
        try {
          const parsed = new URL(value);
          return protocols.includes(parsed.protocol);
        } catch {
          return false;
        }
      },
      {
        error: `${label} must be a valid URL with protocol ${protocols.join(' or ')}`,
      },
    );

const optionalString = z.preprocess(emptyToUndefined, z.string().trim().min(1).optional());

const optionalHttpUrl = z.preprocess(
  emptyToUndefined,
  urlWithProtocols(['http:', 'https:'], 'URL').optional(),
);

const optionalBoolean = z.preprocess((value: unknown): unknown => {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === '') {
      return undefined;
    }
    if (normalized === 'true' || normalized === '1') {
      return true;
    }
    if (normalized === 'false' || normalized === '0') {
      return false;
    }
  }
  return value;
}, z.boolean().optional());

const secretString = (label: string) =>
  z.string().min(32, `${label} must be at least 32 characters long`);

const optionalSecretString = (label: string) =>
  z.preprocess(emptyToUndefined, secretString(label).optional());

const PLACEHOLDER_SECRET_MARKERS = ['dev-only', 'change-me', 'replace-with'] as const;

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),

    POSTGRES_USER: z.string().trim().min(1).default('canaryforge'),
    POSTGRES_PASSWORD: z.string().min(1).default('canaryforge_local_dev'),
    POSTGRES_DB: z.string().trim().min(1).default('canaryforge'),
    POSTGRES_PORT: strictIntInRange(1, 65535, 'POSTGRES_PORT').default(5432),
    DATABASE_URL: urlWithProtocols(['postgresql:', 'postgres:'], 'DATABASE_URL'),

    REDIS_PORT: strictIntInRange(1, 65535, 'REDIS_PORT').default(6379),
    REDIS_PASSWORD: optionalString,
    REDIS_URL: urlWithProtocols(['redis:', 'rediss:'], 'REDIS_URL'),

    PROMETHEUS_PORT: strictIntInRange(1, 65535, 'PROMETHEUS_PORT').default(9090),
    PROMETHEUS_URL: urlWithProtocols(['http:', 'https:'], 'PROMETHEUS_URL').default(
      'http://127.0.0.1:9090',
    ),

    API_HOST: z.string().trim().min(1).default('127.0.0.1'),
    API_PORT: strictIntInRange(1, 65535, 'API_PORT').default(4000),
    PROXY_HOST: z.string().trim().min(1).default('0.0.0.0'),
    PROXY_PORT: strictIntInRange(1, 65535, 'PROXY_PORT').default(8080),
    WEB_ORIGIN: urlWithProtocols(['http:', 'https:'], 'WEB_ORIGIN').default(
      'http://localhost:5173',
    ),

    DOCKER_SOCKET_PATH: optionalString,
    DOCKER_NETWORK_NAME: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/, 'DOCKER_NETWORK_NAME contains invalid characters')
      .default('canaryforge-runtime'),

    JWT_ACCESS_SECRET: secretString('JWT_ACCESS_SECRET'),
    JWT_REFRESH_SECRET: secretString('JWT_REFRESH_SECRET'),
    JWT_ACCESS_TTL_SECONDS: strictIntInRange(60, 86_400, 'JWT_ACCESS_TTL_SECONDS').default(900),
    JWT_REFRESH_TTL_SECONDS: strictIntInRange(300, 2_592_000, 'JWT_REFRESH_TTL_SECONDS').default(
      604_800,
    ),
    SECRETS_MASTER_KEY: secretString('SECRETS_MASTER_KEY'),
    WEBHOOK_SIGNING_SECRET: optionalSecretString('WEBHOOK_SIGNING_SECRET'),
    ALLOW_LOCAL_EGRESS: optionalBoolean,
    RATE_LIMIT_DISABLED: optionalBoolean,

    PROXY_CONFIG_CHANNEL: z.string().trim().min(1).default('canaryforge:proxy:config'),
    BUILD_LOGS_CHANNEL_PREFIX: z.string().trim().min(1).default('canaryforge:build:logs'),
    TELEMETRY_CHANNEL: z.string().trim().min(1).default('canaryforge:telemetry'),
    SLO_EVAL_INTERVAL_MS: strictIntInRange(250, 60_000, 'SLO_EVAL_INTERVAL_MS').default(2000),
    WEBHOOK_TIMEOUT_MS: strictIntInRange(500, 30_000, 'WEBHOOK_TIMEOUT_MS').default(5000),

    ALERT_WEBHOOK_URL: optionalHttpUrl,

    SEED_ADMIN_EMAIL: z
      .string()
      .trim()
      .refine((value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value), {
        error: 'SEED_ADMIN_EMAIL must be a valid email address',
      })
      .default('admin@canaryforge.local'),
    SEED_ADMIN_PASSWORD: optionalString,
  })
  .superRefine((env, ctx) => {
    if (env.JWT_ACCESS_SECRET === env.JWT_REFRESH_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_REFRESH_SECRET'],
        message: 'JWT_REFRESH_SECRET must be distinct from JWT_ACCESS_SECRET',
      });
    }

    if (env.JWT_REFRESH_TTL_SECONDS <= env.JWT_ACCESS_TTL_SECONDS) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_REFRESH_TTL_SECONDS'],
        message: 'JWT_REFRESH_TTL_SECONDS must exceed JWT_ACCESS_TTL_SECONDS',
      });
    }

    if (env.NODE_ENV === 'production') {
      const secretEntries: readonly (readonly [keyof typeof env, string])[] = [
        ['JWT_ACCESS_SECRET', env.JWT_ACCESS_SECRET],
        ['JWT_REFRESH_SECRET', env.JWT_REFRESH_SECRET],
        ['SECRETS_MASTER_KEY', env.SECRETS_MASTER_KEY],
      ];

      for (const [key, value] of secretEntries) {
        const lower = value.toLowerCase();
        if (PLACEHOLDER_SECRET_MARKERS.some((marker) => lower.includes(marker))) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: `${key} must not contain development placeholder markers in production`,
          });
        }
      }

      if (env.POSTGRES_PASSWORD === 'canaryforge_local_dev') {
        ctx.addIssue({
          code: 'custom',
          path: ['POSTGRES_PASSWORD'],
          message: 'POSTGRES_PASSWORD must be overridden in production',
        });
      }
    }
  });

export type AppEnv = z.infer<typeof envSchema>;

export function parseEnv(source: Readonly<Record<string, string | undefined>>): AppEnv {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const issues: EnvIssue[] = result.error.issues.map((issue) => ({
      path: issue.path.map(String).join('.'),
      message: issue.message,
    }));
    throw new EnvValidationError(issues);
  }
  return result.data;
}

function unquoteDoubleQuoted(raw: string): string {
  return raw
    .replaceAll('\\n', '\n')
    .replaceAll('\\r', '\r')
    .replaceAll('\\t', '\t')
    .replaceAll('\\"', '"')
    .replaceAll('\\\\', '\\');
}

export function parseDotEnv(content: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }

    const withoutExport = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eqIndex = withoutExport.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }

    const key = withoutExport.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }

    const rawValue = withoutExport.slice(eqIndex + 1).trim();
    if (rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')) {
      parsed[key] = unquoteDoubleQuoted(rawValue.slice(1, -1));
    } else if (rawValue.length >= 2 && rawValue.startsWith("'") && rawValue.endsWith("'")) {
      parsed[key] = rawValue.slice(1, -1);
    } else {
      parsed[key] = rawValue;
    }
  }

  return parsed;
}
