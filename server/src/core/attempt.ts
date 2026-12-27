import { Db } from 'mongodb';
import { v4 as uuidv4, v5 as uuidv5 } from 'uuid';
import { ClaimedJob, ExecutionStatus } from '../types';
import { computeRetryDelaySeconds, hasExhaustedRetries } from '../jobs/retryPolicy';
import { releaseSlotForJob } from './slots';
import { DEFAULT_RETRY } from './jobDoc';
import { deadLetterReason, metrics, safeLabel, typeLabel } from './metrics';
import { jobLog } from './jobLog';

/**
 * Ending an attempt (spec 6.2, 6.7, B7, R3).
 *
 * Every way an attempt can end (completed, failed, released on shutdown,
 * lost lease) is ONE update on the job filtered by { id, fence, status:
 * 'running' }. Invariant: only the writer whose update matched does any
 * follow-up work (execution row, slot release, DLQ entry, log line). A stale
 * worker, or one racing the reaper or a cancel, matches nothing, writes
 * nothing and gets 'fenced_out'.
 *
 *   - Retry policy comes from the job's own snapshot, never the live queue (B7).
 *   - Retry run_at is $$NOW + delay, evaluated on the database clock (R7).
 *   - A DLQ entry copies the payload as stored (still encrypted).
 *   - A job released 3 times (shutdowns) counts the next one as a failure (R3).
 */

export type AttemptOutcome =
  | { kind: 'completed'; result: unknown; httpStatus?: number }
  | {
      kind: 'failed';
      error: string;
      retryable: boolean;
      retryAfterSeconds?: number;
      reason?: string;
      httpStatus?: number;
    }
  | { kind: 'released' }
  | { kind: 'lost' };

const MAX_RELEASES = 3;
// Namespace for deterministic DLQ entry ids (job id + fence), so replays upsert.
const DLQ_NAMESPACE = '6f1c2f0e-3b7a-4c55-9d52-0a6e5d1b7c11';

type Failed = Extract<AttemptOutcome, { kind: 'failed' }>;

