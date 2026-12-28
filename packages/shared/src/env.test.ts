import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadEnv } from './env-loader.js';
import { EnvValidationError, parseDotEnv, parseEnv } from './env.js';

const repoRoot = resolve(import.meta.dirname, '../../..');

function createValidEnv(
  overrides: Readonly<Record<string, string | undefined>> = {},
): Record<string, string | undefined> {
  return {
    NODE_ENV: 'development',
    DATABASE_URL: 'postgresql://canaryforge:localpass@127.0.0.1:5432/canaryforge',
    REDIS_URL: 'redis://127.0.0.1:6379',
    JWT_ACCESS_SECRET: 'a'.repeat(32),
    JWT_REFRESH_SECRET: 'b'.repeat(32),
    SECRETS_MASTER_KEY: 'c'.repeat(32),
    ...overrides,
  };
}

describe('env schema & parser', () => {
  it('parses minimal valid env and fills defaults', () => {
    const env = parseEnv(createValidEnv());
    expect(env.NODE_ENV).toBe('development');
    expect(env.LOG_LEVEL).toBe('info');
    expect(env.API_PORT).toBe(4000);
    expect(env.PROXY_PORT).toBe(8080);
    expect(env.POSTGRES_PORT).toBe(5432);
    expect(env.REDIS_PORT).toBe(6379);
    expect(env.PROMETHEUS_PORT).toBe(9090);
    expect(env.SLO_EVAL_INTERVAL_MS).toBe(2000);
    expect(env.ALERT_WEBHOOK_URL).toBeUndefined();
    expect(env.DOCKER_SOCKET_PATH).toBeUndefined();
  });

  it('parses repository .env.example cleanly', () => {
    const exampleContent = readFileSync(resolve(repoRoot, '.env.example'), 'utf8');
    const raw = parseDotEnv(exampleContent);
    const env = parseEnv(raw);
    expect(env.NODE_ENV).toBe('development');
    expect(env.DOCKER_SOCKET_PATH).toBeUndefined();
    expect(env.ALERT_WEBHOOK_URL).toBeUndefined();
    expect(env.REDIS_PASSWORD).toBeUndefined();
    expect(env.SEED_ADMIN_PASSWORD).toBeUndefined();
  });

  it('normalizes whitespace-only optional fields to undefined', () => {
    const env = parseEnv(
      createValidEnv({
        ALERT_WEBHOOK_URL: '   ',
        DOCKER_SOCKET_PATH: '',
        REDIS_PASSWORD: '  ',
      }),
    );
    expect(env.ALERT_WEBHOOK_URL).toBeUndefined();
    expect(env.DOCKER_SOCKET_PATH).toBeUndefined();
    expect(env.REDIS_PASSWORD).toBeUndefined();
  });

  it('rejects invalid port values without loose coercion', () => {
    for (const invalidPort of ['0', '65536', '80.5', '3000abc', '-1']) {
      expect(() => parseEnv(createValidEnv({ API_PORT: invalidPort }))).toThrow(EnvValidationError);
    }
  });

  it('rejects invalid URL protocols', () => {
    expect(() =>
      parseEnv(createValidEnv({ DATABASE_URL: 'http://127.0.0.1:5432/canaryforge' })),
    ).toThrow(EnvValidationError);
    expect(() => parseEnv(createValidEnv({ REDIS_URL: 'http://127.0.0.1:6379' }))).toThrow(
      EnvValidationError,
    );
    expect(() => parseEnv(createValidEnv({ PROMETHEUS_URL: 'ftp://127.0.0.1:9090' }))).toThrow(
      EnvValidationError,
    );
    expect(() => parseEnv(createValidEnv({ ALERT_WEBHOOK_URL: 'file:///tmp/hook' }))).toThrow(
      EnvValidationError,
    );
  });

  it('enforces distinct JWT secrets and refresh TTL greater than access TTL', () => {
    expect(() =>
      parseEnv(
        createValidEnv({
          JWT_ACCESS_SECRET: 'x'.repeat(40),
          JWT_REFRESH_SECRET: 'x'.repeat(40),
        }),
      ),
    ).toThrow(EnvValidationError);

    expect(() =>
      parseEnv(
        createValidEnv({
          JWT_ACCESS_TTL_SECONDS: '3600',
          JWT_REFRESH_TTL_SECONDS: '3600',
        }),
      ),
    ).toThrow(EnvValidationError);
  });

  it('rejects dev placeholder secrets and default postgres password in production', () => {
    expect(() =>
      parseEnv(
        createValidEnv({
          NODE_ENV: 'production',
          POSTGRES_PASSWORD: 'strong_prod_password_123',
          JWT_ACCESS_SECRET: 'dev-only-jwt-access-secret-1234567890',
        }),
      ),
    ).toThrow(EnvValidationError);

    expect(() =>
      parseEnv(
        createValidEnv({
          NODE_ENV: 'production',
          POSTGRES_PASSWORD: 'canaryforge_local_dev',
        }),
      ),
    ).toThrow(EnvValidationError);
  });

  it('never leaks raw secret values in EnvValidationError messages', () => {
    const leakyShortSecret = 'super-secret-token!';
    try {
      parseEnv(createValidEnv({ JWT_ACCESS_SECRET: leakyShortSecret }));
      expect.fail('Expected EnvValidationError to be thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(EnvValidationError);
      expect((error as Error).message).not.toContain(leakyShortSecret);
    }
  });

  it('parses .env syntax with CRLF, quotes, export prefix, comments, and = in values', () => {
    const raw = parseDotEnv(
      [
        '# comment line',
        '',
        'export API_PORT="4100"',
        'SECRET_B64=abc=def==',
        "SINGLE_QUOTED='hello\\nworld'",
        'DOUBLE_QUOTED="line1\\nline2"',
        'HASH_IN_PASS=p@ss#123',
        'INVALID-KEY=ignored',
        'NO_EQUALS_LINE',
      ].join('\r\n'),
    );
    expect(raw).toEqual({
      API_PORT: '4100',
      SECRET_B64: 'abc=def==',
      SINGLE_QUOTED: 'hello\\nworld',
      DOUBLE_QUOTED: 'line1\nline2',
      HASH_IN_PASS: 'p@ss#123',
    });
  });

  it('loadEnv gives explicit source precedence over .env file and throws on missing explicit path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canaryforge-env-'));
    try {
      const envFile = join(dir, '.env');
      writeFileSync(
        envFile,
        [
          'DATABASE_URL=postgresql://u:p@127.0.0.1:5432/db',
          'REDIS_URL=redis://127.0.0.1:6379',
          `JWT_ACCESS_SECRET=${'a'.repeat(32)}`,
          `JWT_REFRESH_SECRET=${'b'.repeat(32)}`,
          `SECRETS_MASTER_KEY=${'c'.repeat(32)}`,
          'API_PORT=4001',
        ].join('\n'),
        'utf8',
      );

      const env = loadEnv({ dotenvPath: envFile, source: { API_PORT: '4999' } });
      expect(env.API_PORT).toBe(4999);
      expect(env.DATABASE_URL).toBe('postgresql://u:p@127.0.0.1:5432/db');

      expect(() => loadEnv({ dotenvPath: join(dir, 'does-not-exist.env') })).toThrow(
        'Environment file not found',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
