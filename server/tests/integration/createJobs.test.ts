import { Db } from 'mongodb';
import { startTestDb, resetDb, stopTestDb } from '../helpers/db';
import { makeOrgProjectQueue } from '../helpers/factories';
import { ensureIndexes } from '../../src/db/indexes';
import { buildJobDoc, DEFAULT_RETRY } from '../../src/core/jobDoc';
import { insertJob, insertJobs } from '../../src/core/createJobs';

describe('idempotent job creation', () => {
  let db: Db;
  beforeAll(async () => {
    db = await startTestDb();
    await ensureIndexes(db);
  }, 120000);
  afterAll(async () => {
    await stopTestDb();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  const mk = (queueId: string, key?: string) =>
    buildJobDoc({
      queueId,
      type: 'noop',
      payload: {},
      priority: 0,
      idempotencyKey: key,
      runAt: new Date(),
      retry: DEFAULT_RETRY,
      timeoutMs: 300000,
    });
  const count = (queueId: string) => db.collection('jobs').countDocuments({ queue_id: queueId });

  it('10 concurrent identical creates -> 1 doc, 9 deduplicated, no throw', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    const results = await Promise.all(Array.from({ length: 10 }, () => insertJob(db, mk(queue.id, 'same'))));
    expect(await count(queue.id)).toBe(1);
    expect(results.filter((r) => !r.deduplicated)).toHaveLength(1);
    expect(results.filter((r) => r.deduplicated)).toHaveLength(9);
    expect(new Set(results.map((r) => r.job.id)).size).toBe(1);
  });

  it('jobs without a key are never deduplicated', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    const a = await insertJob(db, mk(queue.id));
    const b = await insertJob(db, mk(queue.id));
    expect([a.deduplicated, b.deduplicated]).toEqual([false, false]);
    expect(await count(queue.id)).toBe(2);
  });

  it('batch with 2 new + 1 duplicate returns 3 rows in order, duplicate flagged', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    const first = await insertJob(db, mk(queue.id, 'dup'));
    const docs = [mk(queue.id, 'a'), mk(queue.id, 'dup'), mk(queue.id, 'b')];
    const rows = await insertJobs(db, docs);
    expect(rows.map((r) => r.deduplicated)).toEqual([false, true, false]);
    expect(rows[0].job.id).toBe(docs[0].id);
    expect(rows[1].job.id).toBe(first.job.id);
    expect(rows[2].job.id).toBe(docs[2].id);
    expect(await count(queue.id)).toBe(3);
  });

  it('same key twice inside one batch: second is deduplicated against the first', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    const docs = [mk(queue.id, 'x'), mk(queue.id), mk(queue.id, 'x')];
    const rows = await insertJobs(db, docs);
    expect(rows.map((r) => r.deduplicated)).toEqual([false, false, true]);
    expect(rows[2].job.id).toBe(docs[0].id);
    expect(await count(queue.id)).toBe(2);
  });

  it('a batch with no duplicates inserts everything', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    const rows = await insertJobs(db, [mk(queue.id, 'p'), mk(queue.id, 'q')]);
    expect(rows.every((r) => !r.deduplicated)).toBe(true);
    expect(await insertJobs(db, [])).toEqual([]);
  });

  it('re-throws a duplicate error that is not an idempotency collision', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    const a = { ...mk(queue.id), _id: 'same-id' } as any;
    const b = { ...mk(queue.id), _id: 'same-id' } as any;
    await expect(insertJobs(db, [a, b])).rejects.toThrow();
    await expect(insertJob(db, { ...mk(queue.id), _id: 'same-id' } as any)).rejects.toThrow();
  });
});
