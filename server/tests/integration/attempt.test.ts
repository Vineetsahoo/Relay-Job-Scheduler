import { Db } from 'mongodb';
import { startTestDb, resetDb, stopTestDb } from '../helpers/db';
import { makeOrgProjectQueue, makeJob } from '../helpers/factories';
import { reserveSlot } from '../../src/core/slots';
import { claimJob } from '../../src/core/claim';
import { finishAttempt } from '../../src/core/attempt';

const RETRY = { strategy: 'fixed', base_delay_seconds: 10, max_delay_seconds: 100, max_attempts: 3 };

describe('finishAttempt', () => {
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

  async function setup(jobOverrides: Record<string, unknown> = {}) {
    const { queue } = await makeOrgProjectQueue(db, { queue: { running_count: 0, concurrency_limit: 5 } });
    const job = await makeJob(db, queue.id, {
      run_at: new Date(Date.now() - 1000),
      retry: RETRY,
      payload: { body: { enc: 'v1:ciphertext' } },
      ...jobOverrides,
    });
    const reservation = (await reserveSlot(db, queue.id, 'w1'))!;
    const claimed = (await claimJob(db, queue.id, 'w1', reservation))!;
    expect(claimed).not.toBeNull();
    return { queue, job, claimed };
  }

  const getJob = (id: string) => db.collection('jobs').findOne({ id });
  const runningCount = async (qid: string) => (await db.collection('queues').findOne({ id: qid }))!.running_count;

  it('completed: stores result, clears lease, closes execution, frees slot, logs', async () => {
    const { queue, job, claimed } = await setup();
    expect(await runningCount(queue.id)).toBe(1);
    const res = await finishAttempt(db, claimed, { kind: 'completed', result: { ok: 1 }, httpStatus: 200 });
    expect(res).toBe('applied');
    const after = await getJob(job.id);
    expect(after).toMatchObject({ status: 'completed', attempt_count: 1, result: { ok: 1 }, lease_owner: null });
    expect(after!.completed_at).toBeInstanceOf(Date);
    const exec = await db.collection('job_executions').findOne({ id: claimed.execution_id });
    expect(exec).toMatchObject({ status: 'completed', http_status: 200 });
    expect(exec!.finished_at).toBeInstanceOf(Date);
    expect(exec!.duration_ms).toEqual(expect.any(Number));
    expect(await db.collection('queue_slot_reservations').countDocuments({ job_id: job.id })).toBe(0);
    expect(await db.collection('job_logs').countDocuments({ job_id: job.id })).toBe(1);
  });

  it('running_count returns to 0 after completion', async () => {
    const { queue, claimed } = await setup();
    await finishAttempt(db, claimed, { kind: 'completed', result: null });
    expect(await runningCount(queue.id)).toBe(0);
  });

  it('retryable failure with attempts left goes to retrying with run_at on the DB clock', async () => {
    const { job, claimed } = await setup();
    const res = await finishAttempt(db, claimed, { kind: 'failed', error: 'boom', retryable: true }, { random: () => 0.5 });
    expect(res).toBe('applied');
    const after = await getJob(job.id);
    expect(after).toMatchObject({ status: 'retrying', attempt_count: 1, error: 'boom', lease_owner: null });
    // updated_at and run_at both derive from $$NOW in one statement.
    expect(after!.run_at.getTime() - after!.updated_at.getTime()).toBe(10_000);
    const exec = await db.collection('job_executions').findOne({ id: claimed.execution_id });
    expect(exec).toMatchObject({ status: 'failed', error: 'boom' });
  });

  it('Retry-After capped by max_delay_seconds', async () => {
    const { job, claimed } = await setup();
    await finishAttempt(db, claimed, { kind: 'failed', error: 'slow down', retryable: true, retryAfterSeconds: 5000 });
    const after = await getJob(job.id);
    expect(after!.run_at.getTime() - after!.updated_at.getTime()).toBe(100_000);
  });

  it('Retry-After below the cap is used as given', async () => {
    const { job, claimed } = await setup();
    await finishAttempt(db, claimed, { kind: 'failed', error: 'x', retryable: true, retryAfterSeconds: 42 });
    const after = await getJob(job.id);
    expect(after!.run_at.getTime() - after!.updated_at.getTime()).toBe(42_000);
  });

  it('exhausted attempts go to dead_letter with an encrypted-as-stored DLQ payload', async () => {
    const { queue, job, claimed } = await setup({ attempt_count: 2 });
    const res = await finishAttempt(db, claimed, { kind: 'failed', error: 'final', retryable: true });
    expect(res).toBe('applied');
    expect(await getJob(job.id)).toMatchObject({ status: 'dead_letter', attempt_count: 3, error: 'final' });
    const entry = await db.collection('dead_letter_entries').findOne({ original_job_id: job.id });
    expect(entry).toMatchObject({
      queue_id: queue.id,
      type: 'noop',
      attempt_count: 3,
      last_error: 'final',
      reason: 'attempts_exhausted',
      payload: { body: { enc: 'v1:ciphertext' } },
    });
    expect(await runningCount(queue.id)).toBe(0);
  });

  it('non-retryable failure goes straight to dead_letter (non_retryable_status)', async () => {
    const { job, claimed } = await setup();
    await finishAttempt(db, claimed, { kind: 'failed', error: 'HTTP 400', retryable: false, httpStatus: 400 });
    const after = await getJob(job.id);
    expect(after).toMatchObject({ status: 'dead_letter', attempt_count: 1, last_http_status: 400 });
    const entry = await db.collection('dead_letter_entries').findOne({ original_job_id: job.id });
    expect(entry!.reason).toBe('non_retryable_status');
  });

  it('uses the explicit reason for the DLQ entry when given', async () => {
    const { job, claimed } = await setup();
    await finishAttempt(db, claimed, { kind: 'failed', error: 'blocked', retryable: false, reason: 'ssrf_blocked' });
    const entry = await db.collection('dead_letter_entries').findOne({ original_job_id: job.id });
    expect(entry!.reason).toBe('ssrf_blocked');
  });

  it('released: back to queued, release_count + 1, attempt_count unchanged, slot freed', async () => {
    const { queue, job, claimed } = await setup();
    const res = await finishAttempt(db, claimed, { kind: 'released' });
    expect(res).toBe('applied');
    expect(await getJob(job.id)).toMatchObject({
      status: 'queued',
      release_count: 1,
      attempt_count: 0,
      lease_owner: null,
    });
    expect(await runningCount(queue.id)).toBe(0);
    const exec = await db.collection('job_executions').findOne({ id: claimed.execution_id });
    expect(exec!.status).toBe('released');
    expect(await db.collection('dead_letter_entries').countDocuments({})).toBe(0);
  });

  it('released with release_count >= 3 is treated as a retryable failure (R3)', async () => {
    const { job, claimed } = await setup({ release_count: 3 });
    const res = await finishAttempt(db, claimed, { kind: 'released' });
    expect(res).toBe('applied');
    expect(await getJob(job.id)).toMatchObject({
      status: 'retrying',
      attempt_count: 1,
      error: 'released too many times (shutdowns)',
    });
  });

  it('lost: retryable failure with lease-expired error and execution status lost', async () => {
    const { job, claimed } = await setup();
    const res = await finishAttempt(db, claimed, { kind: 'lost' });
    expect(res).toBe('applied');
    expect(await getJob(job.id)).toMatchObject({
      status: 'retrying',
      attempt_count: 1,
      error: 'lease expired (worker lost)',
    });
    const exec = await db.collection('job_executions').findOne({ id: claimed.execution_id });
    expect(exec).toMatchObject({ status: 'lost', error: 'lease expired (worker lost)' });
  });

  it('fenced_out when fence advanced: nothing is written', async () => {
    const { queue, job, claimed } = await setup();
    await db.collection('jobs').updateOne({ id: job.id }, { $inc: { fence: 1 } });
    const before = await getJob(job.id);
    const res = await finishAttempt(db, claimed, { kind: 'completed', result: 'late' });
    expect(res).toBe('fenced_out');
    expect(await getJob(job.id)).toEqual(before);
    expect(await runningCount(queue.id)).toBe(1);
    const exec = await db.collection('job_executions').findOne({ id: claimed.execution_id });
    expect(exec!.status).toBe('running');
    expect(await db.collection('job_logs').countDocuments({})).toBe(0);
    expect(await db.collection('dead_letter_entries').countDocuments({})).toBe(0);
  });

  it('fenced_out when the job is no longer running; no DLQ entry', async () => {
    const { job, claimed } = await setup({ attempt_count: 2 });
    await db.collection('jobs').updateOne({ id: job.id }, { $set: { status: 'cancelled' } });
    const res = await finishAttempt(db, claimed, { kind: 'failed', error: 'x', retryable: false });
    expect(res).toBe('fenced_out');
    expect(await db.collection('dead_letter_entries').countDocuments({})).toBe(0);
  });

  it('uses job.retry snapshot, not the queue current policy (B7)', async () => {
    const { queue, job, claimed } = await setup();
    const policyId = 'p-1';
    await db.collection('retry_policies').insertOne({
      id: policyId, strategy: 'fixed', base_delay_seconds: 1, max_delay_seconds: 1, max_attempts: 1,
    });
    await db.collection('queues').updateOne({ id: queue.id }, { $set: { retry_policy_id: policyId } });
    await finishAttempt(db, claimed, { kind: 'failed', error: 'boom', retryable: true });
    expect((await getJob(job.id))!.status).toBe('retrying');
  });

  it('retryAfterSeconds NaN falls back to the computed delay; 0 becomes 1s', async () => {
    const a = await setup();
    await finishAttempt(db, a.claimed, { kind: 'failed', error: 'x', retryable: true, retryAfterSeconds: NaN });
    const ja = await getJob(a.job.id);
    expect(ja!.run_at.getTime() - ja!.updated_at.getTime()).toBe(10_000);
    const b = await setup();
    await finishAttempt(db, b.claimed, { kind: 'failed', error: 'x', retryable: true, retryAfterSeconds: 0 });
    const jb = await getJob(b.job.id);
    expect(jb!.run_at.getTime() - jb!.updated_at.getTime()).toBe(1_000);
  });

  it('concurrent finishAttempt: exactly one applied, one fenced_out, side effects once', async () => {
    const { queue, job, claimed } = await setup();
    const out = { kind: 'failed' as const, error: 'nope', retryable: false };
    const results = await Promise.all([finishAttempt(db, claimed, out), finishAttempt(db, claimed, out)]);
    expect([...results].sort()).toEqual(['applied', 'fenced_out']);
    expect(await runningCount(queue.id)).toBe(0);
    expect(await db.collection('dead_letter_entries').countDocuments({ original_job_id: job.id })).toBe(1);
    expect(await db.collection('job_logs').countDocuments({ job_id: job.id })).toBe(1);
  });

  it('released with release_count 2 is a normal release (boundary)', async () => {
    const { job, claimed } = await setup({ release_count: 2 });
    await finishAttempt(db, claimed, { kind: 'released' });
    expect(await getJob(job.id)).toMatchObject({ status: 'queued', release_count: 3, attempt_count: 0 });
  });

  it('lost with attempts exhausted goes to dead_letter (attempts_exhausted)', async () => {
    const { job, claimed } = await setup({ attempt_count: 2 });
    await finishAttempt(db, claimed, { kind: 'lost' });
    expect(await getJob(job.id)).toMatchObject({ status: 'dead_letter', error: 'lease expired (worker lost)' });
    const entry = await db.collection('dead_letter_entries').findOne({ original_job_id: job.id });
    expect(entry!.reason).toBe('attempts_exhausted');
  });

  it('exponential retry uses the injected random (jitter seam)', async () => {
    const { job, claimed } = await setup({
      retry: { strategy: 'exponential', base_delay_seconds: 10, max_delay_seconds: 1000, max_attempts: 5 },
    });
    await finishAttempt(db, claimed, { kind: 'failed', error: 'x', retryable: true }, { random: () => 1 });
    const after = await getJob(job.id);
    expect(after!.run_at.getTime() - after!.updated_at.getTime()).toBe(12_000); // 10 * 1.2
  });
});
