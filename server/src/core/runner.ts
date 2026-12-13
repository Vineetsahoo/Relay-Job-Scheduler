import os from 'os';
import { Db } from 'mongodb';
import { v4 as uuidv4 } from 'uuid';
import { ClaimedJob } from '../types';
import { getHandler, NonRetryableError, RetryableError, HandlerResult } from '../jobs/handlers';
import { assertSchemaVersion } from '../db/migrations';
import { reserveSlot, returnSlot } from './slots';
import { claimJob } from './claim';
import { AttemptOutcome, finishAttempt } from './attempt';
import { renewLease, renewIntervalMs } from './lease';
import { reapExpiredLeases, repairSlots } from './reaper';
import { DEFAULT_TIMEOUT_MS } from './constants';

/**
 * RelayWorker: the poll / execute / shutdown loop (spec 6.2, 6.3, 6.5, B5, B11, R3, R6).
 *
 * Invariants this file protects:
 *   - Every claim holds a slot reservation. Whenever claimJob returns null or
 *     throws, pollOnce calls returnSlot(reservation), so a slot never leaks.
 *   - An attempt ends in exactly one finishAttempt call (fenced), except when
 *     the lease was lost: then the worker writes nothing at all.
 *   - Each attempt owns a timeout timer and a renewal timer; both are cleared
 *     in `finally`, and the handler gets an AbortSignal that fires on timeout,
 *     shutdown or fenced_out. Only a fenced_out answer from renewLease aborts;
 *     a thrown renewal error is transient and retried on the next tick (R6).
 *   - stop() drains until shutdownDeadlineMs, then aborts the rest with reason
 *     'shutdown'; those attempts are `released` and consume no attempt (B11).
 *   - Every worker runs the reaper and repairSlots; heartbeats use DB time.
 */

export interface RunnerOptions {
  name: string;
  concurrency: number;
  pollIntervalMs: number;
  heartbeatIntervalMs: number;
  reaperIntervalMs?: number;
  schedulerIntervalMs?: number;
  shutdownDeadlineMs?: number;
  /** Test seam: overrides the lease renewal interval. */
  renewIntervalMs?: number;
  /** Test seam: replace core calls. */
  deps?: { renewLease?: typeof renewLease; finishAttempt?: typeof finishAttempt };
}

/** Seam for Task 6.1 (token bucket). Swap the members; runner internals stay untouched. */
export const rateLimitHooks = {
  takeToken: async (_db: Db, _queue: Record<string, any>): Promise<boolean> => true,
  refundToken: async (_db: Db, _queue: Record<string, any>): Promise<void> => undefined,
};

/** TEMPORARY STUB: Task 3.1 replaces this with core/cron.ts materializeDue. Does nothing. */
export const cronHooks = {
  materializeDue: async (_db: Db): Promise<void> => undefined,
};

interface ActiveAttempt {
  ac: AbortController;
  abandoned: boolean;
  clear: () => void;
}

export class RelayWorker {
  readonly id = uuidv4();
  private readonly o: Required<Omit<RunnerOptions, 'deps'>> & Pick<RunnerOptions, 'deps'>;
  private readonly active = new Map<string, ActiveAttempt>();
  private readonly inflight = new Set<Promise<unknown>>();
  private pollTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private schedulerTimer?: NodeJS.Timeout;
  private reaperTimer?: NodeJS.Timeout;
  private stopping = false;
  private stopped = false;
  private idleResolvers: Array<() => void> = [];

  constructor(private readonly db: Db, opts: RunnerOptions) {
    this.o = {
      reaperIntervalMs: 10_000,
      schedulerIntervalMs: 15_000,
      shutdownDeadlineMs: 30_000,
      renewIntervalMs: 0,
      ...opts,
    };
  }

  get activeCount(): number {
    return this.active.size;
  }

  async start(): Promise<void> {
    await assertSchemaVersion(this.db);
    await this.db.collection('workers').updateOne({ id: this.id }, [
      {
        $set: {
          id: { $literal: this.id },
          name: { $literal: this.o.name },
          hostname: { $literal: os.hostname() },
          status: 'online',
          concurrency: this.o.concurrency,
          active_job_count: 0,
          started_at: '$$NOW',
          last_heartbeat_at: '$$NOW',
        },
      },
    ], { upsert: true });
    console.log(`[worker] registered as ${this.o.name} (id=${this.id}, concurrency=${this.o.concurrency})`);
    this.pollTimer = setInterval(() => this.tick('poll', () => this.pollOnce()), this.o.pollIntervalMs);
    this.heartbeatTimer = setInterval(() => this.tick('heartbeat', () => this.heartbeat()), this.o.heartbeatIntervalMs);
    this.reaperTimer = setInterval(() => this.tick('reaper', () => this.reap()), this.o.reaperIntervalMs);
    this.schedulerTimer = setInterval(
      () => this.tick('scheduler', () => cronHooks.materializeDue(this.db)),
      this.o.schedulerIntervalMs
    );
  }

