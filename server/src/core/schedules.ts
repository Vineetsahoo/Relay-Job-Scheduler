import { v4 as uuidv4 } from 'uuid';
import { ApiError } from '../middleware/errors';
import { RetrySnapshot, ScheduledJobDoc } from '../types';
import { Db } from 'mongodb';
import { MAX_CRON_LENGTH, MAX_TIMEZONE_LENGTH, nextTick, validateCron } from './cron';
import { preparePayload } from './jobRequest';

/**
 * Cron template construction, shared by the dashboard (/api/jobs/recurring) and /v1/schedules.
 *
 * Invariants: (1) A template is never stored with a cron expression or timezone that
 * validateCron rejects (unknown zone, malformed, or never firing within ~4 years), so the
 * scheduler never meets one that throws on every pass; the failure is a 400 at write time.
 * (2) `next_run_at` is always the first tick after now for the template's current cron and
 * timezone, so any change to either recomputes it. (3) The payload goes through preparePayload,
 * so an http template keeps its headers only as `payload.headers_enc`, exactly like a job.
 * (4) `queue_id` is fixed at creation: moving a template means deleting it and creating a new one.
 */

export interface ScheduleInput {
  queueId: string;
  name: string;
  cron: string;
  timezone: string;
  type: string;
  payload: Record<string, any>;
  priority?: number;
  retry?: RetrySnapshot;
}

/** Active templates one queue may hold; each costs a parse and a job insert on every due tick. */
export const MAX_ACTIVE_TEMPLATES_PER_QUEUE = 100;

/** 409 when the queue already has the maximum number of active templates. Call before activating one. */
export async function assertTemplateCapacity(db: Db, queueId: string): Promise<void> {
  const active = await db.collection('scheduled_jobs').countDocuments({ queue_id: queueId, is_active: true });
  if (active >= MAX_ACTIVE_TEMPLATES_PER_QUEUE) {
    throw new ApiError(409, `A queue can have at most ${MAX_ACTIVE_TEMPLATES_PER_QUEUE} active schedules`);
  }
}

function assertCron(cron: string, timezone: string): void {
  if (cron.length > MAX_CRON_LENGTH) throw new ApiError(400, `cron expression exceeds ${MAX_CRON_LENGTH} characters`);
  if (timezone.length > MAX_TIMEZONE_LENGTH) throw new ApiError(400, `timezone exceeds ${MAX_TIMEZONE_LENGTH} characters`);
  const check = validateCron(cron, timezone);
  if (!check.ok) throw new ApiError(400, check.error);
}

/** Validates and builds a new, active template. Throws ApiError 400/413 or ZodError. */
export function buildScheduleDoc(input: ScheduleInput): ScheduledJobDoc {
  assertCron(input.cron, input.timezone);
  return {
    id: uuidv4(),
    queue_id: input.queueId,
    name: input.name,
    cron_expression: input.cron,
    timezone: input.timezone,
    job_type: input.type,
    payload: preparePayload(input.type, input.payload),
    ...(input.priority !== undefined && { priority: input.priority }),
    ...(input.retry && { retry: input.retry }),
    is_active: true,
    last_run_at: null,
    next_run_at: nextTick(input.cron, input.timezone, new Date()),
    created_at: new Date(),
  };
}

export interface SchedulePatch {
  name?: string;
  cron?: string;
  timezone?: string;
  type?: string;
  payload?: Record<string, any>;
  priority?: number;
  retry?: RetrySnapshot;
  is_active?: boolean;
}

/** The `$set` for a patch of `existing`; recomputes next_run_at when the cron or timezone changes. */
export function buildSchedulePatch(existing: Partial<ScheduledJobDoc>, patch: SchedulePatch): Record<string, any> {
  const set: Record<string, any> = {};
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.priority !== undefined) set.priority = patch.priority;
  if (patch.retry !== undefined) set.retry = patch.retry;
  if (patch.is_active !== undefined) set.is_active = patch.is_active;

  if (patch.cron !== undefined || patch.timezone !== undefined) {
    const cron = patch.cron ?? (existing.cron_expression as string);
    const timezone = patch.timezone ?? (existing.timezone || 'UTC');
    assertCron(cron, timezone);
    set.cron_expression = cron;
    set.timezone = timezone;
    set.next_run_at = nextTick(cron, timezone, new Date());
  }

  const type = patch.type ?? (existing.job_type as string);
  if (patch.payload !== undefined) {
    set.payload = preparePayload(type, patch.payload);
    if (patch.type !== undefined) set.job_type = patch.type;
  } else if (patch.type !== undefined && patch.type !== existing.job_type) {
    // The stored payload was validated for the old type; do not reinterpret it.
    throw new ApiError(400, 'payload is required when type changes');
  }
  return set;
}
