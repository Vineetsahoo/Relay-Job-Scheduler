import request from 'supertest';
import { Db } from 'mongodb';
import { startTestDb, resetDb, stopTestDb, testDbConnection } from '../helpers/db';
import { makeOrgProjectQueue, makeJob } from '../helpers/factories';
import { addMember, bearer } from '../helpers/api';
import { createApp } from '../../src/app';
import { connectDb, closeDb } from '../../src/db/client';
import { SCHEMA_VERSION } from '../../src/db/migrations';
import { ensureIndexes } from '../../src/db/indexes';
import { RelayWorker } from '../../src/core/runner';

async function waitFor(cond: () => Promise<boolean> | boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitFor timed out');
}

describe('api routes', () => {
  let db: Db;
  const app = createApp({ dashboardOrigin: 'http://localhost:5173', trustProxy: false, allowRegistration: 'true' });
  const workers: RelayWorker[] = [];

  beforeAll(async () => {
    db = await startTestDb();
    await ensureIndexes(db); // the unique idempotency and email indexes are what the routes rely on
    const { uri, name } = testDbConnection();
    await connectDb(uri, name);
  }, 120000);
  afterAll(async () => {
    await closeDb();
    await stopTestDb();
  });
  beforeEach(async () => {
    await resetDb(db);
    await db.collection('meta').insertOne({ key: 'schema_version', value: SCHEMA_VERSION });
  });
  afterEach(async () => {
    for (const w of workers.splice(0)) await w.stop();
  });

  async function setup() {
    const made = await makeOrgProjectQueue(db);
    const { token } = await addMember(db, made.org.id, 'owner');
    return { ...made, token, auth: bearer(token) };
  }

  describe('cancel (Task 1.7)', () => {
    it('cancels a queued job with 200 and refuses a finished one with 409', async () => {
      const { queue, auth } = await setup();
      const queued = await makeJob(db, queue.id, { status: 'queued', run_at: new Date(Date.now() + 3_600_000) });
      const ok = await request(app).post(`/api/jobs/${queued.id}/cancel`).set(auth);
      expect(ok.status).toBe(200);
      expect(ok.body.status).toBe('cancelled');

      const done = await makeJob(db, queue.id, { status: 'completed' });
      const refused = await request(app).post(`/api/jobs/${done.id}/cancel`).set(auth);
      expect(refused.status).toBe(409);
      expect((await db.collection('jobs').findOne({ id: done.id }))!.status).toBe('completed');
    });
  });

  describe('recent jobs', () => {
    it('merges the newest jobs of every queue, names the queue, and leaves out the payload', async () => {
      const { project, queue, auth } = await setup();
      const second = (await request(app).post('/api/queues').set(auth).send({ project_id: project.id, name: 'second' })).body;
      const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
      for (let i = 0; i < 9; i++) await makeJob(db, queue.id, { created_at: at(i * 2) });
      const newest = await makeJob(db, second.id, { created_at: at(100) });
      const res = await request(app).get(`/api/dashboard/recent?project_id=${project.id}`).set(auth);
      expect(res.body.data).toHaveLength(8);
      expect(res.body.data[0]).toMatchObject({ id: newest.id, queue_name: 'second' });
      expect(res.body.data[0]).not.toHaveProperty('payload');
      const other = await setup();
      expect((await request(app).get(`/api/dashboard/recent?project_id=${project.id}`).set(other.auth)).status).toBeGreaterThanOrEqual(403);
    });
  });

  describe('compressed request bodies', () => {
    it('refuses a gzip-encoded JSON body with 415 (inflate is off)', async () => {
      const { project, auth } = await setup();
      const res = await request(app)
        .post('/api/queues')
        .set(auth)
        .set('Content-Encoding', 'gzip')
        .set('Content-Type', 'application/json')
        .send(Buffer.from(JSON.stringify({ project_id: project.id, name: 'zipped' })));
      expect(res.status).toBe(415);
      expect(res.body).toEqual({ error: 'Content-Encoding not supported' });
    });
  });

  describe('queue limits and batch size', () => {
    it('rejects out-of-range priority and concurrency on create and update, and oversized batches', async () => {
      const { project, queue, auth } = await setup();
      const post = (over: Record<string, unknown>) =>
        request(app).post('/api/queues').set(auth).send({ project_id: project.id, name: `q-${Math.random()}`, ...over });
      expect((await post({ concurrency_limit: 101 })).status).toBe(400);
      expect((await post({ priority: 101 })).status).toBe(400);
      expect((await post({ concurrency_limit: 100, priority: 100 })).status).toBe(201);
      expect((await request(app).patch(`/api/queues/${queue.id}`).set(auth).send({ concurrency_limit: 5000 })).status).toBe(400);
      const jobs = new Array(1001).fill({ type: 'noop', payload: {} });
      const res = await request(app).post('/api/jobs/batch').set(auth).send({ queue_id: queue.id, jobs });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/exceeds 1000/);
    });
  });

  describe('queue list and dead-letter list (no per-row lookups)', () => {
    it('counts jobs per status in one pass and paginates the dead-letter list with job statuses', async () => {
      const { project, queue, auth } = await setup();
      await makeJob(db, queue.id, { status: 'queued' });
      await makeJob(db, queue.id, { status: 'retrying' });
      await makeJob(db, queue.id, { status: 'completed' });
      const dead = await makeJob(db, queue.id, { status: 'dead_letter' });
      const list = await request(app).get(`/api/queues?project_id=${project.id}`).set(auth);
      expect(list.status).toBe(200);
      expect(list.body.data[0]).toMatchObject({ queued_count: 2, completed_count: 1, dead_letter_count: 1, running_count: 0 });

      const entries = Array.from({ length: 3 }, (_, i) => ({
        id: `dl-${i}`, original_job_id: i === 0 ? dead.id : `gone-${i}`, queue_id: queue.id, type: 'noop', payload: {},
        attempt_count: 1, last_error: 'x', moved_at: new Date(Date.now() - i * 1000),
      }));
      await db.collection('dead_letter_entries').insertMany(entries);
      const page = await request(app).get(`/api/dead-letter?queue_id=${queue.id}&limit=2`).set(auth);
      expect(page.status).toBe(200);
      expect(page.body.data).toHaveLength(2);
      expect(page.body.pagination).toMatchObject({ page: 1, limit: 2, total: 3, total_pages: 2 });
      expect(page.body.data[0].current_job_status).toBe('dead_letter');
      expect(page.body.data[1].current_job_status).toBe('unknown');
    });
  });

  describe('queue delete cascade', () => {
    it('refuses with 409 while a job is running, then deletes the queue with its cron templates and reservations', async () => {
      const { queue, auth } = await setup();
      const running = await makeJob(db, queue.id, { status: 'running', fence: 1 });
      await db.collection('scheduled_jobs').insertOne({
        id: 'tpl-1', queue_id: queue.id, name: 't', cron_expression: '* * * * *', timezone: 'UTC', job_type: 'noop',
        payload: {}, is_active: true, last_run_at: null, next_run_at: new Date(), created_at: new Date(),
      });
      await db.collection('queue_slot_reservations').insertOne({ id: 'r1', queue_id: queue.id, worker_id: 'w', job_id: running.id, reserved_at: new Date() });
      expect((await request(app).delete(`/api/queues/${queue.id}`).set(auth)).status).toBe(409);
      expect(await db.collection('queues').countDocuments({ id: queue.id })).toBe(1);

      await db.collection('jobs').updateOne({ id: running.id }, { $set: { status: 'completed' } });
      expect((await request(app).delete(`/api/queues/${queue.id}`).set(auth)).status).toBe(204);
      expect(await db.collection('queues').countDocuments({ id: queue.id })).toBe(0);
      expect(await db.collection('scheduled_jobs').countDocuments({ queue_id: queue.id })).toBe(0);
      expect(await db.collection('queue_slot_reservations').countDocuments({ queue_id: queue.id })).toBe(0);
    });
  });

  describe('recurring validation (Task 3.1, Review Focus 4)', () => {
    const body = (queue_id: string, over: Record<string, unknown> = {}) => ({
      queue_id,
      name: 'nightly',
      cron_expression: '0 3 * * *',
      job_type: 'log_message',
      ...over,
    });

    it('rejects an invalid expression, an unknown timezone and a never-firing expression with 400', async () => {
      const { queue, auth } = await setup();
      for (const over of [
        { cron_expression: 'not a cron' },
        { timezone: 'Mars/Olympus_Mons' },
        { cron_expression: '0 0 30 2 *' },
      ]) {
        const res = await request(app).post('/api/jobs/recurring').set(auth).send(body(queue.id, over));
        expect(res.status).toBe(400);
      }
      expect(await db.collection('scheduled_jobs').countDocuments()).toBe(0);
    });

    it('accepts a valid expression with a timezone', async () => {
      const { queue, auth } = await setup();
      const res = await request(app).post('/api/jobs/recurring').set(auth).send(body(queue.id, { timezone: 'America/New_York' }));
      expect(res.status).toBe(201);
      expect(res.body.timezone).toBe('America/New_York');
    });
  });

  describe('queue limits (Task 6.1)', () => {
    const rl = (max: unknown, per_seconds: unknown) => ({ max, per_seconds });
    it('creates a queue with a rate limit and a default timeout', async () => {
      const { project, auth } = await setup();
      const res = await request(app)
        .post('/api/queues')
        .set(auth)
        .send({ project_id: project.id, name: 'limited', rate_limit: rl(10, 1), default_timeout_seconds: 60 });
      expect(res.status).toBe(201);
      expect(res.body.rate_limit).toEqual({ max: 10, per_seconds: 1 });
      expect(res.body.default_timeout_seconds).toBe(60);
      const plain = await request(app).post('/api/queues').set(auth).send({ project_id: project.id, name: 'plain' });
      expect(plain.body.rate_limit).toBeNull();
      expect(plain.body.default_timeout_seconds).toBe(300);
    });

    it('rejects out-of-range, non-integer and unknown-key values on create and patch', async () => {
      const { project, queue, auth } = await setup();
      const bad: Record<string, unknown>[] = [
        { rate_limit: rl(0, 1) },
        { rate_limit: rl(10001, 1) },
        { rate_limit: rl(10, 0) },
        { rate_limit: rl(10, 3601) },
        { rate_limit: rl(1.5, 1) },
        { rate_limit: rl(10, 1.5) },
        { rate_limit: rl('10', 1) },
        { rate_limit: { max: 10 } },
        { rate_limit: { max: 10, per_seconds: 1, burst: 5 } },
        { rate_limit: 5 },
        { default_timeout_seconds: 0 },
        { default_timeout_seconds: 901 },
        { default_timeout_seconds: 1.5 },
        { default_timeout_seconds: null },
      ];
      for (const b of bad) {
        const created = await request(app).post('/api/queues').set(auth).send({ project_id: project.id, name: 'x', ...b });
        expect({ b, status: created.status }).toEqual({ b, status: 400 });
        const patched = await request(app).patch(`/api/queues/${queue.id}`).set(auth).send(b);
        expect({ b, status: patched.status }).toEqual({ b, status: 400 });
      }
      expect(await db.collection('queues').countDocuments({ project_id: project.id })).toBe(1);
    });

    it('accepts the bounds', async () => {
      const { queue, auth } = await setup();
      for (const b of [
        { rate_limit: rl(1, 1), default_timeout_seconds: 1 },
        { rate_limit: rl(10000, 3600), default_timeout_seconds: 900 },
      ]) {
        const res = await request(app).patch(`/api/queues/${queue.id}`).set(auth).send(b);
        expect(res.status).toBe(200);
        expect(res.body.rate_limit).toEqual(b.rate_limit);
        expect(res.body.default_timeout_seconds).toBe(b.default_timeout_seconds);
      }
    });

    it('patching null clears the limit and its bucket; other fields stay untouched', async () => {
      const { queue, auth } = await setup();
      await db.collection('queues').updateOne({ id: queue.id }, { $set: { running_count: 2 } });
      await request(app).patch(`/api/queues/${queue.id}`).set(auth).send({ rate_limit: rl(5, 10), is_paused: true });
      await db.collection('queues').updateOne({ id: queue.id }, { $set: { tokens: 1, refilled_at: new Date() } });

      // A patch that leaves rate_limit out keeps the limit and the bucket.
      const other = await request(app).patch(`/api/queues/${queue.id}`).set(auth).send({ priority: 7 });
      expect(other.body.rate_limit).toEqual({ max: 5, per_seconds: 10 });
      expect((await db.collection('queues').findOne({ id: queue.id }))!.tokens).toBe(1);

      const cleared = await request(app).patch(`/api/queues/${queue.id}`).set(auth).send({ rate_limit: null });
      expect(cleared.status).toBe(200);
      expect(cleared.body.rate_limit).toBeNull();
      expect(cleared.body.is_paused).toBe(true);
      expect(cleared.body.priority).toBe(7);
      expect(cleared.body.running_count).toBe(2);
      expect(cleared.body.concurrency_limit).toBe(queue.concurrency_limit);
      expect(cleared.body.default_timeout_seconds).toBeUndefined();
      const stored = (await db.collection('queues').findOne({ id: queue.id }))!;
      expect(stored.tokens).toBeUndefined();
      expect(stored.refilled_at).toBeUndefined();
    });
  });

  describe('pause (Task 2.3)', () => {
    it('pausing and resuming leaves running_count alone', async () => {
      const { queue, auth } = await setup();
      await db.collection('queues').updateOne({ id: queue.id }, { $set: { running_count: 2 } });
      const paused = await request(app).patch(`/api/queues/${queue.id}`).set(auth).send({ is_paused: true });
      expect(paused.status).toBe(200);
      expect(paused.body.is_paused).toBe(true);
      expect((await db.collection('queues').findOne({ id: queue.id }))!.running_count).toBe(2);
      await request(app).patch(`/api/queues/${queue.id}`).set(auth).send({ is_paused: false });
      expect((await db.collection('queues').findOne({ id: queue.id }))!.running_count).toBe(2);
    });

    it('pausing while jobs run lets them finish, returns running_count to 0 and blocks new claims until resumed (Review Focus 5)', async () => {
      const { queue, auth } = await setup();
      const w = new RelayWorker(db, {
        name: 'pause-test',
        concurrency: 5,
        pollIntervalMs: 30,
        heartbeatIntervalMs: 200,
        reaperIntervalMs: 200,
        renewIntervalMs: 100,
        shutdownDeadlineMs: 1000,
      });
      workers.push(w);
      await w.start();

      const create = async (ms: number) => {
        const res = await request(app).post('/api/jobs').set(auth).send({ queue_id: queue.id, type: 'sleep', payload: { ms } });
        expect(res.status).toBe(201);
        return res.body.id as string;
      };
      const status = async (id: string) => (await db.collection('jobs').findOne({ id }))!.status;
      const running = async () => (await db.collection('queues').findOne({ id: queue.id }))!.running_count ?? 0;

      const a = await create(600);
      const b = await create(600);
      await waitFor(async () => (await status(a)) === 'running' && (await status(b)) === 'running');

      await request(app).patch(`/api/queues/${queue.id}`).set(auth).send({ is_paused: true });
      // Let any poll that listed the queue before the pause finish, so only the pause itself is under test.
      await new Promise((r) => setTimeout(r, 200));
      const late = await create(50);

      // The running jobs finish normally and release their slots...
      await waitFor(async () => (await status(a)) === 'completed' && (await status(b)) === 'completed');
      await waitFor(async () => (await running()) === 0);
      // ...and the job created during the pause is not claimed, however long we give the poller.
      await new Promise((r) => setTimeout(r, 400));
      const lateDoc = (await db.collection('jobs').findOne({ id: late }))!;
      expect(lateDoc.status).toBe('queued');
      expect(lateDoc.attempt_count).toBe(0);
      expect(await running()).toBe(0);

      await request(app).patch(`/api/queues/${queue.id}`).set(auth).send({ is_paused: false });
      await waitFor(async () => (await status(late)) === 'completed');
      await waitFor(async () => (await running()) === 0);
    });
  });

  describe('body limit (S10)', () => {
    it('JSON over 1 MB is 413', async () => {
      const { queue, auth } = await setup();
      const res = await request(app)
        .post('/api/jobs')
        .set(auth)
        .send({ queue_id: queue.id, type: 'log_message', payload: { message: 'x'.repeat(1_100_000) } });
      expect(res.status).toBe(413);
      expect(await db.collection('jobs').countDocuments()).toBe(0);
    });

    it('JSON just under the limit is accepted', async () => {
      const { queue, auth } = await setup();
      const res = await request(app)
        .post('/api/jobs')
        .set(auth)
        .send({ queue_id: queue.id, type: 'log_message', payload: { message: 'x'.repeat(900_000) } });
      expect(res.status).toBe(201);
    });
  });

  describe('start time and retry bounds (Task 5.2)', () => {
    it('run_at with delay_seconds is 400, delay_seconds is capped at a year, retry delays at 30 days', async () => {
      const { queue, auth } = await setup();
      const send = (b: object) => request(app).post('/api/jobs').set(auth).send({ queue_id: queue.id, type: 'noop', ...b });
      const runAt = new Date(Date.now() + 60_000).toISOString();
      expect((await send({ run_at: runAt, delay_seconds: 5 })).status).toBe(400);
      expect((await send({ delay_seconds: 365 * 24 * 3600 })).status).toBe(201);
      expect((await send({ delay_seconds: 365 * 24 * 3600 + 1 })).status).toBe(400);
      const recurring = (retry: object) =>
        request(app)
          .post('/api/jobs/recurring')
          .set(auth)
          .send({ queue_id: queue.id, name: 'n', cron_expression: '* * * * *', job_type: 'noop', retry });
      const retry = { strategy: 'fixed', base_delay_seconds: 1, max_delay_seconds: 30 * 24 * 3600, max_attempts: 3 };
      expect((await recurring(retry)).status).toBe(201);
      expect((await recurring({ ...retry, max_delay_seconds: 30 * 24 * 3600 + 1 })).status).toBe(400);
    });
  });

  describe('attempt timeline (Task 8.3)', () => {
    it('returns a lost and a completed attempt in order with fence, http_status and no secrets', async () => {
      const { queue, auth } = await setup();
      const job = await makeJob(db, queue.id, { status: 'completed', attempt_count: 2, fence: 2 });
      const t0 = new Date(Date.now() - 60_000);
      // Inserted newest first: the endpoint must order by attempt_number.
      await db.collection('job_executions').insertMany([
        {
          id: 'exec-2', job_id: job.id, worker_id: 'w2', attempt_number: 2, fence: 2, status: 'completed',
          started_at: t0, finished_at: new Date(), duration_ms: 150, error: null, http_status: 200,
          headers_enc: 'v1:AAAA:BBBB:CCCC', signing_secret: 'whsec_leak',
        },
        {
          id: 'exec-1', job_id: job.id, worker_id: 'w1', attempt_number: 1, fence: 1, status: 'lost',
          started_at: new Date(t0.getTime() - 30_000), finished_at: t0, duration_ms: 30_000,
          error: 'lease expired (worker lost)', http_status: null,
        },
      ]);

      const res = await request(app).get(`/api/jobs/${job.id}`).set(auth);
      expect(res.status).toBe(200);
      const ex = res.body.executions;
      expect(ex.map((e: any) => [e.attempt_number, e.fence, e.status, e.http_status])).toEqual([
        [1, 1, 'lost', null],
        [2, 2, 'completed', 200],
      ]);
      expect(ex[0].error).toBe('lease expired (worker lost)');
      const raw = JSON.stringify(res.body);
      expect(raw).not.toContain('headers_enc');
      expect(raw).not.toContain('whsec_leak');
    });
  });

  describe('http jobs on the dashboard path (Task 5.2, Review Focus 3)', () => {
    const url = 'https://hooks.example.com/relay';

    it('encrypts headers, and measures the body in bytes for single and batch creates', async () => {
      const { queue, auth } = await setup();
      const make = (body: unknown, headers?: Record<string, string>) => ({
        queue_id: queue.id,
        type: 'http',
        payload: { url, body, headers },
      });
      const ok = await request(app).post('/api/jobs').set(auth).send(make('a'.repeat(262142), { Authorization: 'Bearer dash-secret' }));
      expect(ok.status).toBe(201);
      const stored = (await db.collection('jobs').findOne({ id: ok.body.id }))!;
      expect(stored.payload.headers).toBeUndefined();
      expect(stored.payload.headers_enc).toMatch(/^v1:/);
      expect(JSON.stringify(stored)).not.toContain('dash-secret');
      expect(ok.body.payload.headers).toEqual({ Authorization: '••••' });

      for (const body of ['a'.repeat(262143), 'é'.repeat(131073)]) {
        const res = await request(app).post('/api/jobs').set(auth).send(make(body));
        expect(res.status).toBe(413);
        expect(res.body).toEqual({ error: 'payload.body exceeds 262144 bytes' });
      }
      const batch = await request(app)
        .post('/api/jobs/batch')
        .set(auth)
        .send({ queue_id: queue.id, jobs: [{ type: 'noop' }, { type: 'http', payload: { url, body: 'é'.repeat(131073) } }] });
      expect(batch.status).toBe(413);
      expect(await db.collection('jobs').countDocuments()).toBe(1);

      const invalid = await request(app).post('/api/jobs').set(auth).send({ queue_id: queue.id, type: 'http', payload: { url: 'file:///etc/passwd' } });
      expect(invalid.status).toBe(400);
    });
  });

  describe('idempotent creation (B6, R8)', () => {
    it('single create is 201, and a repeat of the same key is 200 with the same job', async () => {
      const { queue, auth } = await setup();
      const send = () =>
        request(app).post('/api/jobs').set(auth).send({ queue_id: queue.id, type: 'log_message', idempotency_key: 'once' });
      const first = await send();
      expect(first.status).toBe(201);
      expect(first.body.deduplicated).toBeUndefined();
      const again = await send();
      expect(again.status).toBe(200);
      expect(again.body.id).toBe(first.body.id);
      expect(again.body.deduplicated).toBe(true);
      expect(await db.collection('jobs').countDocuments()).toBe(1);
    });

    it('batch marks duplicates, including a repeat inside the same batch, and is 201 when something was created', async () => {
      const { queue, auth } = await setup();
      const pre = await request(app).post('/api/jobs').set(auth).send({ queue_id: queue.id, type: 'log_message', idempotency_key: 'k1' });
      const res = await request(app)
        .post('/api/jobs/batch')
        .set(auth)
        .send({
          queue_id: queue.id,
          jobs: [
            { type: 'log_message', idempotency_key: 'k1' },
            { type: 'log_message', idempotency_key: 'k2' },
            { type: 'log_message', idempotency_key: 'k2' },
            { type: 'log_message' },
          ],
        });
      expect(res.status).toBe(201);
      expect(res.body.count).toBe(4);
      expect(res.body.jobs.map((j: any) => j.deduplicated)).toEqual([true, false, true, false]);
      expect(res.body.jobs[0].id).toBe(pre.body.id);
      expect(res.body.jobs[2].id).toBe(res.body.jobs[1].id);
      expect(await db.collection('jobs').countDocuments()).toBe(3);
    });

    it('a batch whose jobs are all duplicates is 200', async () => {
      const { queue, auth } = await setup();
      const payload = {
        queue_id: queue.id,
        jobs: [
          { type: 'log_message', idempotency_key: 'a' },
          { type: 'log_message', idempotency_key: 'b' },
        ],
      };
      expect((await request(app).post('/api/jobs/batch').set(auth).send(payload)).status).toBe(201);
      const again = await request(app).post('/api/jobs/batch').set(auth).send(payload);
      expect(again.status).toBe(200);
      expect(again.body.jobs.every((j: any) => j.deduplicated === true)).toBe(true);
      expect(await db.collection('jobs').countDocuments()).toBe(2);
    });
  });
});
