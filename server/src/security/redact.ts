/**
 * Secret-looking header values never leave the server (spec S7).
 *
 * Header values users supply for http jobs may carry credentials. Whenever
 * headers are returned by the API or written to logs, any header whose name
 * contains auth, token, key, secret, cookie, password, signature, session,
 * credential, bearer or jwt (case-insensitive) has its value
 * replaced with a fixed mask. The mask is constant, so it leaks neither the
 * value nor its length. The input is never mutated and names are preserved.
 */

const SENSITIVE_NAME = /auth|token|key|secret|cookie|password|signature|session|credential|bearer|jwt/i;
const MASK = '••••';

export function redactHeaders(h: Record<string, string>): Record<string, string> {
  // fromEntries defines own properties, so a header named __proto__ stays data.
  return Object.fromEntries(Object.entries(h).map(([name, value]) => [name, SENSITIVE_NAME.test(name) ? MASK : value]));
}
