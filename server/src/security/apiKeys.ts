import { createHash, randomBytes } from 'crypto';
import { Db } from 'mongodb';
import { decryptString, encryptString } from './crypto';

/**
 * Project credentials: API keys and webhook signing secrets (spec S1, S4, S6).
 *
 * Invariants: (1) An API key is shown exactly once, when it is generated. Only
 * sha256(key) hex and the 12-character display prefix are stored, so a database
 * read can never reveal a usable key. Keys carry 256 random bits, so a plain
 * unsalted hash is enough. (2) A signing secret must be recoverable (Relay signs
 * with it), so it is stored AES-256-GCM encrypted in `signing_secret`. A rotation
 * moves the old value to `signing_secret_prev`, valid for 24 h, and
 * getSigningSecrets returns both during the overlap so receivers can switch
 * without downtime. (3) Decryption failures are SigningSecretError, which delivery
 * treats as non-retryable: retrying cannot fix a wrong key or a corrupt blob.
 * Plaintext secrets and keys are never logged or put in error messages.
 */

export const API_KEY_PREFIX = 'rk_live_';
export const API_KEY_DISPLAY_PREFIX_LENGTH = 12;
export const SIGNING_SECRET_OVERLAP_MS = 24 * 60 * 60 * 1000;

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
// 62^43 > 2^256, so 43 digits always hold 32 random bytes.
const BASE62_LENGTH = 43;

function toBase62(bytes: Buffer): string {
  let n = BigInt('0x' + bytes.toString('hex'));
  let out = '';
  while (n > 0n) {
    out = BASE62[Number(n % 62n)] + out;
    n /= 62n;
  }
  return out.padStart(BASE62_LENGTH, '0');
}

export function hashApiKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/** `rk_live_` + 32 random bytes in base62. The caller must show `key` once and store only `hash` and `prefix`. */
export function generateApiKey(): { key: string; hash: string; prefix: string } {
  const key = API_KEY_PREFIX + toBase62(randomBytes(32));
  return { key, hash: hashApiKey(key), prefix: key.slice(0, API_KEY_DISPLAY_PREFIX_LENGTH) };
}

/** A fresh webhook signing secret (256 random bits). Encrypt it before storing. */
export function generateSigningSecret(): string {
  return 'whsec_' + randomBytes(32).toString('base64url');
}

export class SigningSecretError extends Error {
  constructor() {
    super('Stored signing secret could not be decrypted');
    this.name = 'SigningSecretError';
  }
}

function decryptSecret(blob: unknown): string | undefined {
  if (typeof blob !== 'string' || blob === '') return undefined;
  try {
    return decryptString(blob);
  } catch {
    // Say nothing about the blob: decrypt errors must not echo stored content.
    throw new SigningSecretError();
  }
}

/**
 * The secrets a delivery must sign with: the current one first, then the previous one while its
 * 24 h overlap has not expired. Empty when the project has none (the caller dead-letters the job).
 */
export async function getSigningSecrets(db: Db, projectId: string, now: Date = new Date()): Promise<string[]> {
  const project = await db
    .collection('projects')
    .findOne(
      { id: projectId },
      { projection: { signing_secret: 1, signing_secret_prev: 1, signing_secret_prev_expires_at: 1 } }
    );
  if (!project) return [];
  const out: string[] = [];
  const current = decryptSecret(project.signing_secret);
  if (current !== undefined) out.push(current);
  const expires = project.signing_secret_prev_expires_at;
  if (expires instanceof Date && expires.getTime() > now.getTime()) {
    const prev = decryptSecret(project.signing_secret_prev);
    if (prev !== undefined) out.push(prev);
  }
  return out;
}

/** A new encrypted signing secret for storage, with the plaintext to show once. */
export function newEncryptedSigningSecret(key?: Buffer): { secret: string; encrypted: string } {
  const secret = generateSigningSecret();
  return { secret, encrypted: key ? encryptString(secret, key) : encryptString(secret) };
}
