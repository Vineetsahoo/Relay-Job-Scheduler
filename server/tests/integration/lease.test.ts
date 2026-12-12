import { Db } from 'mongodb';
import { startTestDb, resetDb, stopTestDb } from '../helpers/db';
import { makeOrgProjectQueue, makeJob } from '../helpers/factories';
import { reserveSlot } from '../../src/core/slots';
import { claimJob } from '../../src/core/claim';
import { renewLease } from '../../src/core/lease';

describe('renewLease', () => {
  let db: Db;
  beforeAll(async () => {
    db = await startTestDb();
  }, 120000);
  afterAll(async () => {
    await stopTestDb();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  async function setup() {
    const { queue } = await makeOrgProjectQueue(db, { queue: { running_count: 0, concurrency_limit: 5 } });
    const job = await makeJob(db, queue.id, { run_at: new Date(Date.now() - 1000), timeout_ms: 60000 });
    const reservation = (await reserveSlot(db, queue.id, 'w1'))!;
    const claimed = (await claimJob(db, queue.id, 'w1', reservation))!;
    expect(claimed).not.toBeNull();
    return { job, claimed };
  }
  const getJob = (id: string) => db.collection('jobs').findOne({ id });

  it('moves lease_expires_at forward on the db clock', async () => {
    const { job, claimed } = await setup();
    const stale = new Date(Date.now() - 60_000);
    await db.collection('jobs').updateOne({ id: job.id }, { $set: { lease_expires_at: stale } });
    expect(await renewLease(db, claimed)).toBe('renewed');
    const after = (await getJob(job.id))!;
    expect(after.lease_expires_at.getTime()).toBeGreaterThan(Date.now() + 60000);
    expect(after.status).toBe('running');
    expect(after.fence).toBe(claimed.fence);
  });

  it('returns fenced_out after the fence is bumped', async () => {
    const { job, claimed } = await setup();
    await db.collection('jobs').updateOne({ id: job.id }, { $inc: { fence: 1 } });
    const before = (await getJob(job.id))!.lease_expires_at;
    expect(await renewLease(db, claimed)).toBe('fenced_out');
    expect((await getJob(job.id))!.lease_expires_at).toEqual(before);
  });

  it('returns fenced_out after the job is cancelled', async () => {
    const { job, claimed } = await setup();
    await db.collection('jobs').updateOne({ id: job.id }, { $set: { status: 'cancelled' } });
    expect(await renewLease(db, claimed)).toBe('fenced_out');
  });
});