  /** Runs a periodic task without overlapping itself; errors are logged, never thrown. */
  private readonly running = new Set<string>();
  private tick(name: string, fn: () => Promise<unknown>): void {
    if (this.running.has(name) || (this.stopping && name !== 'heartbeat')) return;
    this.running.add(name);
    const p = fn()
      .catch((err) => console.error(`[worker] ${name} error`, err))
      .finally(() => {
        this.running.delete(name);
        this.inflight.delete(p);
      });
    this.inflight.add(p);
  }

  private async heartbeat(): Promise<void> {
    await this.db.collection('workers').updateOne({ id: this.id }, [
      {
        $set: {
          last_heartbeat_at: '$$NOW',
          active_job_count: this.active.size,
          status: this.stopping ? 'draining' : 'online',
        },
      },
    ]);
    const hbId = uuidv4();
    await this.db.collection('worker_heartbeats').updateOne(
      { id: hbId },
      [{ $set: { id: { $literal: hbId }, worker_id: this.id, active_jobs: this.active.size, created_at: '$$NOW' } }],
      { upsert: true }
    );
  }

  private async reap(): Promise<void> {
    await reapExpiredLeases(this.db);
    await repairSlots(this.db);
  }

  /** One poll cycle. Returns how many jobs were claimed (and started). */
  async pollOnce(): Promise<number> {
    if (this.stopping) return 0;
    let remaining = this.o.concurrency - this.active.size;
    if (remaining <= 0) return 0;
    const queues = await this.db.collection('queues').find({ is_paused: false }).sort({ priority: -1 }).toArray();
    let claimed = 0;
    for (const queue of queues) {
      while (remaining > 0 && !this.stopping) {
        const reservation = await reserveSlot(this.db, queue.id, this.id);
        if (!reservation) break;
        if (!(await rateLimitHooks.takeToken(this.db, queue))) {
          await returnSlot(this.db, queue.id, reservation);
          break;
        }
        let job: ClaimedJob | null;
        try {
          job = await claimJob(this.db, queue.id, this.id, reservation);
        } catch (err) {
          await returnSlot(this.db, queue.id, reservation).catch(() => undefined);
          await rateLimitHooks.refundToken(this.db, queue).catch(() => undefined);
          console.error('[worker] claim error', err);
          break;
        }
        if (!job) {
          await returnSlot(this.db, queue.id, reservation);
          await rateLimitHooks.refundToken(this.db, queue);
          break;
        }
        remaining--;
        claimed++;
        const p = this.execute({ ...job, queue_name: queue.name, project_id: queue.project_id } as ClaimedJob)
          .catch((err) => console.error('[worker] execute error', err))
          .finally(() => this.inflight.delete(p));
        this.inflight.add(p);
      }
    }
    return claimed;
  }

  private async log(job: ClaimedJob, message: string, level: 'info' | 'warn' | 'error' = 'info'): Promise<void> {
    await this.db.collection('job_logs').insertOne({
      id: uuidv4(),
      job_id: job.id,
      execution_id: job.execution_id ?? null,
      level,
      message,
      created_at: new Date(),
    });
  }

