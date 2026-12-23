import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Same scheme as server/src/delivery/signing.ts (kept dependency-free so this image builds alone;
 * server/tests/unit/echoReceiver.test.ts checks the two agree):
 * `Relay-Signature: v1=<hex hmac_sha256(secret, "<ts>.<raw body>")>`, one entry per active secret,
 * comma separated. Any matching entry passes. Compared in constant time; timestamp must be within
 * `toleranceSec` of now (replay protection).
 */
export function verifySignature(
  header: string | undefined,
  secret: string,
  tsHeader: string | undefined,
  body: Buffer,
  nowSec: number = Date.now() / 1000,
  toleranceSec = 300,
): boolean {
  if (!header || !secret || !tsHeader || !/^\d+$/.test(tsHeader)) return false;
  const ts = Number(tsHeader);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > toleranceSec) return false;
  const expected = createHmac('sha256', secret).update(Buffer.concat([Buffer.from(`${ts}.`), body])).digest();
  let ok = false;
  for (const entry of header.split(',')) {
    const [version, hex] = entry.trim().split('=');
    if (version !== 'v1' || !hex || !/^[0-9a-f]{64}$/i.test(hex)) continue;
    if (timingSafeEqual(Buffer.from(hex, 'hex'), expected)) ok = true;
  }
  return ok;
}
