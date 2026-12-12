import { Db } from 'mongodb';
import { startTestDb, resetDb, stopTestDb } from '../helpers/db';
import { makeOrgProjectQueue, makeJob } from '../helpers/factories';
import { reserveSlot, attachReservation, returnSlot, releaseSlotForJob } from '../../src/core/slots';

describe('queue slots', () => {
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

  const runningCount = async (queueId: string) =>
    (await db.collection('queues').findOne({ id: queueId }))?.running_count;
  const reservations = (queueId: string) =>
    db.collection('queue_slot_reservations').countDocuments({ queue_id: queueId });

  async function setup(overrides: Record<string, unknown> = {}, jobs = 1) {
    const { queue } = await makeOrgProjectQueue(db, {
      queue: { running_count: 0, ...overrides },
    });
    for (let i = 0; i < jobs; i++) await makeJob(db, queue.id, { run_at: new Date(Date.now() - 1000) });
    return queue;
  }

  it('never exceeds concurrency_limit under contention', async () => {
    const queue = await setup({ concurrency_limit: 2 }, 10);
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => reserveSlot(db, queue.id, `worker-${i}`))
    );
    const granted = results.filter((r) => r !== null);
    expect(granted).toHaveLength(2);
    expect(new Set(granted).size).toBe(2);
    expect(await runningCount(queue.id)).toBe(2);
    expect(await reservations(queue.id)).toBe(2);
  });

  it('returns null without writing when queue has no runnable job', async () => {
    const queue = await setup({}, 0);
    // A future job and a running job are not runnable.
    await makeJob(db, queue.id, { run_at: new Date(Date.now() + 3_600_000) });
    await makeJob(db, queue.id, { status: 'running' });
    expect(await reserveSlot(db, queue.id, 'w1')).toBeNull();
    expect(await runningCount(queue.id)).toBe(0);
    expect(await reservations(queue.id)).toBe(0);
  });

  it('paused queue yields no slot', async () => {
    const queue = await setup({ is_paused: true });
    expect(await reserveSlot(db, queue.id, 'w1')).toBeNull();
    expect(await runningCount(queue.id)).toBe(0);
    expect(await reservations(queue.id)).toBe(0);
  });

  it('records worker, null job and a database-clock reserved_at', async () => {
    const queue = await setup();
    const id = await reserveSlot(db, queue.id, 'w1');
    expect(id).not.toBeNull();
    const doc = await db.collection('queue_slot_reservations').findOne({ id: id! });
    expect(doc).toMatchObject({ id, queue_id: queue.id, worker_id: 'w1', job_id: null });
    expect(doc?.reserved_at).toBeInstanceOf(Date);
  });

  it('attachReservation sets job_id', async () => {
    const queue = await setup();
    const id = (await reserveSlot(db, queue.id, 'w1'))!;
    expect(await attachReservation(db, id, 'job-1')).toBe(true);
    expect(await attachReservation(db, 'missing', 'job-2')).toBe(false);
    const doc = await db.collection('queue_slot_reservations').findOne({ id });
    expect(doc?.job_id).toBe('job-1');
  });

  it('returnSlot twice decrements once', async () => {
    const queue = await setup({ concurrency_limit: 5 }, 3);
    const a = (await reserveSlot(db, queue.id, 'w1'))!;
    await reserveSlot(db, queue.id, 'w2');
    expect(await runningCount(queue.id)).toBe(2);
    await returnSlot(db, queue.id, a);
    await returnSlot(db, queue.id, a);
    expect(await runningCount(queue.id)).toBe(1);
    expect(await reservations(queue.id)).toBe(1);
  });

  it('returnSlot with a wrong queueId decrements nothing', async () => {
    const queue = await setup();
    const id = (await reserveSlot(db, queue.id, 'w1'))!;
    await returnSlot(db, 'other-queue', id);
    expect(await runningCount(queue.id)).toBe(1);
    expect(await reservations(queue.id)).toBe(1);
  });

  it('releaseSlotForJob twice decrements once', async () => {
    const queue = await setup({ concurrency_limit: 5 }, 3);
    const a = (await reserveSlot(db, queue.id, 'w1'))!;
    await reserveSlot(db, queue.id, 'w2');
    await attachReservation(db, a, 'job-a');
    await releaseSlotForJob(db, queue.id, 'job-a');
    await releaseSlotForJob(db, queue.id, 'job-a');
    expect(await runningCount(queue.id)).toBe(1);
    expect(await reservations(queue.id)).toBe(1);
  });

  it('releaseSlotForJob for a job with no reservation does not decrement', async () => {
    const queue = await setup();
    await reserveSlot(db, queue.id, 'w1');
    await releaseSlotForJob(db, queue.id, 'unknown-job');
    expect(await runningCount(queue.id)).toBe(1);
  });
});
