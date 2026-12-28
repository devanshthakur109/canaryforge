import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

const CIPHER_ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const HKDF_SALT = Buffer.from('canaryforge:secrets-vault:hkdf-salt:v1', 'utf8');
const WEBHOOK_HKDF_SALT = Buffer.from('canaryforge:webhook-hmac:salt:v1', 'utf8');
const WEBHOOK_HKDF_INFO = Buffer.from('canaryforge:webhook-hmac:signing-key:v1', 'utf8');

/**
 * Resolves the webhook HMAC signing secret. Uses WEBHOOK_SIGNING_SECRET when explicitly
 * configured, or derives an isolated domain-separated 32-byte HKDF-SHA256 subkey so the
 * raw SECRETS_MASTER_KEY is never reused for outbound webhook signatures.
 */
export function resolveWebhookSigningSecret(env: {
  readonly SECRETS_MASTER_KEY: string;
  readonly WEBHOOK_SIGNING_SECRET?: string | undefined;
}): string {
  if (env.WEBHOOK_SIGNING_SECRET !== undefined && env.WEBHOOK_SIGNING_SECRET.length >= 32) {
    return env.WEBHOOK_SIGNING_SECRET;
  }
  if (env.SECRETS_MASTER_KEY.length < 32) {
    throw new Error('Master vault key must be at least 32 characters long');
  }
  const derived = hkdfSync(
    'sha256',
    Buffer.from(env.SECRETS_MASTER_KEY, 'utf8'),
    WEBHOOK_HKDF_SALT,
    WEBHOOK_HKDF_INFO,
    KEY_BYTES,
  );
  return Buffer.from(derived).toString('hex');
}

export interface SecretAadContext {
  readonly projectId: string;
  readonly key: string;
  readonly keyVersion: number;
}

export interface EncryptedSecretPayload {
  readonly ciphertext: string;
  readonly iv: string;
  readonly authTag: string;
  readonly keyVersion: number;
}

export class SecretDecryptionError extends Error {
  public constructor(message = 'Failed to decrypt secret payload') {
    super(message);
    this.name = 'SecretDecryptionError';
  }
}

function assertValidKeyVersion(keyVersion: number): void {
  if (!Number.isInteger(keyVersion) || keyVersion < 1) {
    throw new SecretDecryptionError('Invalid secret key version');
  }
}

function deriveVaultKey(masterKey: string, keyVersion: number): Buffer {
  if (masterKey.length < 32) {
    throw new Error('Master vault key must be at least 32 characters long');
  }
  assertValidKeyVersion(keyVersion);
  const info = Buffer.from(
    `canaryforge:secrets-vault:aes-256-gcm:key-version:${String(keyVersion)}`,
    'utf8',
  );
  const derived = hkdfSync('sha256', Buffer.from(masterKey, 'utf8'), HKDF_SALT, info, KEY_BYTES);
  return Buffer.from(derived);
}

function buildSecretAad(context: SecretAadContext): Buffer {
  return Buffer.from(JSON.stringify([context.projectId, context.key, context.keyVersion]), 'utf8');
}

export function encryptSecret(
  plaintext: string,
  masterKey: string,
  context: SecretAadContext,
): EncryptedSecretPayload {
  const key = deriveVaultKey(masterKey, context.keyVersion);
  try {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(CIPHER_ALGORITHM, key, iv, { authTagLength: AUTH_TAG_BYTES });
    cipher.setAAD(buildSecretAad(context));

    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return {
      ciphertext: ciphertext.toString('base64'),
      iv: iv.toString('base64'),
      authTag: authTag.toString('base64'),
      keyVersion: context.keyVersion,
    };
  } finally {
    key.fill(0);
  }
}

export function decryptSecret(
  payload: EncryptedSecretPayload,
  masterKey: string,
  context: Omit<SecretAadContext, 'keyVersion'>,
): string {
  assertValidKeyVersion(payload.keyVersion);

  const iv = Buffer.from(payload.iv, 'base64');
  const authTag = Buffer.from(payload.authTag, 'base64');
  const ciphertext = Buffer.from(payload.ciphertext, 'base64');

  if (iv.length !== IV_BYTES || authTag.length !== AUTH_TAG_BYTES) {
    throw new SecretDecryptionError('Malformed encrypted secret envelope');
  }

  const key = deriveVaultKey(masterKey, payload.keyVersion);
  try {
    const decipher = createDecipheriv(CIPHER_ALGORITHM, key, iv, {
      authTagLength: AUTH_TAG_BYTES,
    });
    decipher.setAAD(
      buildSecretAad({
        projectId: context.projectId,
        key: context.key,
        keyVersion: payload.keyVersion,
      }),
    );
    decipher.setAuthTag(authTag);

    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString('utf8');
  } catch {
    throw new SecretDecryptionError('Secret authentication failed or vault key mismatch');
  } finally {
    key.fill(0);
  }
}
