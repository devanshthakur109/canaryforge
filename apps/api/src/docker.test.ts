import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { AppError } from './errors/app-error.js';
import {
  UNIX_DOCKER_SOCKET,
  WINDOWS_DOCKER_PIPE,
  getDockerClient,
  getDockerEngineInfo,
  mapDockerError,
  pingDocker,
  resetDockerClientForTests,
  resolveDockerConnectionOptions,
} from './docker/client.js';
import {
  CANARYFORGE_MANAGED_LABEL,
  CANARYFORGE_PROJECT_LABEL,
  ensureProjectNetwork,
  getProjectNetwork,
  getProjectNetworkName,
  listManagedNetworks,
  removeProjectNetwork,
} from './docker/network.js';

describe('Docker connection resolver & error mapping (unit)', () => {
  it('auto-detects named pipe on win32 and Unix socket on linux/darwin/WSL', () => {
    expect(resolveDockerConnectionOptions({}, 'win32')).toEqual({
      socketPath: WINDOWS_DOCKER_PIPE,
    });
    expect(resolveDockerConnectionOptions({}, 'linux')).toEqual({
      socketPath: UNIX_DOCKER_SOCKET,
    });
    expect(resolveDockerConnectionOptions({}, 'darwin')).toEqual({
      socketPath: UNIX_DOCKER_SOCKET,
    });
  });

  it('respects explicit DOCKER_HOST across npipe, unix, tcp, http, and https schemes', () => {
    expect(
      resolveDockerConnectionOptions({ DOCKER_HOST: 'npipe:////./pipe/docker_engine' }, 'win32'),
    ).toEqual({ socketPath: '//./pipe/docker_engine' });

    expect(
      resolveDockerConnectionOptions({ DOCKER_HOST: 'npipe://./pipe/docker_engine' }, 'win32'),
    ).toEqual({ socketPath: '//./pipe/docker_engine' });

    expect(
      resolveDockerConnectionOptions({ DOCKER_HOST: 'unix:///var/run/custom.sock' }, 'linux'),
    ).toEqual({ socketPath: '/var/run/custom.sock' });

    expect(
      resolveDockerConnectionOptions({ DOCKER_HOST: 'tcp://127.0.0.1:2375' }, 'linux'),
    ).toEqual({ protocol: 'http', host: '127.0.0.1', port: 2375 });

    expect(resolveDockerConnectionOptions({ DOCKER_HOST: 'http://docker.local:2376' })).toEqual({
      protocol: 'http',
      host: 'docker.local',
      port: 2376,
    });

    expect(resolveDockerConnectionOptions({ DOCKER_HOST: 'https://docker.local' })).toEqual({
      protocol: 'https',
      host: 'docker.local',
      port: 443,
    });

    expect(
      resolveDockerConnectionOptions({ DOCKER_SOCKET_PATH: '/custom/docker.sock' }, 'linux'),
    ).toEqual({ socketPath: '/custom/docker.sock' });

    expect(() =>
      resolveDockerConnectionOptions({ DOCKER_HOST: 'ftp://127.0.0.1:21' }, 'linux'),
    ).toThrow(AppError);
    expect(() => resolveDockerConnectionOptions({ DOCKER_HOST: 'unix://' }, 'linux')).toThrow(
      AppError,
    );
  });

  it('maps Dockerode HTTP status codes and connection errors into structured AppError', () => {
    const err404 = mapDockerError({ statusCode: 404, json: { message: 'no such network' } });
    expect(err404.statusCode).toBe(404);
    expect(err404.code).toBe('NOT_FOUND');

    const err409 = mapDockerError({ statusCode: 409, json: { message: 'already exists' } });
    expect(err409.statusCode).toBe(409);
    expect(err409.code).toBe('CONFLICT');

    const errConn = mapDockerError({ code: 'ENOENT', message: 'connect ENOENT' });
    expect(errConn.statusCode).toBe(503);
    expect(errConn.code).toBe('DOCKER_ERROR');

    const err500 = mapDockerError({ statusCode: 500, message: 'engine exploded' });
    expect(err500.statusCode).toBe(502);
    expect(err500.code).toBe('DOCKER_ERROR');
  });
});

describe('Docker Desktop live integration & isolated bridge network manager', () => {
  const testSlug = `cf-net-test-${randomUUID().slice(0, 8)}`;

  afterAll(async () => {
    await removeProjectNetwork(testSlug).catch(() => undefined);
    resetDockerClientForTests();
  });

  it('pings local Docker daemon and retrieves engine metadata', async () => {
    const client = getDockerClient();
    const ping = await pingDocker(5_000, client);
    expect(ping.reachable).toBe(true);
    expect(ping.latencyMs).toBeGreaterThanOrEqual(0);

    const info = await getDockerEngineInfo(5_000, client);
    expect(info.serverVersion.length).toBeGreaterThan(0);
    expect(info.osType.length).toBeGreaterThan(0);
    expect(info.architecture.length).toBeGreaterThan(0);
    expect(info.containersRunning).toBeGreaterThanOrEqual(0);
  });

  it('idempotently creates, inspects, lists, and removes an isolated bridge network', async () => {
    const expectedName = getProjectNetworkName(testSlug);
    expect(expectedName).toBe(`canaryforge-net-${testSlug}`);

    const first = await ensureProjectNetwork(testSlug);
    expect(first.name).toBe(expectedName);
    expect(first.driver).toBe('bridge');
    expect(first.labels[CANARYFORGE_MANAGED_LABEL]).toBe('true');
    expect(first.labels[CANARYFORGE_PROJECT_LABEL]).toBe(testSlug);

    const second = await ensureProjectNetwork(testSlug);
    expect(second.id).toBe(first.id);

    const managed = await listManagedNetworks();
    expect(managed.some((net) => net.id === first.id && net.name === expectedName)).toBe(true);

    const inspected = await getProjectNetwork(testSlug);
    expect(inspected?.id).toBe(first.id);

    const removedFirst = await removeProjectNetwork(testSlug);
    expect(removedFirst).toEqual({ removed: true, name: expectedName });

    const removedSecond = await removeProjectNetwork(testSlug);
    expect(removedSecond).toEqual({ removed: false, name: expectedName });

    expect(await getProjectNetwork(testSlug)).toBeNull();
  });
});
