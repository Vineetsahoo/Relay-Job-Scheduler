import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Signed delivery (spec S6).
 *
 * Receivers verify that a request came from Relay and was not replayed.
 * The signature is HMAC-SHA256 over `"<ts>.<raw body bytes>"` with the
 * project's secret, sent as `Relay-Signature: v1=<hex>` next to
 * `Relay-Timestamp: <ts>` (unix seconds). During a 24 h secret rotation the
 * header carries one `v1=` entry per active secret and a receiver accepts any.
 * The body is signed as bytes, so nothing is re-encoded. verifySignature is
 * total and fails closed: a missing header, non-string secret, non-string or
 * non-Buffer body, malformed header, odd or wrong-length hex, unknown version,
 * empty secret or non-finite timestamp yields false and never throws, and
 * timingSafeEqual only ever sees buffers of equal length. An empty secret
 * would be forgeable by anyone, so signing with one throws.
 */

const SIG_BYTES = 32;
const HEX = /^(?:[0-9a-fA-F]{2})+$/;

export function signBody(secret: string, ts: number, body: Buffer | string): string {
  if (typeof secret !== 'string' || secret === '') throw new Error('signing secret must be a non-empty string');
  return createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${ts}.`), Buffer.from(body)]))
    .digest('hex');
}

export function buildSignatureHeader(secrets: string[], ts: number, body: Buffer | string): string {
  return secrets.map((s) => `v1=${signBody(s, ts, body)}`).join(',');
}

export function verifySignature(
  header: string,
  secret: string,
  ts: number,
  body: Buffer | string,
  nowSec: number = Date.now() / 1000,
  toleranceSec = 300,
): boolean {
  if (typeof header !== 'string' || typeof secret !== 'string' || secret === '') return false;
  if (typeof body !== 'string' && !Buffer.isBuffer(body)) return false;
  if (typeof ts !== 'number' || typeof nowSec !== 'number' || typeof toleranceSec !== 'number') return false;
  if (!Number.isFinite(ts) || !Number.isFinite(nowSec) || !Number.isFinite(toleranceSec)) return false;
  if (Math.abs(nowSec - ts) > toleranceSec) return false;
  let expected: Buffer;
  try {
    expected = Buffer.from(signBody(secret, ts, body), 'hex');
  } catch {
    return false;
  }
  let matched = false;
  for (const entry of header.split(',')) {
    const eq = entry.indexOf('=');
    if (eq < 0 || entry.slice(0, eq).trim() !== 'v1') continue;
    const hex = entry.slice(eq + 1).trim();
    if (!HEX.test(hex)) continue;
    const got = Buffer.from(hex, 'hex');
    if (got.length !== SIG_BYTES || got.length !== expected.length) continue;
    if (timingSafeEqual(got, expected)) matched = true;
  }
  return matched;
}
