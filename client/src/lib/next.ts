/** Where to go after signing in. Only dashboard paths are accepted, so a link cannot send someone elsewhere. */
export function safeNext(raw: string | null): string {
  return raw && /^\/app(?:[/?][^\\]*)?$/.test(raw) && !raw.includes('//') ? raw : '/app';
}

export function signInPath(from: string): string {
  const next = safeNext(from);
  return next === '/app' ? '/sign-in' : `/sign-in?next=${encodeURIComponent(next)}`;
}
