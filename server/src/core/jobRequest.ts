import { Db } from 'mongodb';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { ApiError } from '../middleware/errors';
import { httpPayloadSchema } from '../delivery/http';
import { encryptString } from '../security/crypto';
import { RetrySnapshot } from '../types';
import { buildJobDoc, resolveJobTimeoutMs, resolveQueueDefaults } from './jobDoc';
import { CreateResult, insertJob, insertJobs } from './createJobs';
import { cancelJob, CancelContentionError } from './cancel';

/**
 * The one create path for jobs, shared by the dashboard (/api/jobs) and the public API (/v1).
 *
 * Invariants: (1) Nothing reaches the jobs collection that skipped preparePayload. For an `http`
 * job the payload is validated with httpPayloadSchema (unknown keys are dropped, so a client can
 * never supply its own `headers_enc`), and the user headers are stored only as
 * `payload.headers_enc`, a JSON string through encryptString. The plain `headers` key is removed.
 * (2) The request body cap is 262144 bytes of UTF-8, not characters, so a multi-byte body cannot
 * slip past it; a violation is 413 with a fixed message. (3) A batch is validated in full before
 * the first insert, so one bad item rejects the request and nothing is created.
 */

export const MAX_HTTP_BODY_BYTES = 262144;

/** Longest delay a caller may ask for: a retry delay of 30 days, a start delay of 365 days. */
export const MAX_RETRY_DELAY_SECONDS = 30 * 24 * 3600;
export const MAX_START_DELAY_SECONDS = 365 * 24 * 3600;

export const retrySchema = z.object({
  strategy: z.enum(['fixed', 'linear', 'exponential']),
  base_delay_seconds: z.number().int().min(0).max(MAX_RETRY_DELAY_SECONDS),
  max_delay_seconds: z.number().int().min(0).max(MAX_RETRY_DELAY_SECONDS),
  max_attempts: z.number().int().min(1).max(100),
});

/** Validates an http payload and moves its headers into `headers_enc`; other types pass through. */
export function preparePayload(type: string, payload: Record<string, any>): Record<string, any> {
  if (type !== 'http') return payload;
  const parsed = httpPayloadSchema.parse(payload);
  if (Buffer.byteLength(JSON.stringify(parsed.body ?? ''), 'utf8') > MAX_HTTP_BODY_BYTES) {
    throw new ApiError(413, `payload.body exceeds ${MAX_HTTP_BODY_BYTES} bytes`);
  }
  const { headers, ...rest } = parsed;
  if (headers && Object.keys(headers).length > 0) {
    return { ...rest, headers_enc: encryptString(JSON.stringify(headers)) };
  }
  return rest;
}

export interface JobInput {
  type: string;
  payload: Record<string, any>;
  priority: number;
  idempotencyKey?: string;
  runAt?: string;
  delaySeconds?: number;
  retry?: RetrySnapshot;
  timeoutSeconds?: number;
}

/** Refinement for create schemas: run_at and delay_seconds both set is ambiguous. */
export const runAtXorDelay = {
  check: (v: { run_at?: string; delay_seconds?: number }) => !(v.run_at !== undefined && v.delay_seconds !== undefined),
  message: 'send either run_at or delay_seconds, not both',
};

/** When a job should run, from run_at / delay_seconds (run_at wins). */
export function resolveRunAt(runAt?: string, delaySeconds?: number): Date {
  if (runAt) return new Date(runAt);
  if (delaySeconds) return new Date(Date.now() + delaySeconds * 1000);
  return new Date();
}

type Defaults = Awaited<ReturnType<typeof resolveQueueDefaults>>;

function toDoc(queueId: string, input: JobInput, defaults: Defaults, batchId?: string) {
  const payload = preparePayload(input.type, input.payload);
  return buildJobDoc({
    queueId,
    type: input.type,
    payload,
    priority: input.priority,
    idempotencyKey: input.idempotencyKey,
    runAt: resolveRunAt(input.runAt, input.delaySeconds),
    retry: input.retry ?? defaults.retry,
    timeoutMs: resolveJobTimeoutMs(input.type, payload, input.timeoutSeconds, defaults.queueDefaultTimeoutSec),
    batchId,
  });
}

/** Creates one job on an already authorised queue. Returns the stored doc: map it with toPublicJob. */
export async function createJob(db: Db, queueId: string, input: JobInput): Promise<CreateResult> {
  const defaults = await resolveQueueDefaults(db, queueId);
  return insertJob(db, toDoc(queueId, input, defaults));
}

/** Creates many jobs sharing one batch_id. Every item is validated before anything is inserted. */
export async function createJobBatch(
  db: Db,
  queueId: string,
  items: JobInput[]
): Promise<{ batchId: string; results: CreateResult[] }> {
  const defaults = await resolveQueueDefaults(db, queueId);
  const batchId = uuidv4();
  const docs = items.map((i) => toDoc(queueId, i, defaults, batchId));
  return { batchId, results: await insertJobs(db, docs) };
}

/** Cancels a job and returns its new document; 409 when it cannot be cancelled. */
export async function cancelJobOrThrow(db: Db, jobId: string): Promise<Record<string, any>> {
  let outcome: 'cancelled' | 'not_cancellable';
  try {
    outcome = await cancelJob(db, jobId);
  } catch (err) {
    if (err instanceof CancelContentionError) throw new ApiError(409, 'Job is changing state, retry');
    throw err;
  }
  const job = await db.collection('jobs').findOne({ id: jobId });
  if (outcome !== 'cancelled') throw new ApiError(409, `Job cannot be cancelled in status ${job?.status ?? 'unknown'}`);
  return job as Record<string, any>;
}
