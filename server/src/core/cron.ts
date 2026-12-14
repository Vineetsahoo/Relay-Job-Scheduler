import { Db } from 'mongodb';
import parser from 'cron-parser';
import { ScheduledJobDoc } from '../types';
import { buildJobDoc, resolveJobTimeoutMs, resolveQueueDefaults } from './jobDoc';
import { insertJob } from './createJobs';

/**
 * Exactly-once cron materialization (spec 6.6, B2, B8, R9).
 *
 * A template `T = next_run_at` becomes a job in two steps: (1) insert the job
 * with the deterministic idempotency key `cron:<template id>:<T iso>`, then
 * (2) advance `next_run_at` with an update filtered on `next_run_at: T`.
 * The unique key makes step 1 idempotent and the filter makes step 2 win at
 * most once, so any number of concurrent schedulers yield one job per tick.
 * A crash between the steps is repaired by the next pass: the re-insert is a
 * dedupe, then the advance happens. A template that fell behind gets at most
 * one catch-up job; its next tick is the first one strictly after `now`.
 * The next tick is computed before inserting, so a broken template never
 * creates a job and never repeats a failing insert.
 */

/** Counter for Task 7.1 to expose as relay_template_errors. */
export const cronStats = { templateErrors: 0 };

const MAX_HORIZON_MS = 366 * 24 * 60 * 60 * 1000;

export type CronValidation = { ok: true } | { ok: false; error: string };

/** First tick strictly after `after`. DST repeats are skipped by requiring next > after. */
export function nextTick(expr: string, timezone: string, after: Date): Date {
  const it = parser.parseExpression(expr, { currentDate: after, tz: timezone });
  for (let i = 0; i < 10; i++) {
    const next = it.next().toDate();
    if (next.getTime() > after.getTime()) return next;
  }
  throw new Error(`No tick after ${after.toISOString()} for "${expr}" in ${timezone}`);
}

/** First tick after `now`, but never at or before the tick `from` that was just handled. */
export function catchUpNext(expr: string, timezone: string, from: Date, now: Date): Date {
  return nextTick(expr, timezone, now.getTime() > from.getTime() ? now : from);
}

/** Rejects unknown zones, malformed expressions and ones with no run in the next 366 days. */
export function validateCron(expr: string, timezone = 'UTC'): CronValidation {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: timezone });
  } catch {
    return { ok: false, error: `Invalid timezone: ${timezone}` };
  }
  const now = new Date();
  try {
    const next = nextTick(expr, timezone, now);
    if (next.getTime() - now.getTime() > MAX_HORIZON_MS) {
      return { ok: false, error: `Cron expression never fires within a year: ${expr}` };
    }
  } catch {
    return { ok: false, error: `Invalid cron expression: ${expr}` };
  }
  return { ok: true };
}

export interface MaterializeResult {
  created: number;
  deduped: number;
  errors: number;
}

/**
 * Turns due templates into jobs. The due filter compares `next_run_at` with the
 * caller's `now` (a parameter so tests control time); the exactly-once guarantee
 * does not depend on clocks, only on the key and the `next_run_at: T` filter.
 */
export async function materializeDue(db: Db, now: Date = new Date(), limit = 100): Promise<MaterializeResult> {
  const result: MaterializeResult = { created: 0, deduped: 0, errors: 0 };
  const templates = (await db
    .collection('scheduled_jobs')
    .find({ is_active: true, next_run_at: { $lte: now } }, { projection: { _id: 0 } })
    .sort({ next_run_at: 1 })
    .limit(limit)
    .toArray()) as unknown as ScheduledJobDoc[];

  for (const t of templates) {
    try {
      const tz = t.timezone || 'UTC';
      const due = t.next_run_at;
      const advanceTo = catchUpNext(t.cron_expression, tz, due, now);

      const defaults = await resolveQueueDefaults(db, t.queue_id);
      const job = buildJobDoc({
        queueId: t.queue_id,
        type: t.job_type,
        payload: t.payload ?? {},
        priority: t.priority ?? defaults.priority,
        idempotencyKey: `cron:${t.id}:${due.toISOString()}`,
        runAt: due,
        retry: t.retry ?? defaults.retry,
        timeoutMs: resolveJobTimeoutMs(t.job_type, t.payload, undefined, defaults.queueDefaultTimeoutSec),
        scheduledJobId: t.id,
      });
      const { deduplicated } = await insertJob(db, job);
      if (deduplicated) result.deduped++;
      else result.created++;

      await db
        .collection('scheduled_jobs')
        .updateOne({ id: t.id, next_run_at: due }, { $set: { next_run_at: advanceTo, last_run_at: now } });
    } catch (err) {
      result.errors++;
      cronStats.templateErrors++;
      console.error(`[cron] template ${t.id} failed`, err);
    }
  }
  return result;
}
