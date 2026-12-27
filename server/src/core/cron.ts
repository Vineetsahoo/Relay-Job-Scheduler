import { Db } from 'mongodb';
import parser from 'cron-parser';
import { ScheduledJobDoc } from '../types';
import { buildJobDoc, resolveJobTimeoutMs, resolveQueueDefaults } from './jobDoc';
import { insertJob } from './createJobs';
import { metrics } from './metrics';
import { jobLog } from './jobLog';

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

/** In-process tally (tests); each increment is mirrored by relay_template_errors_total. */
export const cronStats = { templateErrors: 0 };

// A leap-day schedule (0 0 29 2 *) can be up to 4 years out; allow that plus slack.
const MAX_HORIZON_MS = (4 * 366 + 10) * 24 * 60 * 60 * 1000;

export type CronValidation = { ok: true } | { ok: false; error: string };

const localFormatters = new Map<string, Intl.DateTimeFormat>();

/** Local wall-clock date and time (to the minute) in `timezone`, e.g. "2026-11-01 01:30". */
function localKey(d: Date, timezone: string): string {
  let f = localFormatters.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    localFormatters.set(timezone, f);
  }
  return f.format(d);
}

/**
 * First tick strictly after `after`. When clocks fall back, the same local time
 * occurs twice. Rule: if the hour field pins specific hours (not all 24), a
 * candidate whose local date-time equals the previous tick's is the repeat and is
 * skipped, so a fixed-hour job fires once. If the hour field matches every hour
 * (`*`, `*\/1`) the schedule is a real-time cadence and is never deduped, so
 * `0 * * * *` keeps firing each real hour. Comparing the full local date-time
 * (not just the time of day) also keeps sub-hourly expressions ticking normally.
 */
export function nextTick(expr: string, timezone: string, after: Date): Date {
  const opts = { tz: timezone };
  const dedupe = parser.parseExpression(expr, opts).fields.hour.length < 24;
  let prev: Date | undefined;
  try {
    // Last tick at or before `after`, so a repeat right after it is recognised.
    prev = parser
      .parseExpression(expr, { ...opts, currentDate: new Date(after.getTime() + 1) })
      .prev()
      .toDate();
  } catch {
    prev = undefined;
  }
  const it = parser.parseExpression(expr, { ...opts, currentDate: after });
  for (let i = 0; i < 10; i++) {
    const next = it.next().toDate();
    if (next.getTime() <= after.getTime()) continue;
    if (dedupe && prev && localKey(next, timezone) === localKey(prev, timezone)) {
      prev = next;
      continue;
    }
    return next;
  }
  throw new Error(`No tick after ${after.toISOString()} for "${expr}" in ${timezone}`);
}

/** First tick after `now`, but never at or before the tick `from` that was just handled. */
export function catchUpNext(expr: string, timezone: string, from: Date, now: Date): Date {
  return nextTick(expr, timezone, now.getTime() > from.getTime() ? now : from);
}

/** Rejects unknown zones, malformed expressions and ones with no run in the next ~4 years. */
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
      return { ok: false, error: `Cron expression never fires within 4 years: ${expr}` };
    }
  } catch {
    return { ok: false, error: `Invalid cron expression: ${expr}` };
  }
  return { ok: true };
}

/** Longest accepted cron expression and timezone name, and the cap of active templates per queue. */
export const MAX_CRON_LENGTH = 128;
export const MAX_TIMEZONE_LENGTH = 64;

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
  // Templates stored before the length limit existed could make parsing expensive on every pass.
  try {
    await db
      .collection('scheduled_jobs')
      .updateMany({ is_active: true, $expr: { $gt: [{ $strLenCP: { $ifNull: ['$cron_expression', ''] } }, MAX_CRON_LENGTH] } }, { $set: { is_active: false } });
  } catch (err) {
    jobLog('template_error', { error: err });
  }
  const templates = (await db
    .collection('scheduled_jobs')
    .find({ is_active: true, next_run_at: { $lte: now } }, { projection: { _id: 0 } })
    .sort({ next_run_at: 1 })
    .limit(limit)
    .toArray()) as unknown as ScheduledJobDoc[];

  for (const t of templates) {
    try {
      // A template whose queue was deleted (or never existed) can only create jobs nobody will run.
      if (!(await db.collection('queues').findOne({ id: t.queue_id }, { projection: { _id: 1 } }))) {
        await db.collection('scheduled_jobs').updateOne({ id: t.id }, { $set: { is_active: false } });
        jobLog('template_orphaned', { template_id: t.id, queue_id: t.queue_id });
        continue;
      }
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
      metrics.templateErrors.inc();
      jobLog('template_error', { template_id: t.id, queue_id: t.queue_id, error: err });
    }
  }
  return result;
}
