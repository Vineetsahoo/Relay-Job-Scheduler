import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { config } from '../config';

/**
 * Secrets at rest (spec S6).
 *
 * Signing secrets and sensitive header values are stored only as an
 * AES-256-GCM blob `v1:<iv b64>:<tag b64>:<ciphertext b64>`, never as
 * plaintext. Every blob gets a fresh random 12-byte IV, so the same input
 * never encrypts to the same output. GCM authenticates the ciphertext:
 * decryptString throws on a wrong version, malformed or wrongly sized parts, a
 * wrong key, or any tampering, and never returns unauthenticated bytes. The
 * version prefix leaves room to rotate the algorithm. Plaintext and keys never
 * appear in error messages or logs.
 */

const VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function checkKey(key: Buffer): void {
  if (key.length !== KEY_BYTES) throw new Error(`encryption key must be ${KEY_BYTES} bytes`);
}

function fromBase64(part: string, what: string): Buffer {
  if (!BASE64.test(part)) throw new Error(`malformed ${what}`);
  return Buffer.from(part, 'base64');
}

export function encryptString(plain: string, key: Buffer = config.encryptionKey): string {
  checkKey(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [VERSION, iv.toString('base64'), cipher.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
}

export function decryptString(blob: string, key: Buffer = config.encryptionKey): string {
  checkKey(key);
  const parts = blob.split(':');
  if (parts.length !== 4) throw new Error('malformed ciphertext');
  const [version, ivB64, tagB64, ctB64] = parts;
  if (version !== VERSION) throw new Error('unsupported ciphertext version');
  const iv = fromBase64(ivB64, 'iv');
  const tag = fromBase64(tagB64, 'tag');
  const ct = fromBase64(ctB64, 'ciphertext');
  if (iv.length !== IV_BYTES) throw new Error('invalid iv length');
  if (tag.length !== TAG_BYTES) throw new Error('invalid tag length');
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}
