import { Db } from 'mongodb';
import { startTestDb, resetDb, stopTestDb } from '../helpers/db';
import { makeOrgProjectQueue, makeJob } from '../helpers/factories';
import { takeToken, refundToken } from '../../src/core/rateLimit';
import { RelayWorker } from '../../src/core/runner';
import { claimJob } from '../../src/core/claim';
import { registerHandler, sleep } from '../../src/jobs/handlers';
import { SCHEMA_VERSION } from '../../src/db/migrations';
import { ensureIndexes } from '../../src/db/indexes';

async function waitFor(cond: () => Promise<boolean> | boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('waitFor timed out');
}

describe('queue token bucket (6.1)', () => {
  let db: Db;
  const workers: RelayWorker[] = [];
  beforeAll(async () => {
    db = await startTestDb();
    await ensureIndexes(db);
  }, 120000);
  afterAll(async () => {
    await stopTestDb();
  });
  beforeEach(async () => {
    await resetDb(db);
    await db.collection('meta').insertOne({ key: 'schema_version', value: SCHEMA_VERSION });
  });
  afterEach(async () => {
    for (const w of workers.splice(0)) await w.stop();
  });

  const mkQueue = async (rate_limit: { max: number; per_seconds: number } | null, extra: Record<string, unknown> = {}) =>
    (await makeOrgProjectQueue(db, { queue: { rate_limit, running_count: 0, default_timeout_seconds: 300, ...extra } })).queue;
  const getQueue = (id: string) => db.collection('queues').findOne({ id }) as Promise<any>;
  const mkWorker = (concurrency = 10) => {
    const w = new RelayWorker(db, {
      name: 'rl',
      concurrency,
      pollIntervalMs: 50,
      heartbeatIntervalMs: 200,
      reaperIntervalMs: 200,
      renewIntervalMs: 100,
      shutdownDeadlineMs: 200,
    });
    workers.push(w);
    return w;
  };

  it('max 10 per 1s: 10 takes succeed, 11th fails', async () => {
    // A long window keeps refill negligible, so the count is exact on a slow CI box.
    const q = await mkQueue({ max: 10, per_seconds: 3600 });
    for (let i = 0; i < 10; i++) expect(await takeToken(db, q.id)).toBe(true);
    expect(await takeToken(db, q.id)).toBe(false);
  });

  it('refills after 1s', async () => {
    const q = await mkQueue({ max: 10, per_seconds: 1 });
    for (let i = 0; i < 10; i++) await takeToken(db, q.id);
    // Drain whatever refilled while the loop ran, then expect a token to come back.
    while (await takeToken(db, q.id)) {
      /* drain */
    }
    await waitFor(() => takeToken(db, q.id), 5000);
  });

  it('empty-queue polling does not drain tokens (R5)', async () => {
    const q = await mkQueue({ max: 10, per_seconds: 3600 }, { concurrency_limit: 10 });
    registerHandler('rl_quick', async () => undefined);
    const w = mkWorker();
    await w.start();
    await new Promise((r) => setTimeout(r, 1500)); // many empty polls
    const after = await getQueue(q.id);
    expect(after.tokens === undefined || after.tokens >= 10).toBe(true);

    for (let i = 0; i < 10; i++) await makeJob(db, q.id, { type: 'rl_quick', run_at: new Date(Date.now() - 1000) });
    // The window is an hour, so nothing refills: all 10 only start if no token was lost.
    await waitFor(async () => (await db.collection('jobs').countDocuments({ queue_id: q.id, status: 'completed' })) === 10);
  });

  it('null rate_limit unaffected', async () => {
    const q = await mkQueue(null);
    for (let i = 0; i < 25; i++) expect(await takeToken(db, q.id)).toBe(true);
    await refundToken(db, q.id);
    const after = await getQueue(q.id);
    expect(after.tokens).toBeUndefined();
    expect(after.refilled_at).toBeUndefined();
  });

  it('concurrent takes never overdraw', async () => {
    const q = await mkQueue({ max: 10, per_seconds: 3600 });
    const results = await Promise.all(Array.from({ length: 50 }, () => takeToken(db, q.id)));
    expect(results.filter(Boolean)).toHaveLength(10);
  });

  it('a missing bucket starts full, refund is capped at max, and lowering max clamps', async () => {
    const q = await mkQueue({ max: 3, per_seconds: 3600 });
    await refundToken(db, q.id);
    expect((await getQueue(q.id)).tokens).toBe(3);
    expect(await takeToken(db, q.id)).toBe(true);
    await refundToken(db, q.id);
    await refundToken(db, q.id);
    expect((await getQueue(q.id)).tokens).toBe(3);

    await db.collection('queues').updateOne({ id: q.id }, { $set: { rate_limit: { max: 1, per_seconds: 3600 } } });
    expect(await takeToken(db, q.id)).toBe(true);
    expect(await takeToken(db, q.id)).toBe(false);
  });

  it('a job released at shutdown gives its token back', async () => {
    registerHandler('rl_long', async (ctx) => {
      await sleep(10_000, ctx.signal);
    });
    const q = await mkQueue({ max: 5, per_seconds: 3600 });
    await makeJob(db, q.id, { type: 'rl_long', run_at: new Date(Date.now() - 1000) });
    const w = mkWorker();
    expect(await w.pollOnce()).toBe(1);
    expect((await getQueue(q.id)).tokens).toBe(4);
    await w.stop();
    expect((await getQueue(q.id)).tokens).toBe(5);
  });

  it('a token taken for a claim that comes back empty is refunded', async () => {
    const q = await mkQueue({ max: 5, per_seconds: 3600 });
    await makeJob(db, q.id, { type: 'rl_quick', run_at: new Date(Date.now() - 1000) });
    const w = new RelayWorker(db, {
      name: 'rl-null',
      concurrency: 2,
      pollIntervalMs: 50,
      heartbeatIntervalMs: 200,
      shutdownDeadlineMs: 100,
      deps: { claimJob: async () => null },
    });
    workers.push(w);
    expect(await w.pollOnce()).toBe(0);
    expect((await getQueue(q.id)).tokens).toBe(5);
    expect((await getQueue(q.id)).running_count).toBe(0);
  });

  /** Seeds the bucket relative to the DATABASE clock, so the test never compares clocks. */
  const seedBucket = (id: string, tokens: number, agoMs: number) =>
    db.collection('queues').updateOne({ id }, [
      { $set: { tokens: { $literal: tokens }, refilled_at: { $subtract: ['$$NOW', agoMs] } } },
    ]);
  const takeAll = async (id: string, cap = 100) => {
    let n = 0;
    while (n < cap && (await takeToken(db, id))) n++;
    return n;
  };

  it('refills at max/per_seconds: 2.2s at 1 token/s yields exactly 2 takes', async () => {
    // 2.2 tokens: the 3rd take needs 0.8s of CI stall to flip, a 100x rate bug gives 10.
    const q = await mkQueue({ max: 10, per_seconds: 10 });
    await seedBucket(q.id, 0, 2200);
    expect(await takeAll(q.id)).toBe(2);
  });

  it('an idle bucket clamps at max', async () => {
    const q = await mkQueue({ max: 5, per_seconds: 3600 });
    await seedBucket(q.id, 0, 24 * 3600 * 1000);
    expect(await takeAll(q.id)).toBe(5);
  });

  it('throttles end to end: max 2 per hour, 5 runnable jobs, exactly 2 complete', async () => {
    registerHandler('rl_quick', async () => undefined);
    const q = await mkQueue({ max: 2, per_seconds: 3600 }, { concurrency_limit: 5 });
    for (let i = 0; i < 5; i++) await makeJob(db, q.id, { type: 'rl_quick', run_at: new Date(Date.now() - 1000) });
    const w = mkWorker(5);
    await w.start();
    const count = (status: string) => db.collection('jobs').countDocuments({ queue_id: q.id, status });
    await waitFor(async () => (await count('completed')) === 2);
    await new Promise((r) => setTimeout(r, 600)); // many more polls: a third job must not start
    expect(await count('completed')).toBe(2);
    expect(await count('queued')).toBe(3);
    await waitFor(async () => (await getQueue(q.id)).running_count === 0);
  });

  it('a claim that throws after a take refunds the token exactly once and returns the slot', async () => {
    const q = await mkQueue({ max: 5, per_seconds: 3600 });
    await makeJob(db, q.id, { type: 'rl_quick', run_at: new Date(Date.now() - 1000) });
    await seedBucket(q.id, 2, 0); // below max, so a double refund would be visible
    const w = new RelayWorker(db, {
      name: 'rl-throw',
      concurrency: 2,
      pollIntervalMs: 50,
      heartbeatIntervalMs: 200,
      shutdownDeadlineMs: 100,
      deps: {
        claimJob: async () => {
          throw new Error('claim boom');
        },
      },
    });
    workers.push(w);
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await w.pollOnce()).toBe(0);
    } finally {
      spy.mockRestore();
    }
    const after = await getQueue(q.id);
    expect(after.tokens).toBeCloseTo(2, 1); // 2 - 1 + 1, plus a negligible refill
    expect(after.tokens).toBeLessThan(2.5);
    expect(after.running_count).toBe(0);
    expect(await db.collection('queue_slot_reservations').countDocuments({ queue_id: q.id })).toBe(0);
  });

  it('a job claimed while stop() is draining is released and its token refunded once', async () => {
    const q = await mkQueue({ max: 5, per_seconds: 3600 });
    const job = await makeJob(db, q.id, { type: 'rl_quick', run_at: new Date(Date.now() - 1000) });
    await seedBucket(q.id, 2, 0);
    let w!: RelayWorker;
    w = new RelayWorker(db, {
      name: 'rl-late',
      concurrency: 2,
      pollIntervalMs: 50,
      heartbeatIntervalMs: 200,
      shutdownDeadlineMs: 2000,
      deps: {
        claimJob: async (d, queueId, workerId, reservation) => {
          void w.stop(); // sets `stopping` synchronously; the claim below then lands "late"
          return claimJob(d, queueId, workerId, reservation);
        },
      },
    });
    workers.push(w);
    expect(await w.pollOnce()).toBe(0);
    await w.stop();
    const after = await getQueue(q.id);
    expect(after.tokens).toBeCloseTo(2, 1);
    expect(after.tokens).toBeLessThan(2.5);
    expect(after.running_count).toBe(0);
    const j = (await db.collection('jobs').findOne({ id: job.id })) as any;
    expect(j.status).toBe('queued');
    expect(j.release_count).toBe(1);
  });
});
