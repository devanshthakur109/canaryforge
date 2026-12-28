import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const HASH_PREFIX = 'scrypt';
const SALT_BYTES = 16;
const KEY_LENGTH = 64;
const SCRYPT_OPTIONS = { N: 16_384, r: 8, p: 1 } as const;

// Valid pre-derived dummy hash used to equalize login latency when an email is unknown.
const DUMMY_SALT = '00000000000000000000000000000000';
const DUMMY_KEY_HEX = '00'.repeat(KEY_LENGTH);
export const DUMMY_PASSWORD_HASH = `${HASH_PREFIX}$${DUMMY_SALT}$${DUMMY_KEY_HEX}`;

function deriveScrypt(password: string, salt: string): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, KEY_LENGTH, SCRYPT_OPTIONS, (error, derivedKey) => {
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(derivedKey);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES).toString('hex');
  const derivedKey = await deriveScrypt(password, salt);
  return `${HASH_PREFIX}$${salt}$${derivedKey.toString('hex')}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 3) {
    return false;
  }

  const [prefix, salt, keyHex] = parts;
  if (prefix !== HASH_PREFIX || salt === undefined || keyHex === undefined) {
    return false;
  }

  if (!/^[0-9a-f]+$/i.test(salt) || !/^[0-9a-f]+$/i.test(keyHex) || keyHex.length % 2 !== 0) {
    return false;
  }

  const expectedKey = Buffer.from(keyHex, 'hex');
  if (expectedKey.length !== KEY_LENGTH) {
    return false;
  }

  const actualKey = await deriveScrypt(password, salt);
  if (actualKey.length !== expectedKey.length) {
    return false;
  }

  return timingSafeEqual(actualKey, expectedKey);
}
