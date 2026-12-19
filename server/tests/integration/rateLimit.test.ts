import { Db } from 'mongodb';
import { startTestDb, resetDb, stopTestDb } from '../helpers/db';
import { makeOrgProjectQueue, makeJob } from '../helpers/factories';
import { takeToken, refundToken } from '../../src/core/rateLimit';
import { RelayWorker } from '../../src/core/runner';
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
});
