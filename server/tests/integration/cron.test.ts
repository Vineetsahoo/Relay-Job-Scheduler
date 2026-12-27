import { Db } from 'mongodb';
import { v4 as uuidv4 } from 'uuid';
import { startTestDb, resetDb, stopTestDb } from '../helpers/db';
import { makeJob, makeOrgProjectQueue } from '../helpers/factories';
import { ensureIndexes } from '../../src/db/indexes';
import { materializeDue, cronStats } from '../../src/core/cron';

describe('cron materialization', () => {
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

  const makeTemplate = async (queueId: string, overrides: Record<string, any> = {}) => {
    const t = {
      id: uuidv4(),
      queue_id: queueId,
      name: 'tpl',
      cron_expression: '* * * * *',
      timezone: 'UTC',
      job_type: 'noop',
      payload: {},
      is_active: true,
      last_run_at: null,
      next_run_at: new Date('2026-06-01T10:00:00Z'),
      created_at: new Date(),
      ...overrides,
    };
    await db.collection('scheduled_jobs').insertOne(t);
    return t;
  };
  const jobsOf = (templateId: string) => db.collection('jobs').find({ scheduled_job_id: templateId }).toArray();
  const NOW = new Date('2026-06-01T10:00:30Z');

  it('deactivates a due template whose queue no longer exists instead of creating jobs', async () => {
    const t = await makeTemplate('queue-that-was-deleted');
    expect(await materializeDue(db, NOW)).toEqual({ created: 0, deduped: 0, errors: 0 });
    expect((await db.collection('scheduled_jobs').findOne({ id: t.id }))!.is_active).toBe(false);
    expect(await jobsOf(t.id)).toHaveLength(0);
  });

  it('5 concurrent materializeDue on 1 due template -> exactly 1 job (B2)', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    const t = await makeTemplate(queue.id);
    const results = await Promise.all(Array.from({ length: 5 }, () => materializeDue(db, NOW)));
    expect(await jobsOf(t.id)).toHaveLength(1);
    expect(results.reduce((n, r) => n + r.created, 0)).toBe(1);
    expect(results.reduce((n, r) => n + r.errors, 0)).toBe(0);
    const after = await db.collection('scheduled_jobs').findOne({ id: t.id });
    expect(after!.next_run_at.toISOString()).toBe('2026-06-01T10:01:00.000Z');
    expect(after!.last_run_at).toEqual(NOW);
  });

  it('crash between insert and advance: re-run creates no duplicate and advances', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    const t = await makeTemplate(queue.id);
    await makeJob(db, queue.id, {
      scheduled_job_id: t.id,
      idempotency_key: `cron:${t.id}:${t.next_run_at.toISOString()}`,
    });
    const r = await materializeDue(db, NOW);
    expect(r).toEqual({ created: 0, deduped: 1, errors: 0 });
    expect(await jobsOf(t.id)).toHaveLength(1);
    const after = await db.collection('scheduled_jobs').findOne({ id: t.id });
    expect(after!.next_run_at.toISOString()).toBe('2026-06-01T10:01:00.000Z');
  });

  it('template down for 10 ticks creates exactly one catch-up job', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    const t = await makeTemplate(queue.id);
    const now = new Date('2026-06-01T10:10:30Z');
    expect(await materializeDue(db, now)).toEqual({ created: 1, deduped: 0, errors: 0 });
    expect(await materializeDue(db, now)).toEqual({ created: 0, deduped: 0, errors: 0 });
    expect(await jobsOf(t.id)).toHaveLength(1);
    const after = await db.collection('scheduled_jobs').findOne({ id: t.id });
    expect(after!.next_run_at.toISOString()).toBe('2026-06-01T10:11:00.000Z');
  });

  it('does not touch templates that are not due or are inactive', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    const future = await makeTemplate(queue.id, { next_run_at: new Date('2026-06-01T11:00:00Z') });
    const off = await makeTemplate(queue.id, { is_active: false });
    expect(await materializeDue(db, NOW)).toEqual({ created: 0, deduped: 0, errors: 0 });
    expect(await jobsOf(future.id)).toHaveLength(0);
    expect(await jobsOf(off.id)).toHaveLength(0);
  });

  it('cron job inherits queue max_attempts and template priority override (B8)', async () => {
    const policyId = uuidv4();
    await db.collection('retry_policies').insertOne({
      id: policyId,
      strategy: 'exponential',
      base_delay_seconds: 7,
      max_delay_seconds: 99,
      max_attempts: 9,
    });
    const { queue } = await makeOrgProjectQueue(db, { queue: { retry_policy_id: policyId, priority: 3 } });
    const plain = await makeTemplate(queue.id);
    const overridden = await makeTemplate(queue.id, { priority: 8 });
    await materializeDue(db, NOW);

    const [a] = await jobsOf(plain.id);
    expect(a.max_attempts).toBe(9);
    expect(a.retry).toMatchObject({ strategy: 'exponential', base_delay_seconds: 7, max_attempts: 9 });
    expect(a.priority).toBe(3);
    expect(a.idempotency_key).toBe(`cron:${plain.id}:2026-06-01T10:00:00.000Z`);
    expect(a.status).toBe('queued');

    const [b] = await jobsOf(overridden.id);
    expect(b.priority).toBe(8);
    expect(b.max_attempts).toBe(9);
  });

  it('template retry override wins over the queue policy', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    const retry = { strategy: 'linear', base_delay_seconds: 1, max_delay_seconds: 2, max_attempts: 2 };
    const t = await makeTemplate(queue.id, { retry });
    await materializeDue(db, NOW);
    const [j] = await jobsOf(t.id);
    expect(j.max_attempts).toBe(2);
    expect(j.retry).toEqual(retry);
  });

  it('evaluates the expression in the template timezone', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    const t = await makeTemplate(queue.id, {
      cron_expression: '0 9 * * *',
      timezone: 'America/New_York',
      next_run_at: new Date('2026-01-15T14:00:00Z'),
    });
    await materializeDue(db, new Date('2026-01-15T14:00:05Z'));
    const after = await db.collection('scheduled_jobs').findOne({ id: t.id });
    expect(after!.next_run_at.toISOString()).toBe('2026-01-16T14:00:00.000Z');
  });

  it('fall-back repeat: a late pass then a pass in the repeated hour creates one job (2026-11-01)', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    const t = await makeTemplate(queue.id, {
      cron_expression: '30 1 * * *',
      timezone: 'America/New_York',
      next_run_at: new Date('2026-11-01T05:30:00Z'),
    });
    expect(await materializeDue(db, new Date('2026-11-01T06:10:00Z'))).toEqual({ created: 1, deduped: 0, errors: 0 });
    expect(await materializeDue(db, new Date('2026-11-01T06:35:00Z'))).toEqual({ created: 0, deduped: 0, errors: 0 });
    expect(await jobsOf(t.id)).toHaveLength(1);
    const after = await db.collection('scheduled_jobs').findOne({ id: t.id });
    expect(after!.next_run_at.toISOString()).toBe('2026-11-02T06:30:00.000Z');
  });

  it('invalid template counted as error, others still materialize', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    const bad = await makeTemplate(queue.id, { cron_expression: 'garbage', name: 'bad' });
    const good = await makeTemplate(queue.id, { name: 'good' });
    const before = cronStats.templateErrors;
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const r = await materializeDue(db, NOW);
      expect(r).toEqual({ created: 1, deduped: 0, errors: 1 });
    } finally {
      errSpy.mockRestore();
    }
    expect(cronStats.templateErrors).toBe(before + 1);
    expect(await jobsOf(bad.id)).toHaveLength(0);
    expect(await jobsOf(good.id)).toHaveLength(1);
  });
});
