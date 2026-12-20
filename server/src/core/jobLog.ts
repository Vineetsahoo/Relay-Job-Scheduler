/**
 * Structured job lifecycle logging (spec 7, observability).
 *
 * One JSON line per event on stdout (stderr for warn/error), shaped
 * { ts, level, event, job_id, fence, worker_id, queue_id, ...allowed extras }.
 * Invariants:
 *   - Only an allowlist of scalar fields is ever written, so a payload, header
 *     map, result or any other user data cannot reach a log line by accident,
 *     whatever the caller passes.
 *   - `error` is the only free text: control characters are stripped, bearer
 *     tokens and Relay API keys are masked, and it is cut to 200 characters.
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
  | 'lease_renewal_error';

export interface JobLogFields {
  job_id: string;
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
    .replace(/rk_live_[A-Za-z0-9]+/g, 'rk_live_[redacted]');
  return cleaned.length > MAX_ERROR_CHARS ? `${cleaned.slice(0, MAX_ERROR_CHARS)}...` : cleaned;
}

const level = (event: JobLogEvent): 'info' | 'warn' | 'error' =>
  event === 'failed' || event === 'dead_letter' ? 'error' : event === 'lost' || event === 'lease_renewal_error' || event === 'retrying' ? 'warn' : 'info';

export function jobLog(event: JobLogEvent, f: JobLogFields): void {
  try {
    const lvl = level(event);
    const line: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level: lvl,
      event,
      job_id: f.job_id,
      fence: f.fence ?? null,
      worker_id: f.worker_id ?? null,
      queue_id: f.queue_id ?? null,
    };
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
