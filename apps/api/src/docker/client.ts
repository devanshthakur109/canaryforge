import Docker, { type DockerOptions } from 'dockerode';
import { AppError } from '../errors/app-error.js';

export const WINDOWS_DOCKER_PIPE = '//./pipe/docker_engine';
export const UNIX_DOCKER_SOCKET = '/var/run/docker.sock';
export const DEFAULT_DOCKER_PING_TIMEOUT_MS = 3_000;
export const DEFAULT_DOCKER_INFO_TIMEOUT_MS = 5_000;

export interface DockerConnectionEnv {
  readonly DOCKER_HOST?: string | undefined;
  readonly DOCKER_SOCKET_PATH?: string | undefined;
}

export interface DockerPingResult {
  readonly reachable: true;
  readonly latencyMs: number;
}

export interface DockerEngineInfo {
  readonly serverVersion: string;
  readonly osType: string;
  readonly architecture: string;
  readonly containersRunning: number;
}

const CONNECTION_ERROR_CODES = new Set([
  'ENOENT',
  'ECONNREFUSED',
  'EACCES',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENOTFOUND',
]);

function normalizeWindowsPipe(rawHost: string): string {
  // Handle npipe:////./pipe/docker_engine, npipe://./pipe/docker_engine, or raw //./pipe/...
  const stripped = rawHost.replace(/^npipe:\/\//i, '');
  if (stripped.startsWith('//./pipe/')) {
    return stripped;
  }
  if (stripped.startsWith('./pipe/')) {
    return `//${stripped}`;
  }
  if (stripped.startsWith('/pipe/')) {
    return `//.${stripped}`;
  }
  return stripped.replaceAll('\\', '/');
}

export function resolveDockerConnectionOptions(
  env: DockerConnectionEnv = {},
  platform: NodeJS.Platform = process.platform,
): DockerOptions {
  const dockerHost = env.DOCKER_HOST?.trim();
  if (dockerHost !== undefined && dockerHost.length > 0) {
    if (/^npipe:\/\//i.test(dockerHost)) {
      return { socketPath: normalizeWindowsPipe(dockerHost) };
    }

    if (/^unix:\/\//i.test(dockerHost)) {
      const socketPath = dockerHost.slice('unix://'.length);
      if (socketPath.length === 0) {
        throw new AppError({
          statusCode: 400,
          code: 'CONFIG_INVALID',
          message: 'DOCKER_HOST unix:// URL must specify a socket path',
        });
      }
      return { socketPath };
    }

    let parsed: URL;
    try {
      parsed = new URL(dockerHost);
    } catch {
      throw new AppError({
        statusCode: 400,
        code: 'CONFIG_INVALID',
        message: `Invalid DOCKER_HOST value: ${dockerHost}`,
      });
    }

    if (parsed.protocol === 'tcp:' || parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const protocol = parsed.protocol === 'https:' ? 'https' : 'http';
      const defaultPort = protocol === 'https' ? 443 : parsed.protocol === 'tcp:' ? 2375 : 80;
      const port = parsed.port.length > 0 ? Number.parseInt(parsed.port, 10) : defaultPort;

      if (!parsed.hostname || !Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new AppError({
          statusCode: 400,
          code: 'CONFIG_INVALID',
          message: `DOCKER_HOST must include a valid host and port: ${dockerHost}`,
        });
      }

      return {
        protocol,
        host: parsed.hostname,
        port,
      };
    }

    throw new AppError({
      statusCode: 400,
      code: 'CONFIG_INVALID',
      message: `Unsupported DOCKER_HOST protocol: ${parsed.protocol}`,
    });
  }

  const explicitSocketPath = env.DOCKER_SOCKET_PATH?.trim();
  if (explicitSocketPath !== undefined && explicitSocketPath.length > 0) {
    if (/^npipe:\/\//i.test(explicitSocketPath)) {
      return { socketPath: normalizeWindowsPipe(explicitSocketPath) };
    }
    if (/^unix:\/\//i.test(explicitSocketPath)) {
      return { socketPath: explicitSocketPath.slice('unix://'.length) };
    }
    return { socketPath: explicitSocketPath };
  }

  return {
    socketPath: platform === 'win32' ? WINDOWS_DOCKER_PIPE : UNIX_DOCKER_SOCKET,
  };
}

function readDockerErrorShape(error: unknown): {
  statusCode?: number;
  code?: string;
  message: string;
} {
  if (typeof error !== 'object' || error === null) {
    return { message: typeof error === 'string' ? error : 'Unknown Docker error' };
  }

  const record = error as Record<string, unknown>;
  const json =
    typeof record['json'] === 'object' && record['json'] !== null
      ? (record['json'] as Record<string, unknown>)
      : undefined;

  const statusCode = typeof record['statusCode'] === 'number' ? record['statusCode'] : undefined;
  const code = typeof record['code'] === 'string' ? record['code'] : undefined;
  const jsonMessage = typeof json?.['message'] === 'string' ? json['message'] : undefined;
  const message =
    jsonMessage ??
    (typeof record['message'] === 'string' && record['message'].length > 0
      ? record['message']
      : 'Docker operation failed');

  return {
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(code !== undefined ? { code } : {}),
    message,
  };
}

export function mapDockerError(error: unknown, fallbackMessage?: string): AppError {
  if (error instanceof AppError) {
    return error;
  }

  const shape = readDockerErrorShape(error);
  const message =
    fallbackMessage !== undefined ? `${fallbackMessage}: ${shape.message}` : shape.message;

  if (shape.statusCode === 404) {
    return AppError.notFound(message);
  }
  if (shape.statusCode === 409) {
    return AppError.conflict(message);
  }
  if (shape.statusCode === 400) {
    return AppError.badRequest(message);
  }

  if (shape.code !== undefined && CONNECTION_ERROR_CODES.has(shape.code)) {
    return new AppError({
      statusCode: 503,
      code: 'DOCKER_ERROR',
      message: `Docker daemon is unreachable (${shape.code})`,
      expose: true,
      cause: error,
    });
  }

  return new AppError({
    statusCode: shape.statusCode !== undefined && shape.statusCode >= 500 ? 502 : 500,
    code: 'DOCKER_ERROR',
    message,
    expose: true,
    cause: error,
  });
}

export async function withDockerTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new AppError({
              statusCode: 503,
              code: 'DOCKER_ERROR',
              message: `Docker ${label} timed out after ${String(timeoutMs)}ms`,
              expose: true,
            }),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function createDockerClient(options: DockerOptions): Docker {
  return new Docker(options);
}

interface GlobalWithDocker {
  __canaryforgeDockerClient__?: Docker;
}

export function getDockerClient(
  env: DockerConnectionEnv = {
    DOCKER_HOST: process.env['DOCKER_HOST'],
    DOCKER_SOCKET_PATH: process.env['DOCKER_SOCKET_PATH'],
  },
  platform: NodeJS.Platform = process.platform,
): Docker {
  const globalStore = globalThis as GlobalWithDocker;
  if (globalStore.__canaryforgeDockerClient__ !== undefined) {
    return globalStore.__canaryforgeDockerClient__;
  }

  const client = createDockerClient(resolveDockerConnectionOptions(env, platform));
  globalStore.__canaryforgeDockerClient__ = client;
  return client;
}

export function resetDockerClientForTests(): void {
  const globalStore = globalThis as GlobalWithDocker;
  delete globalStore.__canaryforgeDockerClient__;
}

export async function pingDocker(
  timeoutMs: number = DEFAULT_DOCKER_PING_TIMEOUT_MS,
  client: Docker = getDockerClient(),
): Promise<DockerPingResult> {
  const startedAt = performance.now();
  try {
    await withDockerTimeout(client.ping(), timeoutMs, 'ping');
    return {
      reachable: true,
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
    };
  } catch (error: unknown) {
    throw mapDockerError(error, 'Docker ping failed');
  }
}

export async function getDockerEngineInfo(
  timeoutMs: number = DEFAULT_DOCKER_INFO_TIMEOUT_MS,
  client: Docker = getDockerClient(),
): Promise<DockerEngineInfo> {
  try {
    const info = (await withDockerTimeout(client.info(), timeoutMs, 'info')) as Record<
      string,
      unknown
    >;

    return {
      serverVersion: typeof info['ServerVersion'] === 'string' ? info['ServerVersion'] : 'unknown',
      osType: typeof info['OSType'] === 'string' ? info['OSType'] : 'unknown',
      architecture: typeof info['Architecture'] === 'string' ? info['Architecture'] : 'unknown',
      containersRunning:
        typeof info['ContainersRunning'] === 'number' ? info['ContainersRunning'] : 0,
    };
  } catch (error: unknown) {
    throw mapDockerError(error, 'Failed to read Docker engine info');
  }
}
