import { z } from 'zod';

export const uuidSchema = z.uuid({ error: 'Must be a valid UUID' });

export const isoDateTimeSchema = z.iso.datetime({
  offset: true,
  error: 'Must be a valid ISO-8601 datetime string',
});

export const slugSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/, {
    error: 'Slug must be lowercase alphanumeric with optional hyphens (1-63 chars)',
  });

export const portSchema = z
  .number()
  .int({ error: 'Port must be an integer' })
  .min(1, { error: 'Port must be at least 1' })
  .max(65_535, { error: 'Port must be at most 65535' });

export const weightSchema = z
  .number()
  .int({ error: 'Weight must be an integer' })
  .min(0, { error: 'Weight must be at least 0' })
  .max(100, { error: 'Weight must be at most 100' });

export const semverOrTagSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/, {
    error: 'Version/tag must match Docker tag syntax (1-128 chars)',
  });

export const httpPathSchema = z
  .string()
  .trim()
  .min(1, { error: 'Path must not be empty' })
  .max(512, { error: 'Path must be at most 512 characters' })
  .refine((value) => value.startsWith('/') && !/\s/.test(value), {
    error: 'Path must start with "/" and contain no whitespace',
  });

export const envVarKeySchema = z
  .string()
  .trim()
  .regex(/^[A-Z_][A-Z0-9_]*$/, {
    error: 'Key must be uppercase letters, digits, or underscores starting with a letter or "_"',
  });

export const httpUrlSchema = z
  .string()
  .trim()
  .min(1, { error: 'URL must not be empty' })
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { error: 'URL must be a valid http or https URL' },
  );

export const headerNameSchema = z
  .string()
  .trim()
  .min(1, { error: 'Header name must not be empty' })
  .max(128, { error: 'Header name must be at most 128 characters' })
  .regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/, {
    error: 'Header name contains invalid HTTP token characters',
  });

export const relativePathSchema = z
  .string()
  .trim()
  .min(1, { error: 'Path must not be empty' })
  .max(256, { error: 'Path must be at most 256 characters' })
  .refine(
    (value) =>
      !value.startsWith('/') &&
      !value.startsWith('\\') &&
      !/^[A-Za-z]:/.test(value) &&
      !value.split(/[\\/]/).includes('..') &&
      !value.includes('\0'),
    { error: 'Path must be a safe relative path without parent directory traversal' },
  );
