import { decryptString } from './crypto';
import { redactHeaders } from './redact';

/**
 * Explicit response allowlists for /api and /v1 (spec S1, S7).
 *
 * Every mapper here builds its result by naming each field it returns. It never
 * spreads or deletes from the stored document, so a secret-bearing field added to a
 * collection later (api_key_hash, signing_secret, password_hash, ...) stays out of
 * responses until someone deliberately adds it here. `signing_secret_set` and
 * `api_key_prefix` tell the dashboard what exists without revealing it.
 *
 * Job-bearing documents (jobs, dead-letter entries, cron templates) go through
 * toPublicPayload: `payload.headers_enc` is never returned. For an http job it is
 * decrypted only to show the header names, with redactHeaders masking the values of
 * the sensitive ones; any other ciphertext-looking string is replaced. A blob that
 * cannot be decrypted yields no headers at all rather than an error or the blob.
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

const CIPHERTEXT = /^v1:[A-Za-z0-9+/]*={0,2}:[A-Za-z0-9+/]*={0,2}:[A-Za-z0-9+/]*={0,2}$/;
const MASK = '••••';
const MAX_SCRUB_DEPTH = 20;

function isPlainObject(v: unknown): v is Doc {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Copies `v`, replacing any string shaped like an encryptString blob. */
function scrubCiphertext(v: unknown, depth = 0): any {
  if (typeof v === 'string') return CIPHERTEXT.test(v) ? '[encrypted]' : v;
  if (depth >= MAX_SCRUB_DEPTH) return '[truncated]';
  if (Array.isArray(v)) return v.map((x) => scrubCiphertext(x, depth + 1));
  if (isPlainObject(v)) {
    // fromEntries defines own properties, so a key named __proto__ stays data.
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubCiphertext(x, depth + 1)]));
  }
  return v;
}

/** Headers that a pre-v2 row (or the legacy http_request type) kept in plaintext: names stay, values are masked or redacted. */
function redactPlainHeaders(h: Doc): Record<string, string> {
  const strings = Object.values(h).every((x) => typeof x === 'string');
  if (strings) return redactHeaders(h as Record<string, string>);
  return Object.fromEntries(Object.keys(h).map((k) => [k, MASK]));
}

function decryptedHeaders(enc: unknown): Record<string, string> | undefined {
  if (typeof enc !== 'string') return undefined;
  try {
    const parsed = JSON.parse(decryptString(enc));
    if (isPlainObject(parsed) && Object.values(parsed).every((x) => typeof x === 'string')) {
      return redactHeaders(parsed as Record<string, string>);
    }
  } catch {
    // Say nothing about the blob.
  }
  return undefined;
}

/** A job or template payload that is safe to return: no `headers_enc`, header values redacted. */
export function toPublicPayload(payload: unknown): unknown {
  if (!isPlainObject(payload)) return scrubCiphertext(payload);
  const { headers_enc, headers, ...rest } = payload;
  const out = scrubCiphertext(rest) as Doc;
  const fromPlain = isPlainObject(headers) ? redactPlainHeaders(headers) : undefined;
  const fromEnc = decryptedHeaders(headers_enc);
  if (fromPlain || fromEnc) out.headers = { ...fromPlain, ...fromEnc };
  return out;
}

export function toPublicJob(j: Doc) {
  return {
    id: j.id,
    queue_id: j.queue_id,
    scheduled_job_id: j.scheduled_job_id,
    batch_id: j.batch_id,
    idempotency_key: j.idempotency_key,
    type: j.type,
    payload: toPublicPayload(j.payload),
    priority: j.priority,
    status: j.status,
    run_at: j.run_at,
    attempt_count: j.attempt_count,
    max_attempts: j.max_attempts,
    claimed_by: j.claimed_by,
    claimed_at: j.claimed_at,
    started_at: j.started_at,
    completed_at: j.completed_at,
    result: j.result,
    error: j.error,
    created_at: j.created_at,
    updated_at: j.updated_at,
    fence: j.fence,
    lease_owner: j.lease_owner,
    lease_expires_at: j.lease_expires_at,
    retry: j.retry,
    timeout_ms: j.timeout_ms,
    release_count: j.release_count,
    last_http_status: j.last_http_status,
  };
}

export function toPublicExecution(e: Doc) {
  return {
    id: e.id,
    job_id: e.job_id,
    worker_id: e.worker_id,
    attempt_number: e.attempt_number,
    fence: e.fence,
    status: e.status,
    started_at: e.started_at,
    finished_at: e.finished_at,
    duration_ms: e.duration_ms,
    error: e.error,
    http_status: e.http_status,
    result: e.result,
  };
}

export function toPublicJobLog(l: Doc) {
  return { id: l.id, job_id: l.job_id, execution_id: l.execution_id, level: l.level, message: l.message, created_at: l.created_at };
}

export function toPublicDeadLetterEntry(d: Doc) {
  return {
    id: d.id,
    original_job_id: d.original_job_id,
    queue_id: d.queue_id,
    type: d.type,
    payload: toPublicPayload(d.payload),
    attempt_count: d.attempt_count,
    last_error: d.last_error,
    reason: d.reason,
    moved_at: d.moved_at,
  };
}

/** A cron template in its stored field names (the dashboard's shape). */
export function toPublicScheduledJob(t: Doc) {
  return {
    id: t.id,
    queue_id: t.queue_id,
    name: t.name,
    cron_expression: t.cron_expression,
    timezone: t.timezone,
    job_type: t.job_type,
    payload: toPublicPayload(t.payload),
    priority: t.priority,
    retry: t.retry,
    is_active: t.is_active,
    last_run_at: t.last_run_at,
    next_run_at: t.next_run_at,
    created_at: t.created_at,
  };
}

export interface PublicSession {
  id: string;
  user_agent: string;
  created_at: Date;
  expires_at: Date;
  current: boolean;
}

export function toPublicSession(s: Doc, currentId: string | undefined): PublicSession {
  return { id: s.id, user_agent: s.user_agent ?? '', created_at: s.created_at, expires_at: s.expires_at, current: s.id === currentId };
}
