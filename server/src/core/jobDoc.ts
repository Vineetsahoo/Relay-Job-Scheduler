import { Db } from 'mongodb';
import { v4 as uuidv4 } from 'uuid';
import { JobDoc, RetrySnapshot } from '../types';

export const DEFAULT_RETRY: RetrySnapshot = {
  strategy: 'fixed',
  base_delay_seconds: 30,
  max_delay_seconds: 3600,
  max_attempts: 5,
};

const DEFAULT_TIMEOUT_SEC = 300;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 900_000;

/**
 * Timeout precedence (spec 6.5): request top-level, then payload (http jobs),
 * then queue default, then 300s. Clamped to 1s..900s.
 */
export function resolveTimeoutMs(
  reqTimeoutSec?: number,
  payloadTimeoutSec?: number,
  queueDefaultSec?: number
): number {
  const valid = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
  const sec = [reqTimeoutSec, payloadTimeoutSec, queueDefaultSec].find(valid) ?? DEFAULT_TIMEOUT_SEC;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(sec * 1000)));
}

/** Applies the precedence for a job: payload.timeout_seconds counts only for http jobs. */
export function resolveJobTimeoutMs(
  type: string,
  payload: Record<string, any> | undefined,
  requestSec?: number,
  queueDefaultSec?: number
): number {
  return resolveTimeoutMs(requestSec, type === 'http' ? payload?.timeout_seconds : undefined, queueDefaultSec);
}

/** Reads the queue's retry policy, timeout default and priority, with fallbacks. */
export async function resolveQueueDefaults(
  db: Db,
  queueId: string
): Promise<{ retry: RetrySnapshot; timeoutMs: number; queueDefaultTimeoutSec: number | undefined; priority: number }> {
  const queue = await db.collection('queues').findOne({ id: queueId });
  let retry: RetrySnapshot = { ...DEFAULT_RETRY };

  if (queue?.retry_policy_id) {
    const policy = await db.collection('retry_policies').findOne({ id: queue.retry_policy_id });
    if (policy) {
      retry = {
        strategy: policy.strategy,
        base_delay_seconds: policy.base_delay_seconds,
        max_delay_seconds: policy.max_delay_seconds,
        max_attempts: policy.max_attempts,
      };
    }
  }

  return {
    retry,
    timeoutMs: resolveTimeoutMs(undefined, undefined, queue?.default_timeout_seconds),
    queueDefaultTimeoutSec: queue?.default_timeout_seconds,
    priority: queue?.priority ?? 0,
  };
}

export interface BuildJobInput {
  queueId: string;
  type: string;
  payload: Record<string, any>;
  priority: number;
  idempotencyKey?: string;
  runAt: Date;
  retry: RetrySnapshot;
  timeoutMs: number;
  scheduledJobId?: string;
  batchId?: string;
}

/** Builds a new job document, carrying the retry and timeout snapshots. */
export function buildJobDoc(input: BuildJobInput): JobDoc {
  const now = new Date();
  return {
    id: uuidv4(),
    queue_id: input.queueId,
    scheduled_job_id: input.scheduledJobId ?? null,
    batch_id: input.batchId ?? null,
    idempotency_key: input.idempotencyKey ?? null,
    type: input.type,
    payload: input.payload,
    priority: input.priority,
    status: input.runAt.getTime() > now.getTime() ? 'scheduled' : 'queued',
    run_at: input.runAt,
    attempt_count: 0,
    max_attempts: input.retry.max_attempts,
    claimed_by: null,
    claimed_at: null,
    started_at: null,
    completed_at: null,
    result: null,
    error: null,
    created_at: now,
    updated_at: now,
    fence: 0,
    lease_owner: null,
    lease_expires_at: null,
    retry: { ...input.retry },
    timeout_ms: input.timeoutMs,
    release_count: 0,
  };
}
