import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseDotEnv, parseEnv, type AppEnv } from './env.js';

export interface LoadEnvOptions {
  readonly source?: Readonly<Record<string, string | undefined>>;
  readonly dotenvPath?: string;
}

export function loadEnv(options: LoadEnvOptions = {}): AppEnv {
  const source = options.source ?? process.env;
  const candidatePath =
    options.dotenvPath !== undefined ? resolve(options.dotenvPath) : resolve(process.cwd(), '.env');

  let fileValues: Record<string, string> = {};
  if (existsSync(candidatePath)) {
    const content = readFileSync(candidatePath, 'utf8');
    fileValues = parseDotEnv(content);
  } else if (options.dotenvPath !== undefined) {
    throw new Error(`Environment file not found: ${candidatePath}`);
  }

  const merged: Record<string, string | undefined> = { ...fileValues };
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }

  return parseEnv(merged);
}
