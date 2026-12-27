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
import { reapExpiredLeases, repairSlots, reconcileSlotCounters } from './reaper';
import { DEFAULT_TIMEOUT_MS } from './constants';
import { materializeDue } from './cron';
import { takeToken, refundToken } from './rateLimit';
import { metrics, safeLabel } from './metrics';
import { jobLog } from './jobLog';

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
 *   - Rate limit (R5): reserveSlot's probe returns null for an empty queue, so polling
 *     one never touches the bucket. A token is taken only once a job is expected, and
 *     is refunded on every path where none runs: takeToken denied (nothing taken),
 *     claim null or throwing, a late claim released during stop(), and a running
 *     attempt released at shutdown. Each path refunds at most once.
 *   - Every worker runs the reaper and repairSlots; heartbeats use DB time.
 *   - stop() waits for any in-flight poll first; a job claimed after stop began
 *     is released immediately instead of being executed, so none is orphaned.
 *
 * Caveat: a handler that ignores its AbortSignal cannot be cancelled. Its slot
 * is freed at timeout/shutdown while the handler may still be running, so for
 * uncooperative handlers concurrency can briefly exceed the cap. ctx.log is a
 * no-op once the attempt is aborted or finished.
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
  deps?: { renewLease?: typeof renewLease; finishAttempt?: typeof finishAttempt; claimJob?: typeof claimJob };
}

/** Token bucket calls (rateLimit.ts) behind a mutable seam, so tests can inject failures. */
export const rateLimitHooks = {
  takeToken: (db: Db, queueId: string): Promise<boolean> => takeToken(db, queueId),
  refundToken: (db: Db, queueId: string): Promise<void> => refundToken(db, queueId),
};

/** Seam for the scheduler pass, so tests can swap it. Errors are caught by `tick`. */
export const cronHooks = {
  materializeDue: (db: Db): Promise<unknown> => materializeDue(db),
};

interface ActiveAttempt {
  ac: AbortController;
  abandoned: boolean;
  done: boolean;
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
  private started = false;
  private stopping = false;
  private stopPromise?: Promise<void>;
  private readonly polls = new Set<Promise<number>>();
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

  /** True between a successful start() and the beginning of stop(); used by the worker /health. */
  get isRunning(): boolean {
    return this.started && !this.stopping;
  }

  get activeCount(): number {
    return this.active.size;
  }

  async start(): Promise<void> {
    if (this.started) throw new Error('RelayWorker already started');
    this.started = true;
    try {
      await this.register();
    } catch (err) {
      this.started = false;
      throw err;
    }
    this.startTimers();
  }

  private async register(): Promise<void> {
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
  }

  private startTimers(): void {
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
    // Independent steps: a failure in one must not starve the others.
    const steps: Array<[string, () => Promise<unknown>]> = [
      ['leases', () => reapExpiredLeases(this.db)],
      ['slot_repair', () => repairSlots(this.db)],
      ['slot_reconcile', () => reconcileSlotCounters(this.db)],
    ];
    for (const [name, fn] of steps) {
      try {
        await fn();
      } catch (err) {
        metrics.reapErrors.inc({ step: name });
        console.error(JSON.stringify({ level: 'error', event: 'reap_step_failed', step: name, error: (err as Error)?.message }));
      }
    }
  }

  /** One poll cycle. Returns how many jobs were claimed (and started). */
  async pollOnce(): Promise<number> {
    const p = this.doPoll();
    this.polls.add(p);
    try {
      return await p;
    } finally {
      this.polls.delete(p);
    }
  }

