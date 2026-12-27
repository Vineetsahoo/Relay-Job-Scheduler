import { Db } from 'mongodb';
import { v4 as uuidv4 } from 'uuid';
import { startTestDb, resetDb, stopTestDb } from '../helpers/db';
import { makeOrgProjectQueue, makeJob } from '../helpers/factories';
import { reserveSlot } from '../../src/core/slots';
import { claimJob } from '../../src/core/claim';
import { finishAttempt } from '../../src/core/attempt';
import { renewLease } from '../../src/core/lease';
import { reapExpiredLeases, repairSlots, reconcileSlotCounters } from '../../src/core/reaper';

const RETRY = { strategy: 'fixed', base_delay_seconds: 10, max_delay_seconds: 100, max_attempts: 3 };

describe('reaper', () => {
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

  async function claimOne(queue: any, jobOverrides: Record<string, unknown> = {}) {
    const job = await makeJob(db, queue.id, {
      run_at: new Date(Date.now() - 1000),
      retry: RETRY,
      payload: { body: { enc: 'v1:ciphertext' } },
      ...jobOverrides,
    });
    const reservation = (await reserveSlot(db, queue.id, 'w1'))!;
    const claimed = (await claimJob(db, queue.id, 'w1', reservation))!;
    expect(claimed).not.toBeNull();
    return { job, claimed };
  }
  const expire = (id: string) =>
    db.collection('jobs').updateOne({ id }, { $set: { lease_expires_at: new Date(Date.now() - 60_000) } });
  const runningCount = async (qid: string) => (await db.collection('queues').findOne({ id: qid }))!.running_count;
  const newQueue = async () =>
    (await makeOrgProjectQueue(db, { queue: { running_count: 0, concurrency_limit: 100 } })).queue;

  it('reaps an expired lease and requeues as retrying with attempt counted', async () => {
    const queue = await newQueue();
    const { job, claimed } = await claimOne(queue);
    await expire(job.id);
    expect(await reapExpiredLeases(db)).toBe(1);
    const after = (await db.collection('jobs').findOne({ id: job.id }))!;
    expect(after).toMatchObject({ status: 'retrying', attempt_count: 1, lease_owner: null });
    expect(await db.collection('job_executions').findOne({ id: claimed.execution_id })).toMatchObject({
      status: 'lost',
    });
    expect(await runningCount(queue.id)).toBe(0);
  });

  it('reaps a job whose retry snapshot is missing (default policy) without stopping the others', async () => {
    const queue = await newQueue();
    const a = await claimOne(queue);
    const b = await claimOne(queue);
    await db.collection('jobs').updateOne({ id: a.job.id }, { $unset: { retry: '', max_attempts: '' } });
    await expire(a.job.id);
    await expire(b.job.id);
    expect(await reapExpiredLeases(db)).toBe(2);
    expect((await db.collection('jobs').findOne({ id: b.job.id }))!.status).toBe('retrying');
    expect((await db.collection('jobs').findOne({ id: a.job.id }))!.status).toBe('retrying');
    expect(await runningCount(queue.id)).toBe(0);
  });

  it('does not reap a live lease', async () => {
    const queue = await newQueue();
    await claimOne(queue);
    expect(await reapExpiredLeases(db)).toBe(0);
  });

  it('reaps a running job whose execution row is missing', async () => {
    const queue = await newQueue();
    const { job } = await claimOne(queue);
    await db.collection('job_executions').deleteMany({ job_id: job.id });
    await expire(job.id);
    expect(await reapExpiredLeases(db)).toBe(1);
    expect((await db.collection('jobs').findOne({ id: job.id }))!.status).toBe('retrying');
    expect(await runningCount(queue.id)).toBe(0);
  });

  it('dead-letters when the lost attempt exhausts retries', async () => {
    const queue = await newQueue();
    const { job } = await claimOne(queue, { attempt_count: 2 });
    await expire(job.id);
    expect(await reapExpiredLeases(db)).toBe(1);
    expect((await db.collection('jobs').findOne({ id: job.id }))!.status).toBe('dead_letter');
    expect(await db.collection('dead_letter_entries').countDocuments({ original_job_id: job.id })).toBe(1);
    expect(await runningCount(queue.id)).toBe(0);
  });

  it('zombie worker write is rejected after reap (B4)', async () => {
    const queue = await newQueue();
    const { job, claimed } = await claimOne(queue);
    await expire(job.id);
    await reapExpiredLeases(db);
    const res = await finishAttempt(db, claimed, { kind: 'completed', result: { ok: 1 } });
    expect(res).toBe('fenced_out');
    expect((await db.collection('jobs').findOne({ id: job.id }))!.status).toBe('retrying');
    expect(await runningCount(queue.id)).toBe(0);
  });

  it('does not reap a lease renewed after the reaper read it (requireExpiredLease)', async () => {
    const queue = await newQueue();
    const { job, claimed } = await claimOne(queue);
    await expire(job.id);
    // Reaper has read the doc as expired; the worker then renews (same fence).
    expect(await renewLease(db, claimed)).toBe('renewed');
    const res = await finishAttempt(db, claimed, { kind: 'lost' }, { requireExpiredLease: true });
    expect(res).toBe('fenced_out');
    expect((await db.collection('jobs').findOne({ id: job.id }))!.status).toBe('running');
    expect(await runningCount(queue.id)).toBe(1);
    expect(await db.collection('job_executions').findOne({ id: claimed.execution_id })).toMatchObject({
      status: 'running',
    });
  });

  it('three concurrent reapers reap each job once', async () => {
    const queue = await newQueue();
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) {
      const { job } = await claimOne(queue);
      ids.push(job.id);
      await expire(job.id);
    }
    const counts = await Promise.all([reapExpiredLeases(db, 50), reapExpiredLeases(db, 50), reapExpiredLeases(db, 50)]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(30);
    expect(await db.collection('job_executions').countDocuments({ status: 'lost' })).toBe(30);
    for (const id of ids) {
      expect((await db.collection('jobs').findOne({ id }))!.attempt_count).toBe(1);
      expect(await db.collection('job_logs').countDocuments({ job_id: id })).toBe(1);
    }
    expect(await runningCount(queue.id)).toBe(0);
  });

  it('respects the limit', async () => {
    const queue = await newQueue();
    for (let i = 0; i < 3; i++) {
      const { job } = await claimOne(queue);
      await expire(job.id);
    }
    expect(await reapExpiredLeases(db, 2)).toBe(2);
  });

  describe('repairSlots', () => {
    it('releases slot whose job already finished', async () => {
      const queue = await newQueue();
      const { job } = await claimOne(queue);
      // Job left running without going through finishAttempt (crash between steps).
      await db.collection('jobs').updateOne({ id: job.id }, { $set: { status: 'completed' } });
      expect(await runningCount(queue.id)).toBe(1);
      expect(await repairSlots(db)).toEqual({ orphanedReleased: 1, deadWorkerReleased: 0 });
      expect(await runningCount(queue.id)).toBe(0);
      expect(await repairSlots(db)).toEqual({ orphanedReleased: 0, deadWorkerReleased: 0 });
      expect(await runningCount(queue.id)).toBe(0);
    });

    it('leaves a running job slot alone', async () => {
      const queue = await newQueue();
      await claimOne(queue);
      expect(await repairSlots(db)).toEqual({ orphanedReleased: 0, deadWorkerReleased: 0 });
      expect(await runningCount(queue.id)).toBe(1);
    });

    it('removes only the orphaned reservation by id and leaves a live one (and running_count) consistent', async () => {
      const queue = await newQueue();
      const { claimed } = await claimOne(queue); // reservation B attached to running job
      const finished = await makeJob(db, queue.id, { status: 'completed' });
      const resA = { id: uuidv4(), queue_id: queue.id, worker_id: 'w0', job_id: finished.id, reserved_at: new Date() };
      await db.collection('queue_slot_reservations').insertOne(resA);
      await db.collection('queues').updateOne({ id: queue.id }, { $set: { running_count: 2 } });
      expect(await repairSlots(db)).toEqual({ orphanedReleased: 1, deadWorkerReleased: 0 });
      expect(await db.collection('queue_slot_reservations').findOne({ id: resA.id })).toBeNull();
      expect(await db.collection('queue_slot_reservations').findOne({ id: claimed.reservation_id })).not.toBeNull();
      expect(await runningCount(queue.id)).toBe(1);
    });

    it('reaches orphans beyond the first batch of healthy reservations', async () => {
      const queue = await newQueue();
      const healthy = await makeJob(db, queue.id, { status: 'running', fence: 1 });
      const orphan = await makeJob(db, queue.id, { status: 'completed' });
      const rows = [];
      for (let i = 0; i < 510; i++)
        rows.push({ id: uuidv4(), queue_id: queue.id, worker_id: 'w', job_id: healthy.id, reserved_at: new Date() });
      rows.push({ id: uuidv4(), queue_id: queue.id, worker_id: 'w', job_id: orphan.id, reserved_at: new Date() });
      await db.collection('queue_slot_reservations').insertMany(rows);
      await db.collection('queues').updateOne({ id: queue.id }, { $set: { running_count: 511 } });
      expect(await repairSlots(db)).toEqual({ orphanedReleased: 1, deadWorkerReleased: 0 });
      expect(await runningCount(queue.id)).toBe(510);
    });

    it("releases a dead worker's unattached reservation and not a live worker's", async () => {
      const queue = await newQueue();
      const old = new Date(Date.now() - 120_000);
      const fresh = new Date();
      await db.collection('workers').insertMany([
        { id: 'dead', status: 'online', last_heartbeat_at: new Date(Date.now() - 120_000) },
        { id: 'live', status: 'online', last_heartbeat_at: fresh },
      ]);
      const mk = (worker_id: string, reserved_at: Date) => ({
        id: uuidv4(),
        queue_id: queue.id,
        worker_id,
        job_id: null,
        reserved_at,
      });
      await db.collection('queue_slot_reservations').insertMany([
        mk('dead', old),
        mk('live', old),
        mk('ghost', old), // worker doc missing
        mk('dead', fresh), // too recent to judge
      ]);
      await db.collection('queues').updateOne({ id: queue.id }, { $set: { running_count: 4 } });
      expect(await repairSlots(db)).toEqual({ orphanedReleased: 0, deadWorkerReleased: 2 });
      expect(await runningCount(queue.id)).toBe(2);
      expect(await db.collection('queue_slot_reservations').countDocuments()).toBe(2);
    });
  });

  describe('reconcileSlotCounters (worker killed between the counter and the reservation document)', () => {
    const SEC = 1000;
    /** Rewrites the audit clock: first_seen/last_seen relative to now, in ms ago. */
    const setAudit = (queueId: string, firstAgoMs: number, lastAgoMs = 0) =>
      db.collection('slot_audits').updateOne(
        { _id: queueId as any },
        { $set: { first_seen: new Date(Date.now() - firstAgoMs), last_seen: new Date(Date.now() - lastAgoMs) } }
      );
    const reservationCount = (qid: string) => db.collection('queue_slot_reservations').countDocuments({ queue_id: qid });

    it('kill after the counter increment, before the reservation insert: corrected only after the divergence persisted', async () => {
      const queue = await newQueue();
      await db.collection('queues').updateOne({ id: queue.id }, { $inc: { running_count: 1 } }); // reserveSlot step 1 only
      expect(await repairSlots(db)).toEqual({ orphanedReleased: 0, deadWorkerReleased: 0 }); // invisible to repair
      expect(await reconcileSlotCounters(db)).toBe(0); // first sighting: only recorded
      expect(await reconcileSlotCounters(db)).toBe(0); // seen again, not old enough
      expect(await runningCount(queue.id)).toBe(1);
      await setAudit(queue.id, 130 * SEC); // confirmed for longer than the 120 s window, and still fresh
      expect(await reconcileSlotCounters(db)).toBe(1);
      expect(await runningCount(queue.id)).toBe(0);
      expect(await db.collection('slot_audits').countDocuments({})).toBe(0);
    });

    it('kill after the reservation delete, before the decrement', async () => {
      const queue = await newQueue();
      const { job, claimed } = await claimOne(queue);
      await db.collection('jobs').updateOne({ id: job.id }, { $set: { status: 'completed' } });
      await db.collection('queue_slot_reservations').deleteOne({ id: claimed.reservation_id });
      expect(await runningCount(queue.id)).toBe(1);
      await reconcileSlotCounters(db);
      await setAudit(queue.id, 130 * SEC);
      expect(await reconcileSlotCounters(db)).toBe(1);
      expect(await runningCount(queue.id)).toBe(0);
    });

    it('raises a counter that is below the number of reservations (over-admission) the same way', async () => {
      const queue = await newQueue();
      await claimOne(queue);
      await db.collection('queues').updateOne({ id: queue.id }, { $set: { running_count: 0 } });
      expect(await reconcileSlotCounters(db)).toBe(0);
      expect(await runningCount(queue.id)).toBe(0);
      await setAudit(queue.id, 130 * SEC);
      expect(await reconcileSlotCounters(db)).toBe(1);
      expect(await runningCount(queue.id)).toBe(await reservationCount(queue.id));
      expect(await runningCount(queue.id)).toBe(1);
    });

    it('two concurrent passes lower the counter once', async () => {
      const queue = await newQueue();
      await db.collection('queues').updateOne({ id: queue.id }, { $inc: { running_count: 1 } });
      await reconcileSlotCounters(db);
      await setAudit(queue.id, 130 * SEC);
      const results = await Promise.all([reconcileSlotCounters(db), reconcileSlotCounters(db), reconcileSlotCounters(db)]);
      expect(results.reduce((a, b) => a + b, 0)).toBe(1);
      expect(await runningCount(queue.id)).toBe(0);
      await reconcileSlotCounters(db); // any audit a losing pass re-created is cleaned up
      expect(await db.collection('slot_audits').countDocuments({})).toBe(0);
      expect(await runningCount(queue.id)).toBe(0);
    });

    it('an audit nobody refreshed for a long time restarts its clock instead of counting as confirmed', async () => {
      const queue = await newQueue();
      await db.collection('queues').updateOne({ id: queue.id }, { $inc: { running_count: 1 } });
      await reconcileSlotCounters(db);
      await setAudit(queue.id, 600 * SEC, 300 * SEC); // same pair, left over from a stopped cluster
      expect(await reconcileSlotCounters(db)).toBe(0);
      expect(await runningCount(queue.id)).toBe(1);
      const audit = (await db.collection('slot_audits').findOne({ _id: queue.id as any }))!;
      expect(Date.now() - audit.first_seen.getTime()).toBeLessThan(60 * SEC);
    });

    it('never touches a consistent queue, and drops a leftover audit for it', async () => {
      const queue = await newQueue();
      await claimOne(queue);
      await db.collection('slot_audits').insertOne({
        _id: queue.id as any, running_count: 1, docs: 0, first_seen: new Date(0), last_seen: new Date(),
      });
      expect(await reconcileSlotCounters(db)).toBe(0);
      expect(await runningCount(queue.id)).toBe(1);
      expect(await db.collection('slot_audits').countDocuments({})).toBe(0);
    });

    it('restarts the clock when the divergence changed', async () => {
      const queue = await newQueue();
      await db.collection('queues').updateOne({ id: queue.id }, { $inc: { running_count: 1 } });
      await reconcileSlotCounters(db);
      await setAudit(queue.id, 130 * SEC);
      // A real reserve lands meanwhile: counter and document both move, the pair differs from the audit.
      await makeJob(db, queue.id, { run_at: new Date(Date.now() - 1000) });
      expect(await reserveSlot(db, queue.id, 'w1')).not.toBeNull();
      expect(await reconcileSlotCounters(db)).toBe(0);
      expect(await runningCount(queue.id)).toBe(2);
    });
  });
});
