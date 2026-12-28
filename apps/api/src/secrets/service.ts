import type { SecretMetadata } from '@canaryforge/shared';
import type { AuthenticatedUser } from '../auth/guards.js';
import { AuditAction, Prisma, type PrismaClient } from '../db/prisma.js';
import { AppError } from '../errors/app-error.js';
import { SecretDecryptionError, decryptSecret, encryptSecret } from './crypto.js';

export const CURRENT_SECRET_KEY_VERSION = 1;

const FORBIDDEN_SECRET_EXACT_KEYS = new Set([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'LD_DEBUG',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'PATH',
  'HOME',
  'SHELL',
  'IFS',
  'ENV',
  'BASH_ENV',
  'PYTHONPATH',
  'PYTHONSTARTUP',
  'PERL5OPT',
  'RUBYOPT',
  'JAVA_TOOL_OPTIONS',
  'PORT',
]);

const FORBIDDEN_SECRET_PREFIXES = ['DYLD_', 'CANARYFORGE_'] as const;

export function isForbiddenSecretKey(key: string): boolean {
  const normalized = key.trim().toUpperCase();
  if (FORBIDDEN_SECRET_EXACT_KEYS.has(normalized)) {
    return true;
  }
  return FORBIDDEN_SECRET_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function assertAllowedSecretKey(key: string): void {
  if (isForbiddenSecretKey(key)) {
    throw AppError.badRequest(
      `Secret key "${key}" is reserved or forbidden because it can hijack container runtime behavior`,
    );
  }
}

export interface SecretsAuditContext {
  readonly actor: AuthenticatedUser;
  readonly ipAddress: string;
  readonly requestId: string;
}

export interface UpsertSecretInput extends SecretsAuditContext {
  readonly projectId: string;
  readonly key: string;
  readonly value: string;
  readonly description?: string | undefined;
}

export interface UpdateSecretInput extends SecretsAuditContext {
  readonly projectId: string;
  readonly key: string;
  readonly value: string;
  readonly description?: string | null | undefined;
}

export interface DeleteSecretInput extends SecretsAuditContext {
  readonly projectId: string;
  readonly key: string;
}

export interface UpsertSecretResult {
  readonly secret: SecretMetadata;
  readonly created: boolean;
}

interface SecretMetadataRow {
  readonly id: string;
  readonly projectId: string;
  readonly key: string;
  readonly description: string | null;
  readonly version: number;
  readonly createdById: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

const SECRET_METADATA_SELECT = {
  id: true,
  projectId: true,
  key: true,
  description: true,
  version: true,
  createdById: true,
  createdAt: true,
  updatedAt: true,
} as const;

function toSecretMetadata(row: SecretMetadataRow): SecretMetadata {
  return {
    id: row.id,
    projectId: row.projectId,
    key: row.key,
    description: row.description,
    version: row.version,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface SecretsServiceOptions {
  readonly prisma: PrismaClient;
  readonly masterKey: string;
}

export interface SecretsService {
  listSecretsMetadata(projectId: string): Promise<SecretMetadata[]>;
  upsertSecret(input: UpsertSecretInput): Promise<UpsertSecretResult>;
  updateSecretByKey(input: UpdateSecretInput): Promise<SecretMetadata>;
  deleteSecretByKey(input: DeleteSecretInput): Promise<void>;
  getDecryptedSecretsMap(projectId: string): Promise<Record<string, string>>;
}

export function createSecretsService(options: SecretsServiceOptions): SecretsService {
  const { prisma, masterKey } = options;

  async function assertProjectExists(projectId: string): Promise<void> {
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { id: true },
    });
    if (project === null) {
      throw AppError.notFound('Project not found');
    }
  }

  return {
    async listSecretsMetadata(projectId: string): Promise<SecretMetadata[]> {
      await assertProjectExists(projectId);
      const rows = await prisma.secret.findMany({
        where: { projectId },
        orderBy: { key: 'asc' },
        select: SECRET_METADATA_SELECT,
      });
      return rows.map(toSecretMetadata);
    },

    async upsertSecret(input: UpsertSecretInput): Promise<UpsertSecretResult> {
      assertAllowedSecretKey(input.key);
      await assertProjectExists(input.projectId);

      const encrypted = encryptSecret(input.value, masterKey, {
        projectId: input.projectId,
        key: input.key,
        keyVersion: CURRENT_SECRET_KEY_VERSION,
      });

      return prisma.$transaction(async (tx) => {
        const existing = await tx.secret.findUnique({
          where: {
            projectId_key: {
              projectId: input.projectId,
              key: input.key,
            },
          },
          select: { id: true, version: true },
        });

        let saved: SecretMetadataRow;
        let created: boolean;

        if (existing === null) {
          created = true;
          saved = await tx.secret.create({
            data: {
              projectId: input.projectId,
              key: input.key,
              description: input.description ?? null,
              ciphertext: encrypted.ciphertext,
              iv: encrypted.iv,
              authTag: encrypted.authTag,
              keyVersion: encrypted.keyVersion,
              version: 1,
              createdById: input.actor.id,
            },
            select: SECRET_METADATA_SELECT,
          });
        } else {
          created = false;
          saved = await tx.secret.update({
            where: { id: existing.id },
            data: {
              ciphertext: encrypted.ciphertext,
              iv: encrypted.iv,
              authTag: encrypted.authTag,
              keyVersion: encrypted.keyVersion,
              version: { increment: 1 },
              ...(input.description !== undefined ? { description: input.description } : {}),
            },
            select: SECRET_METADATA_SELECT,
          });
        }

        await tx.auditLog.create({
          data: {
            actorId: input.actor.id,
            actorEmail: input.actor.email,
            actorRole: input.actor.role,
            action: created ? AuditAction.SECRET_CREATED : AuditAction.SECRET_UPDATED,
            resourceType: 'secret',
            resourceId: saved.id,
            metadata: {
              projectId: input.projectId,
              key: input.key,
              version: saved.version,
              keyVersion: encrypted.keyVersion,
            },
            ipAddress: input.ipAddress,
            requestId: input.requestId,
          },
        });

        return { secret: toSecretMetadata(saved), created };
      });
    },

    async updateSecretByKey(input: UpdateSecretInput): Promise<SecretMetadata> {
      assertAllowedSecretKey(input.key);
      await assertProjectExists(input.projectId);

      const encrypted = encryptSecret(input.value, masterKey, {
        projectId: input.projectId,
        key: input.key,
        keyVersion: CURRENT_SECRET_KEY_VERSION,
      });

      return prisma.$transaction(async (tx) => {
        const existing = await tx.secret.findUnique({
          where: {
            projectId_key: {
              projectId: input.projectId,
              key: input.key,
            },
          },
          select: { id: true },
        });
        if (existing === null) {
          throw AppError.notFound(`Secret "${input.key}" not found`);
        }

        const updated = await tx.secret.update({
          where: { id: existing.id },
          data: {
            ciphertext: encrypted.ciphertext,
            iv: encrypted.iv,
            authTag: encrypted.authTag,
            keyVersion: encrypted.keyVersion,
            version: { increment: 1 },
            ...(input.description !== undefined ? { description: input.description } : {}),
          },
          select: SECRET_METADATA_SELECT,
        });

        await tx.auditLog.create({
          data: {
            actorId: input.actor.id,
            actorEmail: input.actor.email,
            actorRole: input.actor.role,
            action: AuditAction.SECRET_UPDATED,
            resourceType: 'secret',
            resourceId: updated.id,
            metadata: {
              projectId: input.projectId,
              key: input.key,
              version: updated.version,
              keyVersion: encrypted.keyVersion,
            },
            ipAddress: input.ipAddress,
            requestId: input.requestId,
          },
        });

        return toSecretMetadata(updated);
      });
    },

    async deleteSecretByKey(input: DeleteSecretInput): Promise<void> {
      await assertProjectExists(input.projectId);

      await prisma.$transaction(async (tx) => {
        let deletedId: string;
        try {
          const deleted = await tx.secret.delete({
            where: {
              projectId_key: {
                projectId: input.projectId,
                key: input.key,
              },
            },
            select: { id: true },
          });
          deletedId = deleted.id;
        } catch (error: unknown) {
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
            throw AppError.notFound(`Secret "${input.key}" not found`);
          }
          throw error;
        }

        await tx.auditLog.create({
          data: {
            actorId: input.actor.id,
            actorEmail: input.actor.email,
            actorRole: input.actor.role,
            action: AuditAction.SECRET_DELETED,
            resourceType: 'secret',
            resourceId: deletedId,
            metadata: {
              projectId: input.projectId,
              key: input.key,
            },
            ipAddress: input.ipAddress,
            requestId: input.requestId,
          },
        });
      });
    },

    async getDecryptedSecretsMap(projectId: string): Promise<Record<string, string>> {
      await assertProjectExists(projectId);
      const rows = await prisma.secret.findMany({
        where: { projectId },
        orderBy: { key: 'asc' },
        select: {
          key: true,
          ciphertext: true,
          iv: true,
          authTag: true,
          keyVersion: true,
        },
      });

      const secretsMap: Record<string, string> = {};
      for (const row of rows) {
        try {
          secretsMap[row.key] = decryptSecret(
            {
              ciphertext: row.ciphertext,
              iv: row.iv,
              authTag: row.authTag,
              keyVersion: row.keyVersion,
            },
            masterKey,
            { projectId, key: row.key },
          );
        } catch (error: unknown) {
          if (error instanceof SecretDecryptionError) {
            throw AppError.internal(`Failed to decrypt secret "${row.key}"`, error);
          }
          throw error;
        }
      }
      return secretsMap;
    },
  };
}