export async function finishAttempt(
  db: Db,
  job: ClaimedJob,
  outcome: AttemptOutcome,
  opts: { random?: () => number; requireExpiredLease?: boolean } = {}
): Promise<'applied' | 'fenced_out'> {
  const attempt = (job.attempt_count ?? 0) + 1;
  const lit = (v: unknown) => ({ $literal: v });
  const common = { lease_owner: null, lease_expires_at: null, updated_at: '$$NOW' };

  let set: Record<string, unknown>;
  let execStatus: ExecutionStatus;
  let execError: string | null = null;
  let httpStatus: number | undefined;
  let message: string;
  let level: 'info' | 'warn' | 'error' = 'info';
  let dead: { reason: string; error: string } | null = null;
  let retryDelaySeconds: number | null = null;

  let effective: Exclude<AttemptOutcome, { kind: 'lost' }>;
  if (outcome.kind === 'lost') {
    effective = { kind: 'failed', error: 'lease expired (worker lost)', retryable: true };
  } else if (outcome.kind === 'released' && (job.release_count ?? 0) >= MAX_RELEASES) {
    effective = { kind: 'failed', error: 'released too many times (shutdowns)', retryable: true };
  } else {
    effective = outcome;
  }
  const tag = (s: ExecutionStatus): ExecutionStatus =>
    outcome.kind === 'lost' ? 'lost' : s;

  if (effective.kind === 'completed') {
    httpStatus = effective.httpStatus;
    execStatus = 'completed';
    set = {
      ...common,
      status: 'completed',
      attempt_count: attempt,
      result: lit(effective.result ?? null),
      error: null,
      completed_at: '$$NOW',
    };
    message = `Attempt ${attempt} completed`;
  } else if (effective.kind === 'released') {
    execStatus = 'released';
    set = {
      ...common,
      status: 'queued',
      release_count: { $add: [{ $ifNull: ['$release_count', 0] }, 1] },
      started_at: null,
    };
    message = `Attempt ${attempt} released (worker shutting down); job re-queued`;
  } else {
    const f: Failed = effective;
    httpStatus = f.httpStatus;
    execStatus = tag('failed');
    execError = f.error;
    level = 'error';
    // A job without a retry snapshot (legacy or hand-written row) falls back to the default policy.
    const retry = job.retry ?? DEFAULT_RETRY;
    if (f.retryable && !hasExhaustedRetries(retry, attempt)) {
      const delaySeconds =
        f.retryAfterSeconds !== undefined && Number.isFinite(f.retryAfterSeconds)
          ? Math.min(Math.max(1, Math.round(f.retryAfterSeconds)), retry.max_delay_seconds)
          : computeRetryDelaySeconds(retry, attempt, opts.random);
      retryDelaySeconds = delaySeconds;
      set = {
        ...common,
        status: 'retrying',
        attempt_count: attempt,
        error: lit(f.error),
        run_at: { $add: ['$$NOW', delaySeconds * 1000] },
      };
      message = `Attempt ${attempt} failed: ${f.error}. Will retry in ${delaySeconds}s (attempt ${attempt + 1}/${retry.max_attempts})`;
    } else {
      const reason = f.reason ?? (f.retryable ? 'attempts_exhausted' : 'non_retryable_status');
      dead = { reason, error: f.error };
      set = {
        ...common,
        status: 'dead_letter',
        attempt_count: attempt,
        error: lit(f.error),
        completed_at: '$$NOW',
      };
      message = `Attempt ${attempt} failed: ${f.error}. Moved to dead letter queue (${reason})`;
    }
  }
  if (httpStatus !== undefined) set.last_http_status = httpStatus;

  // Reaper only: re-check expiry atomically so a lease renewed after the reaper's
  // read (same fence) is not killed.
  const filter: Record<string, unknown> = { id: job.id, fence: job.fence, status: 'running' };
  if (opts.requireExpiredLease && outcome.kind === 'lost') {
    filter.$expr = { $lt: ['$lease_expires_at', '$$NOW'] };
  }
  const res = await db.collection('jobs').updateOne(filter, [{ $set: set }]);
  if (res.matchedCount !== 1) return 'fenced_out';

  // Reaped docs may have no execution (e.g. the claimer died before inserting it).
  let durationMs: number | undefined;
  if (job.execution_id) {
    const exec = await db.collection('job_executions').findOneAndUpdate(
      { id: job.execution_id, status: 'running' },
      [
        {
          $set: {
            status: execStatus,
            finished_at: '$$NOW',
            duration_ms: { $dateDiff: { startDate: '$started_at', endDate: '$$NOW', unit: 'millisecond' } },
            error: lit(execError),
            http_status: lit(httpStatus ?? null),
          },
        },
      ],
      { returnDocument: 'after', projection: { duration_ms: 1 } }
    );
    if (typeof exec?.duration_ms === 'number') durationMs = exec.duration_ms;
  }
  recordEnded(job, outcome.kind, effective.kind, attempt, durationMs, dead, retryDelaySeconds, execError, httpStatus);
  if (dead) {
    // Before the slot release, and keyed deterministically: a replay upserts the same entry.
    const id = uuidv5(`${job.id}:${job.fence}`, DLQ_NAMESPACE);
    await db.collection('dead_letter_entries').updateOne(
      { id },
      {
        $setOnInsert: {
          id,
          original_job_id: job.id,
          queue_id: job.queue_id,
          type: job.type,
          payload: job.payload,
          attempt_count: attempt,
          last_error: dead.error,
          reason: dead.reason,
          moved_at: new Date(),
        },
      },
      { upsert: true }
    );
  }
  await releaseSlotForJob(db, job.queue_id, job.id);
  await db.collection('job_logs').insertOne({
    id: uuidv4(),
    job_id: job.id,
    execution_id: job.execution_id ?? null,
    level,
    message,
    created_at: new Date(),
  });
  return 'applied';
}

/**
 * Metrics and log lines for an attempt this writer just ended (called only after the
 * fenced update matched, so each attempt is counted exactly once). Never throws.
 */
function recordEnded(
  job: ClaimedJob,
  requested: AttemptOutcome['kind'],
  effective: 'completed' | 'failed' | 'released',
  attempt: number,
  durationMs: number | undefined,
  dead: { reason: string; error: string } | null,
  retryDelaySeconds: number | null,
  error: string | null,
  httpStatus: number | undefined
): void {
  try {
    const queue = safeLabel(job.queue_id);
    const outcome = requested === 'lost' ? 'lost' : effective;
    if (durationMs !== undefined) {
      metrics.jobDuration.observe({ queue, type: typeLabel(job.type), outcome }, durationMs / 1000);
    }
    const base = { job_id: job.id, fence: job.fence, worker_id: job.lease_owner, queue_id: job.queue_id, attempt, duration_ms: durationMs };
    if (requested === 'lost') jobLog('lost', { ...base, error });
    if (effective === 'completed') jobLog('completed', { ...base, http_status: httpStatus });
    else if (effective === 'released') {
      metrics.releases.inc();
      jobLog('released', base);
    } else {
      if (requested !== 'lost') jobLog('failed', { ...base, http_status: httpStatus, error });
      if (dead) {
        metrics.deadLetter.inc({ queue, reason: deadLetterReason(dead.reason) });
        jobLog('dead_letter', { ...base, reason: dead.reason });
      } else {
        metrics.retries.inc({ queue });
        jobLog('retrying', { ...base, delay_seconds: retryDelaySeconds ?? undefined });
      }
    }
  } catch {
    /* observability must not break the attempt */
  }
}