  private async doPoll(): Promise<number> {
    if (this.stopping) return 0;
    let remaining = this.o.concurrency - this.active.size;
    if (remaining <= 0) return 0;
    const claim = this.o.deps?.claimJob ?? claimJob;
    const finish = this.o.deps?.finishAttempt ?? finishAttempt;
    const queues = await this.db.collection('queues').find({ is_paused: false }).sort({ priority: -1 }).toArray();
    let claimed = 0;
    for (const queue of queues) {
      while (remaining > 0 && !this.stopping) {
        const reservation = await reserveSlot(this.db, queue.id, this.id);
        if (!reservation) break;
        let tokenTaken = false;
        let job: ClaimedJob | null = null;
        try {
          if (!(await rateLimitHooks.takeToken(this.db, queue.id))) {
            await returnSlot(this.db, queue.id, reservation);
            break;
          }
          tokenTaken = true;
          metrics.claimAttempts.inc({ queue: safeLabel(queue.id) });
          job = await claim(this.db, queue.id, this.id, reservation);
        } catch (err) {
          jobLog('claim_error', { worker_id: this.id, queue_id: queue.id, error: err });
          await this.giveBack(queue, reservation, tokenTaken);
          break;
        }
        if (!job) {
          await this.giveBack(queue, reservation, true);
          break;
        }
        metrics.claims.inc({ queue: safeLabel(queue.id) });
        jobLog('claimed', { job_id: job.id, fence: job.fence, worker_id: this.id, queue_id: job.queue_id, attempt: (job.attempt_count ?? 0) + 1 });
        if (this.stopping) {
          // Claimed while stop() was draining: hand it straight back, never execute.
          try {
            await finish(this.db, job, { kind: 'released' });
          } catch (err) {
            jobLog('release_failed', { job_id: job.id, fence: job.fence, worker_id: this.id, queue_id: job.queue_id, kind: 'late_claim', error: err });
          }
          await rateLimitHooks.refundToken(this.db, queue.id).catch(() => undefined);
          break;
        }
        remaining--;
        claimed++;
        const p = this.execute({ ...job, queue_name: queue.name, project_id: queue.project_id } as ClaimedJob)
          .catch((err) => jobLog('execute_error', { job_id: job!.id, fence: job!.fence, worker_id: this.id, queue_id: job!.queue_id, error: err }))
          .finally(() => this.inflight.delete(p));
        this.inflight.add(p);
      }
    }
    return claimed;
  }

