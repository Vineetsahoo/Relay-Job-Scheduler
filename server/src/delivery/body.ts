/**
 * Bounded reading of untrusted response bodies (spec R4).
 *
 * A receiver can stream forever, so memory use must not depend on what it
 * sends. readCapped pulls chunks only until maxBytes are held, then cancels the
 * stream, which makes undici close that connection instead of draining it. The
 * cap is in bytes, not characters; a multi-byte character cut by the cap is
 * dropped rather than decoded to U+FFFD. truncated is true only when at least
 * one byte beyond the cap existed. parseRetryAfter turns a Retry-After header
 * (delta-seconds or HTTP date) into whole seconds, or undefined when it is
 * absent, malformed, negative or already in the past.
 */

export async function readCapped(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes = 4096,
): Promise<{ text: string; truncated: boolean }> {
  if (!stream) return { text: '', truncated: false };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let held = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const room = maxBytes - held;
      if (value.byteLength > room) {
        if (room > 0) chunks.push(value.subarray(0, room));
        held = maxBytes;
        truncated = true;
        break;
      }
      chunks.push(value);
      held += value.byteLength;
    }
  } finally {
    // Cancelling after a full read is a no-op; after a cap it closes the connection.
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  let buf = Buffer.concat(chunks);
  if (truncated) {
    // Drop a trailing partial UTF-8 sequence: back up to the last lead byte and
    // cut there when its sequence is incomplete.
    let i = buf.length - 1;
    while (i >= 0 && i > buf.length - 4 && (buf[i] & 0xc0) === 0x80) i--;
    if (i >= 0 && buf[i] >= 0xc0) {
      const need = buf[i] >= 0xf0 ? 4 : buf[i] >= 0xe0 ? 3 : 2;
      if (buf.length - i < need) buf = buf.subarray(0, i);
    }
  }
  return { text: buf.toString('utf8'), truncated };
}

export function parseRetryAfter(value: string | null, now: Date = new Date()): number | undefined {
  if (value === null) return undefined;
  const v = value.trim();
  if (v === '') return undefined;
  if (/^\d+$/.test(v)) return Number(v);
  if (v.startsWith('-')) return undefined;
  const t = Date.parse(v);
  if (Number.isNaN(t)) return undefined;
  const secs = (t - now.getTime()) / 1000;
  return secs >= 0 ? secs : undefined;
}
