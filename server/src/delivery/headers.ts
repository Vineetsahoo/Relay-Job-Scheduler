import { z } from 'zod';

/**
 * User-supplied headers cannot break or spoof a delivery (spec S9).
 *
 * Header names must be valid HTTP tokens (at most 256 characters, no case-insensitive
 * duplicates) and values may not contain CR, LF, NUL or any other control
 * character except HTAB, which closes header injection. Names that control framing or the connection
 * (host, content-length, transfer-encoding, connection, upgrade, te), proxy
 * hop headers (`proxy-*`) and Relay's own (`relay-*`, which includes the
 * signature) are rejected case-insensitively, as is the empty name. The count
 * and value size are capped. mergeHeaders lets Relay's headers win and
 * dedupes case-insensitively, so a user's `content-type` never rides along
 * beside Relay's `Content-Type`.
 */

const MAX_HEADERS = 50;
const MAX_VALUE_BYTES = 8 * 1024;
const MAX_NAME_LENGTH = 256;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x08\x0a-\x1f\x7f]/; // everything but HTAB
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN_NAMES = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'upgrade', 'te']);
const FORBIDDEN_PREFIXES = ['proxy-', 'relay-'];

function isForbiddenName(name: string): boolean {
  const lower = name.toLowerCase();
  return FORBIDDEN_NAMES.has(lower) || FORBIDDEN_PREFIXES.some((p) => lower.startsWith(p));
}

export const userHeadersSchema = z
  .record(
    z
      .string()
      .max(MAX_NAME_LENGTH, `header name exceeds ${MAX_NAME_LENGTH} characters`)
      .regex(TOKEN, 'invalid header name').refine((n) => !isForbiddenName(n), 'header name is reserved'),
    z
      .string()
      .refine((v) => !CONTROL_CHARS.test(v), 'header value must not contain control characters')
      .refine((v) => Buffer.byteLength(v) <= MAX_VALUE_BYTES, `header value exceeds ${MAX_VALUE_BYTES} bytes`),
  )
  .refine((h) => Object.keys(h).length <= MAX_HEADERS, `at most ${MAX_HEADERS} headers`)
  .refine((h) => new Set(Object.keys(h).map((n) => n.toLowerCase())).size === Object.keys(h).length, 'duplicate header name');

export function mergeHeaders(user: Record<string, string>, relay: Record<string, string>): Record<string, string> {
  const merged = new Map<string, [name: string, value: string]>();
  for (const source of [user, relay]) {
    for (const [name, value] of Object.entries(source)) merged.set(name.toLowerCase(), [name, value]);
  }
  // fromEntries defines own properties, so a header named __proto__ stays data.
  return Object.fromEntries(merged.values());
}
