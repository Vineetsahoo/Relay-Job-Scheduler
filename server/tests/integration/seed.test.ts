import { Db } from 'mongodb';
import { startTestDb, resetDb, stopTestDb } from '../helpers/db';
import { seed } from '../../src/seed';
import { reapExpiredLeases, repairSlots, reconcileSlotCounters } from '../../src/core/reaper';

jest.setTimeout(120000);

describe('seed then reap', () => {
  let db: Db;
  beforeAll(async () => {
    db = await startTestDb();
  }, 120000);
  afterAll(async () => {
    await stopTestDb();
  });
  beforeEach(async () => {
    await resetDb(db);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('seeded jobs carry v2 fields and the reaper leaves seeded running jobs alone', async () => {
    await seed(db, { force: true });
    const running = await db.collection('jobs').countDocuments({ status: 'running' });
    expect(running).toBeGreaterThan(0);
    const sample = (await db.collection('jobs').findOne({ status: 'running' }))!;
    expect(sample).toMatchObject({ fence: expect.any(Number), retry: expect.any(Object), timeout_ms: 300000 });
    expect(sample.lease_expires_at.getTime()).toBeGreaterThan(Date.now());

    expect(await reapExpiredLeases(db)).toBe(0);
    expect(await repairSlots(db)).toEqual({ orphanedReleased: 0, deadWorkerReleased: 0 });
    expect(await reconcileSlotCounters(db)).toBe(0);
    expect(await db.collection('jobs').countDocuments({ status: 'running' })).toBe(running);
    const counters = await db.collection('queues').aggregate([{ $group: { _id: null, n: { $sum: '$running_count' } } }]).toArray();
    expect(counters[0].n).toBe(running);
  });

  it('a seeded running job whose lease later expires is reaped normally', async () => {
    await seed(db, { force: true });
    const j = (await db.collection('jobs').findOne({ status: 'running' }))!;
    await db.collection('jobs').updateOne({ id: j.id }, { $set: { lease_expires_at: new Date(Date.now() - 60_000) } });
    expect(await reapExpiredLeases(db)).toBe(1);
    expect(['retrying', 'dead_letter']).toContain((await db.collection('jobs').findOne({ id: j.id }))!.status);
  });
});
