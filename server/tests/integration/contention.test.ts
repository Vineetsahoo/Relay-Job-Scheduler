import { Db } from 'mongodb';
import { startTestDb, resetDb, stopTestDb } from '../helpers/db';
import { makeOrgProjectQueue, makeJob } from '../helpers/factories';
import { RelayWorker, RunnerOptions } from '../../src/core/runner';
import { reapExpiredLeases } from '../../src/core/reaper';
import { registerHandler, sleep } from '../../src/jobs/handlers';
import { SCHEMA_VERSION } from '../../src/db/migrations';

jest.setTimeout(60000);

const RETRY = {
  strategy: 'fixed',
  base_delay_seconds: 1,
  max_delay_seconds: 10,
  max_attempts: 3,
};

async function waitFor(cond: () => Promise<boolean> | boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitFor timed out');
}

describe('contention and crash recovery', () => {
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

  const mk = (name: string, over: Partial<RunnerOptions> = {}) => {
    const w = new RelayWorker(db, {
      name,
      concurrency: 5,
      pollIntervalMs: 20,
      heartbeatIntervalMs: 100,
      reaperIntervalMs: 100,
      renewIntervalMs: 100,
      shutdownDeadlineMs: 500,
      ...over,
    });
    workers.push(w);
    return w;
  };

  it('3 workers, 200 sleep(25ms) jobs across 3 queues with limits 1/2/3', async () => {
    // In-handler counters per queue: the handler's own view of concurrency, independent of the DB.
    const inflight = new Map<string, number>();
    const peak = new Map<string, number>();
    registerHandler('c_sleep', async (ctx) => {
      const q = ctx.payload.q as string;
      const n = (inflight.get(q) ?? 0) + 1;
      inflight.set(q, n);
      peak.set(q, Math.max(peak.get(q) ?? 0, n));
      try {
        // 25ms (not 5ms) so overlapping claims across workers can really reach the limit.
        await sleep(25, ctx.signal);
        return { result: { ok: true } };
      } finally {
        inflight.set(q, (inflight.get(q) ?? 1) - 1);
      }
    });
    const limits = [1, 2, 3];
    const queues: any[] = [];
    for (const limit of limits) {
      const { queue } = await makeOrgProjectQueue(db, {
        queue: { concurrency_limit: limit, running_count: 0 },
      });
      queues.push(queue);
    }
    const jobIds: string[] = [];
    for (let i = 0; i < 200; i++) {
      const job = await makeJob(db, queues[i % 3].id, {
        type: 'c_sleep',
        payload: { q: queues[i % 3].id },
        retry: RETRY,
        run_at: new Date(Date.now() - 1000),
      });
      jobIds.push(job.id);
    }

    const maxSeen = new Map<string, number>(queues.map((q) => [q.id, 0]));
    const samplerErrors: unknown[] = [];
    let sampling = true;
    let samplePromise: Promise<void> | undefined;
    const sampler = setInterval(() => {
      if (!sampling || samplePromise) return;
      samplePromise = (async () => {
        const rows = await db
          .collection('jobs')
          .aggregate([{ $match: { status: 'running' } }, { $group: { _id: '$queue_id', n: { $sum: 1 } } }])
          .toArray();
        for (const r of rows) maxSeen.set(r._id as string, Math.max(maxSeen.get(r._id as string) ?? 0, r.n));
      })()
        .catch((err) => {
          samplerErrors.push(err);
        })
        .finally(() => {
          samplePromise = undefined;
        });
    }, 10);

    try {
      const ws = [mk('c1'), mk('c2'), mk('c3')];
      for (const w of ws) await w.start();
      await waitFor(async () => (await db.collection('jobs').countDocuments({ status: 'completed' })) === 200, 45000);
    } finally {
      sampling = false;
      clearInterval(sampler);
      await samplePromise;
    }

    expect(samplerErrors).toEqual([]);
    // Handler-side peak: never above the limit, and it must reach it (else the check is vacuous).
    queues.forEach((q, i) => {
      expect(peak.get(q.id)).toBe(limits[i]);
    });
    // Second check: the DB view of running jobs.
    queues.forEach((q, i) => expect(maxSeen.get(q.id)!).toBeLessThanOrEqual(limits[i]));
    // Sanity: the sampler really observed work.
    expect(Math.max(...maxSeen.values())).toBeGreaterThan(0);

    for (const w of workers) await w.stop();
    for (const q of queues) {
      expect((await db.collection('queues').findOne({ id: q.id }))!.running_count).toBe(0);
    }
    expect(await db.collection('queue_slot_reservations').countDocuments({})).toBe(0);
    const execs = await db.collection('job_executions').find({}).toArray();
    expect(execs).toHaveLength(200);
    expect(execs.every((e) => e.status === 'completed')).toBe(true);
    expect(new Set(execs.map((e) => e.job_id))).toEqual(new Set(jobIds));
  });

  it('worker crash simulation: lost executions are retried to completion by another worker', async () => {
    let hang = true;
    registerHandler('c_hang_once', async () => {
      if (hang) await new Promise<void>(() => undefined); // never resolves
      return { result: { ok: true } };
    });
    const { queue } = await makeOrgProjectQueue(db, {
      queue: { concurrency_limit: 10, running_count: 0 },
    });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const j = await makeJob(db, queue.id, {
        type: 'c_hang_once',
        retry: RETRY,
        run_at: new Date(Date.now() - 1000),
      });
      ids.push(j.id);
    }

    const a = mk('crash-a');
    expect(await a.pollOnce()).toBe(5);
    await waitFor(async () => (await db.collection('jobs').countDocuments({ status: 'running' })) === 5);

    a.kill();
    hang = false;
    // Expire the leases (as if A died long ago) and reap.
    await db
      .collection('jobs')
      .updateMany({ status: 'running' }, { $set: { lease_expires_at: new Date(Date.now() - 60_000) } });
    expect(await reapExpiredLeases(db)).toBe(5);

    const b = mk('crash-b');
    await b.start();
    await waitFor(async () => (await db.collection('jobs').countDocuments({ status: 'completed' })) === 5, 30000);
    await waitFor(async () => (await db.collection('queues').findOne({ id: queue.id }))!.running_count === 0);

    for (const id of ids) {
      const execs = await db.collection('job_executions').find({ job_id: id }).sort({ started_at: 1 }).toArray();
      expect(execs.map((e) => e.status)).toEqual(['lost', 'completed']);
    }
    expect(await db.collection('queue_slot_reservations').countDocuments({})).toBe(0);
  });
});
