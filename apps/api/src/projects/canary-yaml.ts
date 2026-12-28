import {
  safeParseCanaryConfig,
  type ApiErrorDetail,
  type CanaryYamlConfig,
} from '@canaryforge/shared';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import { AppError } from '../errors/app-error.js';
import { assertSafeEgressUrlSync } from '../security/ssrf.js';

export const MAX_CANARY_YAML_BYTES = 65_536;

export const validateCanaryYamlRequestSchema = z.object({
  yaml: z
    .string()
    .min(1, { error: 'YAML content must not be empty' })
    .max(MAX_CANARY_YAML_BYTES, { error: 'YAML content exceeds 64 KiB limit' }),
});

export function parseAndValidateCanaryYaml(rawYaml: string): CanaryYamlConfig {
  if (Buffer.byteLength(rawYaml, 'utf8') > MAX_CANARY_YAML_BYTES) {
    throw new AppError({
      statusCode: 400,
      code: 'CONFIG_INVALID',
      message: 'canary.yaml exceeds maximum allowed size of 64 KiB',
      details: [
        {
          field: 'yaml',
          code: 'max_size_exceeded',
          message: `Maximum size is ${String(MAX_CANARY_YAML_BYTES)} bytes`,
        },
      ],
    });
  }

  const doc = parseDocument(rawYaml, {
    strict: true,
    uniqueKeys: true,
    schema: 'core',
    merge: false,
  });

  if (doc.errors.length > 0) {
    const details: ApiErrorDetail[] = doc.errors.map((err) => ({
      field: 'yaml',
      code: 'yaml_syntax_error',
      message: err.message,
    }));
    throw new AppError({
      statusCode: 400,
      code: 'CONFIG_INVALID',
      message: 'Malformed canary.yaml syntax',
      details,
    });
  }

  const parsed: unknown = doc.toJS({ maxAliasCount: 10 });
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new AppError({
      statusCode: 400,
      code: 'CONFIG_INVALID',
      message: 'canary.yaml root must be a YAML mapping object',
      details: [
        {
          field: '<root>',
          code: 'invalid_root_type',
          message: 'Expected a YAML object mapping at document root',
        },
      ],
    });
  }

  const validated = safeParseCanaryConfig(parsed);
  if (!validated.success) {
    const details: ApiErrorDetail[] = validated.issues.map((issue) => ({
      field: issue.path.length > 0 ? issue.path : '<root>',
      code: 'schema_validation',
      message: issue.message,
    }));
    throw new AppError({
      statusCode: 400,
      code: 'CONFIG_INVALID',
      message: 'canary.yaml failed schema validation',
      details,
    });
  }

  if (validated.data.notifications?.webhookUrl !== undefined) {
    try {
      assertSafeEgressUrlSync(validated.data.notifications.webhookUrl, {
        allowLoopback: process.env['NODE_ENV'] !== 'production',
      });
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : 'notifications.webhookUrl failed SSRF validation';
      throw new AppError({
        statusCode: 400,
        code: 'CONFIG_INVALID',
        message,
        details: [
          {
            field: 'notifications.webhookUrl',
            code: 'ssrf_blocked',
            message,
          },
        ],
      });
    }
  }

  return validated.data;
}
