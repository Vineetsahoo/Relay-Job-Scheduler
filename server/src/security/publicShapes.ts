/**
 * Explicit response allowlists for /api (spec S1).
 *
 * Every mapper here builds its result by naming each field it returns. It never
 * spreads or deletes from the stored document, so a secret-bearing field added to a
 * collection later (api_key_hash, signing_secret, password_hash, ...) stays out of
 * responses until someone deliberately adds it here. `signing_secret_set` and
 * `api_key_prefix` tell the dashboard what exists without revealing it.
 */

type Doc = Record<string, any>;

export interface PublicProject {
  id: string;
  organization_id: string;
  name: string;
  api_key_prefix: string | null;
  signing_secret_set: boolean;
  created_at: Date;
}

export function toPublicProject(p: Doc): PublicProject {
  return {
    id: p.id,
    organization_id: p.organization_id,
    name: p.name,
    api_key_prefix: typeof p.api_key_prefix === 'string' && typeof p.api_key_hash === 'string' ? p.api_key_prefix : null,
    signing_secret_set: typeof p.signing_secret === 'string' && p.signing_secret !== '',
    created_at: p.created_at,
  };
}

export function toPublicOrganization(o: Doc, role: string | undefined) {
  return { id: o.id, name: o.name, role, created_at: o.created_at };
}

export function toPublicWorker(w: Doc, isStale: boolean) {
  return {
    id: w.id,
    name: w.name,
    hostname: w.hostname,
    status: w.status,
    concurrency: w.concurrency,
    active_job_count: w.active_job_count,
    started_at: w.started_at,
    last_heartbeat_at: w.last_heartbeat_at,
    is_stale: isStale,
  };
}

export function toPublicHeartbeat(h: Doc) {
  return { id: h.id, worker_id: h.worker_id, active_jobs: h.active_jobs, created_at: h.created_at };
}

export function toPublicUser(u: Doc) {
  return { id: u.id, name: u.name, email: u.email, created_at: u.created_at };
}