  /** Returns the slot (and the token, if taken); failures are logged, never thrown. */
  private async giveBack(queue: Record<string, any>, reservation: string, refund: boolean): Promise<void> {
    try {
      await returnSlot(this.db, queue.id, reservation);
    } catch (err) {
      jobLog('return_slot_failed', { worker_id: this.id, queue_id: queue.id, error: err });
    }
    if (!refund) return;
    try {
      await rateLimitHooks.refundToken(this.db, queue.id);
    } catch (err) {
      jobLog('refund_failed', { worker_id: this.id, queue_id: queue.id, error: err });
    }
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
    const entry: ActiveAttempt = { ac, abandoned: false, done: false, clear: () => undefined };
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
            metrics.leaseRenewalErrors.inc({ kind: 'fenced' });
            jobLog('lost', { job_id: job.id, fence: job.fence, worker_id: this.id, queue_id: job.queue_id, reason: 'fenced_out' });
            clearInterval(renewTimer);
            ac.abort('fenced_out');
          }
        })
        .catch((err) => {
          metrics.leaseRenewalErrors.inc({ kind: 'transient' });
          jobLog('lease_renewal_error', { job_id: job.id, fence: job.fence, worker_id: this.id, queue_id: job.queue_id, kind: 'transient', error: err });
        })
        .finally(() => {
          renewing = false;
        });
    }, this.o.renewIntervalMs || renewIntervalMs(job));
    let onAbort: (() => void) | undefined;
    // No-op once the attempt is aborted or finished; never rejects (a handler that
    // ignores its signal must not crash the process or write misattributed logs).
    const log = async (m: string, l: 'info' | 'warn' | 'error' = 'info'): Promise<void> => {
      if (ac.signal.aborted || entry.done) return;
      try {
        await this.log(job, m, l);
      } catch (err) {
        jobLog('log_write_failed', { job_id: job.id, fence: job.fence, worker_id: this.id, queue_id: job.queue_id, error: err });
      }
    };
    entry.clear = () => {
      clearTimeout(timeoutTimer);
      clearInterval(renewTimer);
      if (onAbort) ac.signal.removeEventListener('abort', onAbort);
    };

    try {
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error(`aborted: ${String(ac.signal.reason)}`));
        if (ac.signal.aborted) return onAbort();
        ac.signal.addEventListener('abort', onAbort, { once: true });
      });
      aborted.catch(() => undefined);

      let outcome: AttemptOutcome;
      try {
        const handler = getHandler(job.type);
        if (!handler) throw new Error(`No handler registered for job type '${job.type}'`);
        jobLog('started', { job_id: job.id, fence: job.fence, worker_id: this.id, queue_id: job.queue_id, attempt: (job.attempt_count ?? 0) + 1 });
        await log(`Attempt ${(job.attempt_count ?? 0) + 1} started by ${this.o.name}`);
        if (ac.signal.aborted) throw new Error(`aborted: ${String(ac.signal.reason)}`);
        const handlerPromise = Promise.resolve().then(() =>
          handler({
            jobId: job.id,
            attempt: (job.attempt_count ?? 0) + 1,
            queueName: (job as any).queue_name ?? '',
            projectId: (job as any).project_id ?? '',
            payload: job.payload,
            signal: ac.signal,
            log,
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
        const res = await finish(this.db, job, outcome);
        if (res === 'fenced_out') {
          jobLog('lost', { job_id: job.id, fence: job.fence, worker_id: this.id, queue_id: job.queue_id, reason: 'fenced_out' });
        }
        // A job handed back at shutdown never really ran: its start token goes back too.
        if (outcome.kind === 'released' && res === 'applied') {
          await rateLimitHooks.refundToken(this.db, job.queue_id).catch((err) => jobLog('refund_failed', { job_id: job.id, fence: job.fence, worker_id: this.id, queue_id: job.queue_id, error: err }));
        }
      } catch (err) {
        jobLog('finish_failed', { job_id: job.id, fence: job.fence, worker_id: this.id, queue_id: job.queue_id, kind: outcome.kind, error: err });
      }
    } finally {
      entry.done = true;
      entry.clear();
      this.active.delete(job.id);
      if (this.active.size === 0) {
        const rs = this.idleResolvers;
        this.idleResolvers = [];
        rs.forEach((r) => r());
      }
    }
  }

  /** Waits for the promises, but never longer than shutdownDeadlineMs; stragglers fall back to the reaper. */
  private async boundedWait(ps: Set<Promise<unknown>>): Promise<void> {
    let t: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.allSettled(ps),
        new Promise<void>((r) => {
          t = setTimeout(r, this.o.shutdownDeadlineMs);
        }),
      ]);
    } finally {
      clearTimeout(t);
    }
  }

  /** Idempotent: repeated calls return the same promise. */
  stop(): Promise<void> {
    return (this.stopPromise ??= this.doStop());
  }

  private async doStop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.pollTimer);
    clearInterval(this.schedulerTimer);
    clearInterval(this.reaperTimer);
    // A poll mid-claim must finish first: its job is then released, never orphaned.
    await this.boundedWait(this.polls);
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
    await this.boundedWait(this.inflight);
    // Heartbeats kept running while draining; stop them and let an in-flight one land
    // before writing 'offline' so it cannot overwrite it.
    clearInterval(this.heartbeatTimer);
    await this.boundedWait(this.inflight);
    await this.db
      .collection('workers')
      .updateOne({ id: this.id }, { $set: { status: 'offline', active_job_count: 0 } })
      .catch(() => undefined);
  }

  /** TEST ONLY: simulates a crash. Stops every timer and writes nothing more. */
  kill(): void {
    this.stopping = true;
    this.stopPromise ??= Promise.resolve();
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
