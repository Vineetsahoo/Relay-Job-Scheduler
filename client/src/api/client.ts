// Dev server: the API on :4000. Production build: same origin (nginx proxies /api and /v1), so no
// rebuild per environment. VITE_API_URL overrides both.
export const API_URL: string =
  import.meta.env.VITE_API_URL ?? (import.meta.env.DEV ? 'http://localhost:4000' : '');
/** Absolute base for snippets shown to the user (API_URL may be empty = same origin). */
export const PUBLIC_API_URL: string = API_URL || window.location.origin;

function getToken(): string | null {
  return localStorage.getItem('token');
}

export function setToken(token: string | null) {
  if (token) localStorage.setItem('token', token);
  else localStorage.removeItem('token');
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
  const token = getToken();
  const res = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
  });

  if (res.status === 204) return null;

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const message = body?.error || `Request failed with status ${res.status}`;
    const details: FieldIssue[] = Array.isArray(body?.details) ? body.details : [];
    throw new ApiRequestError(res.status, message, details);
  }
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
