import { Db } from 'mongodb';
import { startTestDb, resetDb, stopTestDb } from '../helpers/db';
import { makeOrgProjectQueue, makeJob } from '../helpers/factories';
import { RelayWorker, RunnerOptions, rateLimitHooks } from '../../src/core/runner';
import { reserveSlot } from '../../src/core/slots';
import { claimJob } from '../../src/core/claim';
import { renewLease } from '../../src/core/lease';
import { registerHandler, NonRetryableError, sleep } from '../../src/jobs/handlers';
import { SCHEMA_VERSION } from '../../src/db/migrations';
import { leakedTimers } from '../helpers/timers';

const RETRY = { strategy: 'fixed', base_delay_seconds: 10, max_delay_seconds: 100, max_attempts: 3 };

async function waitFor(cond: () => Promise<boolean> | boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitFor timed out');
}

describe('RelayWorker', () => {
  let db: Db;
  let workers: RelayWorker[] = [];
  beforeAll(async () => {
    db = await startTestDb();
  }, 120000);
  afterAll(async () => {
    await stopTestDb();
  });
  beforeEach(async () => {
    await resetDb(db);
    await db.collection('meta').insertOne({ key: 'schema_version', value: SCHEMA_VERSION });
  });
  afterEach(async () => {
    for (const w of workers) await w.stop();
    workers = [];
  });

  const mk = (over: Partial<RunnerOptions> = {}) => {
    const w = new RelayWorker(db, {
      name: 't',
      concurrency: 5,
      pollIntervalMs: 50,
      heartbeatIntervalMs: 50,
      reaperIntervalMs: 50,
      renewIntervalMs: 30,
      shutdownDeadlineMs: 100,
      ...over,
    });
    workers.push(w);
    return w;
  };
  const getJob = (id: string) => db.collection('jobs').findOne({ id }) as Promise<any>;
  const runningCount = async (qid: string) => (await db.collection('queues').findOne({ id: qid }))!.running_count;

  async function claim(w: RelayWorker, queue: any, type: string, over: Record<string, unknown> = {}) {
    await makeJob(db, queue.id, {
      type,
      run_at: new Date(Date.now() - 1000),
      retry: RETRY,
      ...over,
    });
    const res = (await reserveSlot(db, queue.id, w.id))!;
    const claimed = (await claimJob(db, queue.id, w.id, res))!;
    expect(claimed).not.toBeNull();
    return claimed;
  }

  it('timeout aborts the handler and clears timers (B5)', async () => {
    let sawAborted = false;
    registerHandler('t_timeout', async (ctx) => {
      await new Promise<void>((r) => ctx.signal.addEventListener('abort', () => r()));
      sawAborted = ctx.signal.aborted;
    });
    const { queue } = await makeOrgProjectQueue(db);
    const w = mk();
    const claimed = await claim(w, queue, 't_timeout', { timeout_ms: 200 });
    // Only timers created while the attempt runs are counted, so unrelated pollers or keep-alives cannot flake this.
    const { leaked } = await leakedTimers(() => w.execute(claimed));
    expect(sawAborted).toBe(true);
    const job = await getJob(claimed.id);
    expect(job.status).toBe('retrying');
    expect(job.error).toBe('Job timed out after 200ms');
    expect(leaked).toBe(0);
    expect(w.activeCount).toBe(0);
  });

  it('a handler that ignores the signal still times out', async () => {
    registerHandler('t_ignore', () => new Promise(() => undefined));
    const { queue } = await makeOrgProjectQueue(db);
    const w = mk();
    const claimed = await claim(w, queue, 't_ignore', { timeout_ms: 100 });
    await w.execute(claimed);
    expect((await getJob(claimed.id)).status).toBe('retrying');
    expect(await runningCount(queue.id)).toBe(0);
  });

  it('NonRetryableError -> dead_letter on first attempt', async () => {
    registerHandler('t_nonretry', async () => {
      throw new NonRetryableError('nope', { reason: 'bad_input' });
    });
    const { queue } = await makeOrgProjectQueue(db);
    const w = mk();
    const claimed = await claim(w, queue, 't_nonretry');
    await w.execute(claimed);
    const job = await getJob(claimed.id);
    expect(job.status).toBe('dead_letter');
    expect(job.attempt_count).toBe(1);
    const dlq = await db.collection('dead_letter_entries').findOne({ original_job_id: claimed.id });
    expect(dlq?.reason).toBe('bad_input');
    expect(await runningCount(queue.id)).toBe(0);
  });

  it('stop() past deadline releases running jobs to queued without consuming an attempt (B11)', async () => {
    registerHandler('t_long', async (ctx) => {
      await sleep(10_000, ctx.signal);
    });
    const { queue } = await makeOrgProjectQueue(db);
    const w = mk({ shutdownDeadlineMs: 100 });
    const job = await makeJob(db, queue.id, { type: 't_long', retry: RETRY, run_at: new Date(Date.now() - 1000) });
    expect(await w.pollOnce()).toBe(1);
    await waitFor(() => w.activeCount === 1);
    await w.stop();
    const after = await getJob(job.id);
    expect(after.status).toBe('queued');
    expect(after.attempt_count).toBe(0);
    expect(after.release_count).toBe(1);
    expect(await runningCount(queue.id)).toBe(0);
    // stop() waits for in-flight executions only up to the (here 100 ms) deadline; the entry is
    // removed in execute()'s finally, which can land a tick later on a slow runner.
    await waitFor(() => w.activeCount === 0);
    expect(await w.pollOnce()).toBe(0); // stopped: no further claims
  });

  it('transient renewal error does not abort (R6)', async () => {
    registerHandler('t_slow', async (ctx) => {
      await sleep(300, ctx.signal);
      return { result: { ok: true } };
    });
    const { queue } = await makeOrgProjectQueue(db);
    let calls = 0;
    const w = mk({
      deps: {
        renewLease: async (d, j) => {
          if (calls++ === 0) throw new Error('transient');
          return renewLease(d, j);
        },
      },
    });
    const claimed = await claim(w, queue, 't_slow');
    await w.execute(claimed);
    expect((await getJob(claimed.id)).status).toBe('completed');
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('fenced_out renewal aborts and writes nothing', async () => {
    let sawAborted = false;
    registerHandler('t_fenced', async (ctx) => {
      await new Promise<void>((r) => ctx.signal.addEventListener('abort', () => r()));
      sawAborted = ctx.signal.reason === 'fenced_out';
      return { result: 'late' };
    });
    const { queue } = await makeOrgProjectQueue(db);
    const w = mk();
    const claimed = await claim(w, queue, 't_fenced');
    await db.collection('jobs').updateOne({ id: claimed.id }, { $inc: { fence: 1 } });
    await w.execute(claimed);
    expect(sawAborted).toBe(true);
    const job = await getJob(claimed.id);
    expect(job.status).toBe('running');
    expect(job.fence).toBe(claimed.fence + 1);
    const exec = await db.collection('job_executions').findOne({ id: claimed.execution_id });
    expect(exec?.status).toBe('running');
    expect(await db.collection('dead_letter_entries').countDocuments()).toBe(0);
  });

  it('pause during run lets running jobs finish and blocks new claims (Review Focus 5)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    registerHandler('t_gate', async () => {
      await gate;
    });
    const { queue } = await makeOrgProjectQueue(db);
    for (let i = 0; i < 2; i++) await makeJob(db, queue.id, { type: 't_gate', retry: RETRY, run_at: new Date(Date.now() - 1000) });
    const w = mk();
    expect(await w.pollOnce()).toBe(2);
    await db.collection('queues').updateOne({ id: queue.id }, { $set: { is_paused: true } });
    release();
    await waitFor(async () => w.activeCount === 0 && (await runningCount(queue.id)) === 0);
    expect(await db.collection('jobs').countDocuments({ status: 'completed' })).toBe(2);
    await makeJob(db, queue.id, { type: 't_gate', retry: RETRY, run_at: new Date(Date.now() - 1000) });
    expect(await w.pollOnce()).toBe(0);
    await db.collection('queues').updateOne({ id: queue.id }, { $set: { is_paused: false } });
    expect(await w.pollOnce()).toBe(1);
    await waitFor(async () => w.activeCount === 0 && (await runningCount(queue.id)) === 0);
  });

  it('worker refuses to start on schema v1 (R2)', async () => {
    await db.collection('meta').deleteMany({});
    const w = mk();
    await expect(w.start()).rejects.toThrow(/schema is v1/);
    expect(await db.collection('workers').countDocuments()).toBe(0);
  });

  it('heartbeat writes last_heartbeat_at and a worker_heartbeats row', async () => {
    const w = mk();
    await w.start();
    await db.collection('workers').updateOne({ id: w.id }, { $set: { last_heartbeat_at: new Date(0) } });
    await waitFor(async () => ((await db.collection('workers').findOne({ id: w.id }))!.last_heartbeat_at as Date).getTime() > 1000);
    await waitFor(async () => (await db.collection('worker_heartbeats').countDocuments({ worker_id: w.id })) > 0);
  });

  it('the periodic reaper reclaims expired leases', async () => {
    registerHandler('t_noop', async () => undefined);
    const { queue } = await makeOrgProjectQueue(db);
    const other = mk();
    const claimed = await claim(other, queue, 't_noop');
    await db.collection('jobs').updateOne({ id: claimed.id }, { $set: { lease_expires_at: new Date(Date.now() - 60_000) } });
    const w = mk();
    await w.start();
    await waitFor(async () => (await getJob(claimed.id)).status === 'retrying');
    // Slot release is a follow-up after the fenced status write, so poll for it.
    await waitFor(async () => (await runningCount(queue.id)) === 0);
  });

  it('full loop: start() polls, runs and completes a job; kill() writes nothing further', async () => {
    registerHandler('t_ok', async () => ({ result: { done: 1 }, httpStatus: 200 }));
    const { queue } = await makeOrgProjectQueue(db);
    const job = await makeJob(db, queue.id, { type: 't_ok', retry: RETRY, run_at: new Date(Date.now() - 1000) });
    const w = mk();
    await w.start();
    await waitFor(async () => (await getJob(job.id)).status === 'completed');
    await waitFor(() => w.activeCount === 0);
    expect((await getJob(job.id)).result).toEqual({ done: 1 });
    w.kill();
    expect(w.activeCount).toBe(0);
  });

  describe('slot hygiene and shutdown races', () => {
    const reservations = () => db.collection('queue_slot_reservations').countDocuments();
    const runnable = async () => {
      const { queue } = await makeOrgProjectQueue(db);
      const job = await makeJob(db, queue.id, { type: 't_ok2', retry: RETRY, run_at: new Date(Date.now() - 1000) });
      return { queue, job };
    };
    beforeAll(() => registerHandler('t_ok2', async () => undefined));

    it('claim returning null returns the slot', async () => {
      const { queue } = await runnable();
      const w = mk({ deps: { claimJob: async () => null } });
      expect(await w.pollOnce()).toBe(0);
      expect(await runningCount(queue.id)).toBe(0);
      expect(await reservations()).toBe(0);
    });

    it('claim throwing returns the slot', async () => {
      const { queue } = await runnable();
      const w = mk({
        deps: {
          claimJob: async () => {
            throw new Error('boom');
          },
        },
      });
      const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        expect(await w.pollOnce()).toBe(0);
      } finally {
        spy.mockRestore();
      }
      expect(await runningCount(queue.id)).toBe(0);
      expect(await reservations()).toBe(0);
    });

    it('takeToken throwing returns the slot; a taken token is refunded when claim returns null', async () => {
      const { queue } = await runnable();
      const orig = { ...rateLimitHooks };
      const refunds: number[] = [];
      const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        rateLimitHooks.takeToken = async () => {
          throw new Error('bucket down');
        };
        rateLimitHooks.refundToken = async () => {
          refunds.push(1);
        };
        expect(await mk().pollOnce()).toBe(0);
        expect(await runningCount(queue.id)).toBe(0);
        expect(refunds).toHaveLength(0);

        rateLimitHooks.takeToken = async () => true;
        expect(await mk({ deps: { claimJob: async () => null } }).pollOnce()).toBe(0);
        expect(refunds).toHaveLength(1);
        expect(await runningCount(queue.id)).toBe(0);
      } finally {
        Object.assign(rateLimitHooks, orig);
        spy.mockRestore();
      }
    });

    it('stop() called twice returns the same result and is safe', async () => {
      registerHandler('t_long2', async (ctx) => {
        await sleep(10_000, ctx.signal);
      });
      const { queue } = await makeOrgProjectQueue(db);
      const job = await makeJob(db, queue.id, { type: 't_long2', retry: RETRY, run_at: new Date(Date.now() - 1000) });
      const w = mk({ shutdownDeadlineMs: 50 });
      await w.pollOnce();
      await waitFor(() => w.activeCount === 1);
      const [a, b] = [w.stop(), w.stop()];
      expect(a).toBe(b);
      await Promise.all([a, b]);
      await w.stop();
      const after = await getJob(job.id);
      expect(after).toMatchObject({ status: 'queued', attempt_count: 0, release_count: 1 });
      expect(await runningCount(queue.id)).toBe(0);
    });

    it('stop() is bounded by shutdownDeadlineMs when a poll hangs', async () => {
      await runnable();
      const w = mk({ shutdownDeadlineMs: 150, deps: { claimJob: () => new Promise(() => undefined) } });
      await w.start();
      void w.pollOnce().catch(() => undefined);
      await waitFor(async () => (await reservations()) >= 1);
      const t0 = Date.now();
      await w.stop();
      expect(Date.now() - t0).toBeLessThan(1500);
      expect((await db.collection('workers').findOne({ id: w.id }))!.status).toBe('offline');
    });

    it('start() can be retried after the registration write fails', async () => {
      const w = mk();
      const real = db.collection.bind(db);
      let failed = false;
      const spy = jest.spyOn(db, 'collection').mockImplementation(((name: string) => {
        if (name === 'workers' && !failed) {
          failed = true;
          throw new Error('write failed');
        }
        return real(name);
      }) as typeof db.collection);
      await expect(w.start()).rejects.toThrow('write failed');
      spy.mockRestore();
      await w.start();
    });

    it('start() twice is rejected', async () => {
      const w = mk();
      await w.start();
      await expect(w.start()).rejects.toThrow(/already started/);
    });

    it('a job claimed while stop() is draining is released, not orphaned', async () => {
      const { queue, job } = await runnable();
      let entered!: () => void;
      const inClaim = new Promise<void>((r) => (entered = r));
      let proceed!: () => void;
      const gate = new Promise<void>((r) => (proceed = r));
      const w = mk({
        deps: {
          claimJob: async (...args) => {
            entered();
            await gate;
            return claimJob(...args);
          },
        },
      });
      const poll = w.pollOnce();
      await inClaim;
      const stopP = w.stop();
      proceed();
      await Promise.all([poll, stopP]);
      const after = await getJob(job.id);
      expect(after).toMatchObject({ status: 'queued', attempt_count: 0, release_count: 1 });
      expect(await runningCount(queue.id)).toBe(0);
      expect(await reservations()).toBe(0);
    });

    it('ctx.log after abort is a no-op and never rejects', async () => {
      let lateLog: Promise<void> | undefined;
      let finish!: () => void;
      const gate = new Promise<void>((r) => (finish = r));
      registerHandler('t_late_log', async (ctx) => {
        await gate;
        lateLog = ctx.log('late');
      });
      const { queue } = await makeOrgProjectQueue(db);
      const w = mk();
      const claimed = await claim(w, queue, 't_late_log', { timeout_ms: 100 });
      await w.execute(claimed);
      finish();
      await waitFor(() => lateLog !== undefined);
      await expect(lateLog).resolves.toBeUndefined();
      expect(await db.collection('job_logs').countDocuments({ job_id: claimed.id, message: 'late' })).toBe(0);
    });
  });
});
