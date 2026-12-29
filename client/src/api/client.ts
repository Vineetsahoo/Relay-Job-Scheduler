// Dev server: the API on :4000. Production build: same origin (nginx proxies /api and /v1), so no
// rebuild per environment. VITE_API_URL overrides both.
export const API_URL: string =
  import.meta.env.VITE_API_URL ?? (import.meta.env.DEV ? 'http://localhost:4000' : '');
/** Absolute base for snippets shown to the user (API_URL may be empty = same origin). */
export const PUBLIC_API_URL: string = API_URL || window.location.origin;

type Transport = (method: string, path: string, body: any) => Promise<any>;
let transport: Transport | null = null;

/** Answers every call from `t` instead of the network. The sample dashboard uses it; null restores the API. */
export function setTransport(t: Transport | null) {
  transport = t;
}

let signedOut: () => void = () => undefined;
/** Called when the API says the session is over. */
export function onSignedOut(fn: () => void) {
  signedOut = fn;
}

export interface FieldIssue {
  path: string;
  message: string;
}

/** An API failure. `details` carries zod field errors from a 400 `Validation failed` response. */
export class ApiRequestError extends Error {
  status: number;
  details: FieldIssue[];
  constructor(status: number, message: string, details: FieldIssue[] = []) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

async function request(path: string, options: RequestInit = {}) {
  if (transport) {
    return transport(options.method ?? 'GET', path, typeof options.body === 'string' ? JSON.parse(options.body) : undefined);
  }
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      ...options,
      credentials: 'include', // the session cookie
      headers: {
        'Content-Type': 'application/json',
        'X-Relay-Client': 'dashboard', // required by the API on writes that use the cookie (CSRF)
        ...(options.headers || {}),
      },
    });
  } catch {
    throw new ApiRequestError(0, 'Relay’s API did not answer. Check that it is running, then try again.');
  }

  if (res.status === 204) return null;

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/auth/login')) signedOut();
    const wait = Number(res.headers.get('Retry-After'));
    const message =
      res.status === 429 && wait ? `Too many attempts. Try again in ${wait} seconds.` : body?.error || `Request failed with status ${res.status}`;
    const details: FieldIssue[] = Array.isArray(body?.details) ? body.details : [];
    throw new ApiRequestError(res.status, message, details);
  }
  // A static host answers unknown paths with the page itself.
  if (body === null) throw new ApiRequestError(0, 'There is no Relay API at this address.');
  return body;
}

export const api = {
  get: (path: string) => request(path, { method: 'GET' }),
  post: (path: string, data?: any) => request(path, { method: 'POST', body: JSON.stringify(data ?? {}) }),
  patch: (path: string, data?: any) => request(path, { method: 'PATCH', body: JSON.stringify(data ?? {}) }),
  del: (path: string) => request(path, { method: 'DELETE' }),

  /** Owner/admin only. The key is returned once; creating again replaces the previous key. */
  createApiKey: (projectId: string): Promise<{ key: string; prefix: string }> =>
    request(`/api/projects/${projectId}/api-key`, { method: 'POST', body: '{}' }),
  revokeApiKey: (projectId: string): Promise<null> =>
    request(`/api/projects/${projectId}/api-key`, { method: 'DELETE' }),
  /** Owner/admin only. The new secret is returned once; the old one keeps working for 24 hours. */
  rotateSigningSecret: (projectId: string): Promise<{ secret: string }> =>
    request(`/api/projects/${projectId}/signing-secret/rotate`, { method: 'POST', body: '{}' }),
};
