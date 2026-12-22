/**
 * Header rules for http jobs. Mirrors server/src/delivery/headers.ts (userHeadersSchema):
 * keep the two in step. The server stays the authority; this only gives inline feedback early.
 */

export const MAX_HEADERS = 50;
export const MAX_HEADER_NAME_LENGTH = 256;
export const MAX_HEADER_VALUE_BYTES = 8 * 1024;

const FORBIDDEN_NAMES = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'upgrade', 'te']);
const FORBIDDEN_PREFIXES = ['proxy-', 'relay-'];
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// Everything but HTAB (same class as the server).
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x08\x0a-\x1f\x7f]/;

/** Names Relay sets itself or that would break framing (case-insensitive). */
export function isReservedHeader(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return FORBIDDEN_NAMES.has(lower) || FORBIDDEN_PREFIXES.some((p) => lower.startsWith(p));
}

/** An inline message for a header name, or null when it is fine. */
export function headerNameError(name: string): string | null {
  const n = name.trim();
  if (n === '') return 'Enter a header name.';
  if (n.length > MAX_HEADER_NAME_LENGTH) return `Header names can be at most ${MAX_HEADER_NAME_LENGTH} characters.`;
  if (!TOKEN.test(n)) return 'Use only letters, digits and these symbols: ! # $ % & \' * + - . ^ _ ` | ~';
  if (isReservedHeader(n)) return 'Relay sets this header itself';
  return null;
}

/** An inline message for a header value, or null when it is fine. */
export function headerValueError(value: string): string | null {
  if (CONTROL_CHARS.test(value)) return 'Values cannot contain line breaks or control characters.';
  if (new TextEncoder().encode(value).length > MAX_HEADER_VALUE_BYTES) return 'Values can be at most 8 KB.';
  return null;
}
