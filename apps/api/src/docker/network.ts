import { slugSchema } from '@canaryforge/shared';
import type Docker from 'dockerode';
import { AppError } from '../errors/app-error.js';
import { getDockerClient, mapDockerError, withDockerTimeout } from './client.js';

export const CANARYFORGE_MANAGED_LABEL = 'canaryforge.managed';
export const CANARYFORGE_PROJECT_LABEL = 'canaryforge.project';
export const NETWORK_NAME_PREFIX = 'canaryforge-net-';
const DEFAULT_NETWORK_TIMEOUT_MS = 5_000;

export interface ManagedNetworkInfo {
  readonly id: string;
  readonly name: string;
  readonly driver: string;
  readonly labels: Readonly<Record<string, string>>;
}

export interface RemoveNetworkResult {
  readonly removed: boolean;
  readonly name: string;
}

export function getProjectNetworkName(projectSlug: string): string {
  const validSlug = slugSchema.parse(projectSlug);
  return `${NETWORK_NAME_PREFIX}${validSlug}`;
}

function toManagedNetworkInfo(raw: Docker.NetworkInspectInfo): ManagedNetworkInfo {
  return {
    id: raw.Id,
    name: raw.Name,
    driver: raw.Driver,
    labels: raw.Labels ?? {},
  };
}

function getHttpStatusCode(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null) {
    const value = (error as Record<string, unknown>)['statusCode'];
    if (typeof value === 'number') {
      return value;
    }
  }
  return undefined;
}

export async function getProjectNetwork(
  projectSlug: string,
  client: Docker = getDockerClient(),
): Promise<ManagedNetworkInfo | null> {
  const name = getProjectNetworkName(projectSlug);
  try {
    const inspected = await withDockerTimeout(
      client.getNetwork(name).inspect(),
      DEFAULT_NETWORK_TIMEOUT_MS,
      'network inspect',
    );
    return toManagedNetworkInfo(inspected);
  } catch (error: unknown) {
    if (getHttpStatusCode(error) === 404) {
      return null;
    }
    throw mapDockerError(error, `Failed to inspect network "${name}"`);
  }
}

export async function ensureProjectNetwork(
  projectSlug: string,
  client: Docker = getDockerClient(),
): Promise<ManagedNetworkInfo> {
  const validSlug = slugSchema.parse(projectSlug);
  const name = `${NETWORK_NAME_PREFIX}${validSlug}`;

  const existing = await getProjectNetwork(validSlug, client);
  if (existing !== null) {
    return existing;
  }

  try {
    await withDockerTimeout(
      client.createNetwork({
        Name: name,
        Driver: 'bridge',
        CheckDuplicate: true,
        Labels: {
          [CANARYFORGE_MANAGED_LABEL]: 'true',
          [CANARYFORGE_PROJECT_LABEL]: validSlug,
        },
      }),
      DEFAULT_NETWORK_TIMEOUT_MS,
      'network create',
    );
  } catch (error: unknown) {
    if (getHttpStatusCode(error) === 409) {
      const raced = await getProjectNetwork(validSlug, client);
      if (raced !== null) {
        return raced;
      }
    }
    throw mapDockerError(error, `Failed to create isolated network "${name}"`);
  }

  const created = await getProjectNetwork(validSlug, client);
  if (created === null) {
    throw new AppError({
      statusCode: 500,
      code: 'DOCKER_ERROR',
      message: `Network "${name}" was created but could not be inspected`,
    });
  }
  return created;
}

export async function listManagedNetworks(
  client: Docker = getDockerClient(),
): Promise<ManagedNetworkInfo[]> {
  try {
    const networks = await withDockerTimeout(
      client.listNetworks({
        filters: {
          label: [`${CANARYFORGE_MANAGED_LABEL}=true`],
        },
      }),
      DEFAULT_NETWORK_TIMEOUT_MS,
      'network list',
    );
    return networks.map(toManagedNetworkInfo);
  } catch (error: unknown) {
    throw mapDockerError(error, 'Failed to list managed Docker networks');
  }
}

export async function removeProjectNetwork(
  projectSlug: string,
  client: Docker = getDockerClient(),
): Promise<RemoveNetworkResult> {
  const name = getProjectNetworkName(projectSlug);
  try {
    await withDockerTimeout(
      client.getNetwork(name).remove(),
      DEFAULT_NETWORK_TIMEOUT_MS,
      'network remove',
    );
    return { removed: true, name };
  } catch (error: unknown) {
    const status = getHttpStatusCode(error);
    if (status === 404) {
      return { removed: false, name };
    }
    if (status === 409) {
      throw AppError.conflict(
        `Cannot remove network "${name}" while active containers are still attached`,
      );
    }
    throw mapDockerError(error, `Failed to remove network "${name}"`);
  }
}
