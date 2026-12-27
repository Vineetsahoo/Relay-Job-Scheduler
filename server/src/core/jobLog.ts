/**
 * Structured job lifecycle logging (spec 7, observability).
 *
 * One JSON line per event on stdout (stderr for warn/error), shaped
 * { ts, level, event, job_id, fence, worker_id, queue_id, ...allowed extras }.
 * Invariants:
 *   - Only an allowlist of scalar fields is ever written, so a payload, header
 *     map, result or any other user data cannot reach a log line by accident,
 *     whatever the caller passes.
 *   - `error` is the only free text: control characters are stripped, bearer/basic
 *     credentials, Relay API keys, signing secrets and URL userinfo are masked, and it is cut to 200 characters.
 *   - Logging never throws.
 * Ids are the database ids (uuids); `worker_id` is the lease owner of the job.
 */

export type JobLogEvent =
  | 'claimed'
  | 'started'
  | 'completed'
  | 'failed'
  | 'retrying'
  | 'dead_letter'
  | 'released'
  | 'lost'
  | 'lease_renewal_error'
  | 'template_orphaned'
  | 'claim_error'
  | 'finish_failed'
  | 'release_failed'
  | 'execute_error'
  | 'log_write_failed'
  | 'refund_failed'
  | 'return_slot_failed'
  | 'template_error';

export interface JobLogFields {
  /** Absent for events that are not about one job (claim_error, template_error). */
  job_id?: string;
  template_id?: string;
  fence?: number | null;
  worker_id?: string | null;
  queue_id?: string | null;
  attempt?: number;
  reason?: string;
  kind?: string;
  duration_ms?: number;
  delay_seconds?: number;
  http_status?: number;
  error?: unknown;
}

const MAX_ERROR_CHARS = 200;

/** Truncated, single-line, secret-masked rendering of an error or message. */
export function safeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : String(err ?? '');
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/rk_live_[A-Za-z0-9]+/g, 'rk_live_[redacted]')
    .replace(/whsec_[A-Za-z0-9_-]+/g, 'whsec_[redacted]')
    .replace(/Basic\s+[A-Za-z0-9+/=_-]+/gi, 'Basic [redacted]')
    .replace(/\/\/[^\s/@]+@/g, '//[redacted]@');
  return cleaned.length > MAX_ERROR_CHARS ? `${cleaned.slice(0, MAX_ERROR_CHARS)}...` : cleaned;
}

const WARN = new Set<JobLogEvent>(['lost', 'template_orphaned', 'lease_renewal_error', 'retrying', 'log_write_failed']);
const ERROR = new Set<JobLogEvent>(['failed', 'dead_letter', 'claim_error', 'finish_failed', 'release_failed', 'execute_error', 'refund_failed', 'return_slot_failed', 'template_error']);
const level = (event: JobLogEvent): 'info' | 'warn' | 'error' => (ERROR.has(event) ? 'error' : WARN.has(event) ? 'warn' : 'info');

export function jobLog(event: JobLogEvent, f: JobLogFields): void {
  try {
    const lvl = level(event);
    const line: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level: lvl,
      event,
      job_id: f.job_id ?? null,
      fence: f.fence ?? null,
      worker_id: f.worker_id ?? null,
      queue_id: f.queue_id ?? null,
    };
    if (f.template_id) line.template_id = safeError(f.template_id);
    for (const k of ['attempt', 'reason', 'kind', 'duration_ms', 'delay_seconds', 'http_status'] as const) {
      const v = f[k];
      if (typeof v === 'number' || typeof v === 'string') line[k] = typeof v === 'string' ? safeError(v) : v;
    }
    if (f.error !== undefined && f.error !== null) line.error = safeError(f.error);
    const out = JSON.stringify(line);
    if (lvl === 'info') console.log(out);
    else if (lvl === 'warn') console.warn(out);
    else console.error(out);
  } catch {
    /* logging must never break job processing */
  }
}
