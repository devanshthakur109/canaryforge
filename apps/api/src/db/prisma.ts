import { PrismaClient, type Prisma } from '@prisma/client';

export {
  AuditAction,
  CanaryState,
  IncidentSeverity,
  IncidentStatus,
  IncidentTriggerReason,
  Prisma,
  PrismaClient,
  ProjectStatus,
  ReleaseStatus,
  ReleaseTrack,
  TrafficRuleMode,
  UserRole,
} from '@prisma/client';

export interface PrismaClientOptions {
  readonly databaseUrl?: string;
  readonly logQueries?: boolean;
}

export interface DatabaseHealthResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly error?: string;
}

interface GlobalWithPrisma {
  __canaryforgePrismaClient__?: PrismaClient;
}

function createPrismaClient(options: PrismaClientOptions = {}): PrismaClient {
  const clientOptions: Prisma.PrismaClientOptions = {
    log: options.logQueries === true ? ['query', 'warn', 'error'] : ['warn', 'error'],
  };

  if (options.databaseUrl !== undefined) {
    clientOptions.datasources = {
      db: { url: options.databaseUrl },
    };
  }

  return new PrismaClient(clientOptions);
}

export function getPrismaClient(options: PrismaClientOptions = {}): PrismaClient {
  const globalStore = globalThis as GlobalWithPrisma;
  const existing = globalStore.__canaryforgePrismaClient__;
  if (existing !== undefined) {
    return existing;
  }

  const client = createPrismaClient(options);
  globalStore.__canaryforgePrismaClient__ = client;
  return client;
}

export async function connectDatabase(client: PrismaClient = getPrismaClient()): Promise<void> {
  await client.$connect();
  await client.$queryRaw`SELECT 1`;
}

export async function disconnectDatabase(client?: PrismaClient): Promise<void> {
  const globalStore = globalThis as GlobalWithPrisma;
  const target = client ?? globalStore.__canaryforgePrismaClient__;
  if (target === undefined) {
    return;
  }

  await target.$disconnect();
  if (globalStore.__canaryforgePrismaClient__ === target) {
    delete globalStore.__canaryforgePrismaClient__;
  }
}

export async function checkDatabaseHealth(
  client: PrismaClient = getPrismaClient(),
): Promise<DatabaseHealthResult> {
  const startedAt = performance.now();
  try {
    await client.$queryRaw`SELECT 1`;
    return {
      ok: true,
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
    };
  } catch (error: unknown) {
    return {
      ok: false,
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
      error: error instanceof Error ? error.message : 'Unknown database health error',
    };
  }
}