  async execute(job: ClaimedJob): Promise<void> {
    const ac = new AbortController();
    const entry: ActiveAttempt = { ac, abandoned: false, clear: () => undefined };
    this.active.set(job.id, entry);
    let fencedOut = false;
    const timeoutMs = job.timeout_ms ?? DEFAULT_TIMEOUT_MS;
    const renew = this.o.deps?.renewLease ?? renewLease;
    const finish = this.o.deps?.finishAttempt ?? finishAttempt;

    const timeoutTimer = setTimeout(() => ac.abort('timeout'), timeoutMs);
    let renewing = false;
    const renewTimer = setInterval(() => {
      if (renewing || fencedOut) return;
      renewing = true;
      renew(this.db, job)
        .then((r) => {
          if (r === 'fenced_out') {
            fencedOut = true;
            clearInterval(renewTimer);
            ac.abort('fenced_out');
          }
        })
        .catch((err) => console.warn(`[worker] lease renewal failed for job ${job.id} (will retry)`, err))
        .finally(() => {
          renewing = false;
        });
    }, this.o.renewIntervalMs || renewIntervalMs(job));
    let onAbort: (() => void) | undefined;
    entry.clear = () => {
      clearTimeout(timeoutTimer);
      clearInterval(renewTimer);
      if (onAbort) ac.signal.removeEventListener('abort', onAbort);
    };

    try {
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error(`aborted: ${String(ac.signal.reason)}`));
        ac.signal.addEventListener('abort', onAbort, { once: true });
      });
      aborted.catch(() => undefined);

      let outcome: AttemptOutcome;
      try {
        const handler = getHandler(job.type);
        if (!handler) throw new Error(`No handler registered for job type '${job.type}'`);
        await this.log(job, `Attempt ${(job.attempt_count ?? 0) + 1} started by ${this.o.name}`).catch(() => undefined);
        const handlerPromise = Promise.resolve().then(() =>
          handler({
            jobId: job.id,
            attempt: (job.attempt_count ?? 0) + 1,
            queueName: (job as any).queue_name ?? '',
            projectId: (job as any).project_id ?? '',
            payload: job.payload,
            signal: ac.signal,
            log: (m, l) => this.log(job, m, l),
          })
        );
        handlerPromise.catch(() => undefined);
        const res = (await Promise.race([handlerPromise, aborted])) as HandlerResult;
        outcome = { kind: 'completed', result: res?.result ?? null, httpStatus: res?.httpStatus };
      } catch (err: any) {
        const reason = ac.signal.aborted ? ac.signal.reason : undefined;
        if (reason === 'timeout') {
          outcome = { kind: 'failed', error: `Job timed out after ${timeoutMs}ms`, retryable: true, reason: 'timeout' };
        } else if (reason === 'shutdown') {
          outcome = { kind: 'released' };
        } else if (err instanceof NonRetryableError) {
          outcome = { kind: 'failed', error: err.message, retryable: false, reason: err.reason, httpStatus: err.httpStatus };
        } else if (err instanceof RetryableError) {
          outcome = {
            kind: 'failed',
            error: err.message,
            retryable: true,
            retryAfterSeconds: err.retryAfterSeconds,
            httpStatus: err.httpStatus,
          };
        } else {
          outcome = { kind: 'failed', error: err?.message || String(err), retryable: true };
        }
      }
      if (fencedOut || entry.abandoned) return;
      try {
        await finish(this.db, job, outcome);
      } catch (err) {
        console.error(`[worker] finishAttempt failed for job ${job.id}; lease expiry will recover it`, err);
      }
    } finally {
      entry.clear();
      this.active.delete(job.id);
      if (this.active.size === 0) {
        const rs = this.idleResolvers;
        this.idleResolvers = [];
        rs.forEach((r) => r());
      }
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.stopping = true;
    clearInterval(this.pollTimer);
    clearInterval(this.schedulerTimer);
    clearInterval(this.reaperTimer);
    await this.db.collection('workers').updateOne({ id: this.id }, { $set: { status: 'draining' } }).catch(() => undefined);

    if (this.active.size > 0) {
      let deadline: NodeJS.Timeout | undefined;
      await Promise.race([
        new Promise<void>((r) => this.idleResolvers.push(r)),
        new Promise<void>((r) => {
          deadline = setTimeout(r, this.o.shutdownDeadlineMs);
        }),
      ]);
      clearTimeout(deadline);
    }
    for (const a of this.active.values()) a.ac.abort('shutdown');
    await Promise.allSettled([...this.inflight]);
    clearInterval(this.heartbeatTimer);
    await this.db
      .collection('workers')
      .updateOne({ id: this.id }, { $set: { status: 'offline', active_job_count: 0 } })
      .catch(() => undefined);
  }

  /** TEST ONLY: simulates a crash. Stops every timer and writes nothing more. */
  kill(): void {
    this.stopping = true;
    this.stopped = true;
    clearInterval(this.pollTimer);
    clearInterval(this.schedulerTimer);
    clearInterval(this.reaperTimer);
    clearInterval(this.heartbeatTimer);
    for (const a of this.active.values()) {
      a.abandoned = true;
      a.ac.abort('killed');
    }
  }
}
