import request from 'supertest';
import { Db } from 'mongodb';
import { startTestDb, resetDb, stopTestDb, testDbConnection } from '../helpers/db';
import { makeOrgProjectQueue } from '../helpers/factories';
import { createApp, AppConfig } from '../../src/app';
import { connectDb, closeDb } from '../../src/db/client';
import { SCHEMA_VERSION } from '../../src/db/migrations';
import { ensureIndexes } from '../../src/db/indexes';
import { generateApiKey } from '../../src/security/apiKeys';
import { reserveSlot } from '../../src/core/slots';
import { claimJob } from '../../src/core/claim';
import { decryptString } from '../../src/security/crypto';

const cfg = (over: Partial<AppConfig> = {}): AppConfig => ({
  dashboardOrigin: 'http://localhost:5173',
  trustProxy: false,
  allowRegistration: 'true',
  v1RateLimitPerSec: 1000, // the rate-limit test builds its own app with the default
  ...over,
});

const RECEIVER = 'https://hooks.example.com/relay';
// A body whose JSON form (with its two quotes) is exactly `bytes` bytes of UTF-8.
const bodyOfBytes = (bytes: number) => 'a'.repeat(bytes - 2);

describe('/v1 public API', () => {
  let db: Db;
  const app = createApp(cfg());

  beforeAll(async () => {
    db = await startTestDb();
    await ensureIndexes(db); // unique idempotency, {project_id,name} and rate_windows indexes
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

  /** A project with a queue and a live API key. */
  async function setup() {
    const made = await makeOrgProjectQueue(db);
    const { key, hash, prefix } = generateApiKey();
    await db.collection('projects').updateOne({ id: made.project.id }, { $set: { api_key_hash: hash, api_key_prefix: prefix } });
    return { ...made, key, auth: { Authorization: `Bearer ${key}` } };
  }

  const post = (a: any, path: string, auth: Record<string, string>) => request(a).post(path).set(auth);

  describe('API key auth', () => {
    it('missing, malformed, unknown and revoked keys are all 401 { error: "Invalid API key" }', async () => {
      const { project, key } = await setup();
      const other = generateApiKey().key;
      const attempts: Record<string, string>[] = [
        {},
        { Authorization: 'Bearer' },
        { Authorization: 'Bearer not-a-key' },
        { Authorization: `Bearer ${key.slice(0, -1)}` },
        { Authorization: `Basic ${key}` },
        { Authorization: `Bearer ${other}` },
      ];
      for (const h of attempts) {
        const res = await request(app).get('/v1/jobs/whatever').set(h);
        expect(res.status).toBe(401);
        expect(res.body).toEqual({ error: 'Invalid API key' });
      }
      await db.collection('projects').updateOne({ id: project.id }, { $set: { api_key_hash: null, api_key_prefix: null } });
      expect((await request(app).get('/v1/jobs/x').set({ Authorization: `Bearer ${key}` })).status).toBe(401);
    });

    it('a dashboard JWT is not an API key', async () => {
      const res = await request(app).get('/v1/jobs/x').set({ Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.e30.x' });
      expect(res.status).toBe(401);
    });
  });

  describe('creating jobs', () => {
    it('curl-equivalent create with an API key returns 201 and the job is runnable', async () => {
      const { queue, auth } = await setup();
      const res = await post(app, `/v1/queues/${queue.name}/jobs`, auth).send({ type: 'noop', payload: { a: 1 } });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ queue_id: queue.id, type: 'noop', status: 'queued', payload: { a: 1 }, attempt_count: 0 });
      expect(res.body).not.toHaveProperty('_id');
      expect(res.headers['cache-control']).toBe('no-store');

      const reservation = await reserveSlot(db, queue.id, 'w1');
      const claimed = await claimJob(db, queue.id, 'w1', reservation!);
      expect(claimed?.id).toBe(res.body.id);
      expect(claimed?.status).toBe('running');
    });

    it('supports delay_seconds, run_at, priority, timeout_seconds and a retry override', async () => {
      const { queue, auth } = await setup();
      const retry = { strategy: 'exponential', base_delay_seconds: 2, max_delay_seconds: 60, max_attempts: 7 };
      const res = await post(app, `/v1/queues/${queue.name}/jobs`, auth).send({
        type: 'noop',
        delay_seconds: 3600,
        priority: 5,
        timeout_seconds: 42,
        retry,
      });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ status: 'scheduled', priority: 5, timeout_ms: 42000, max_attempts: 7, retry });
      const bad = await post(app, `/v1/queues/${queue.name}/jobs`, auth).send({ type: 'noop', retry: { ...retry, max_attempts: 0 } });
      expect(bad.status).toBe(400);
    });

    it('unknown queue name is 404 Queue "x" not found in this project, even if another project has it', async () => {
      const { auth } = await setup();
      const other = await setup();
      await db.collection('queues').updateOne({ id: other.queue.id }, { $set: { name: 'only-theirs' } });
      for (const name of ['x', 'only-theirs']) {
        const res = await post(app, `/v1/queues/${name}/jobs`, auth).send({ type: 'noop' });
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ error: `Queue "${name}" not found in this project` });
      }
      expect(await db.collection('jobs').countDocuments()).toBe(0);
    });

    it('the Idempotency-Key header dedupes (201 then 200 with deduplicated)', async () => {
      const { queue, auth } = await setup();
      const url = `/v1/queues/${queue.name}/jobs`;
      const first = await post(app, url, auth).set('Idempotency-Key', 'order-1').send({ type: 'noop' });
      const second = await post(app, url, auth).set('Idempotency-Key', 'order-1').send({ type: 'noop' });
      expect(first.status).toBe(201);
      expect(first.body.idempotency_key).toBe('order-1');
      expect(second.status).toBe(200);
      expect(second.body).toMatchObject({ id: first.body.id, deduplicated: true });
      // The body field is the same key.
      const third = await post(app, url, auth).send({ type: 'noop', idempotency_key: 'order-1' });
      expect(third.status).toBe(200);
      expect(third.body.id).toBe(first.body.id);
      expect(await db.collection('jobs').countDocuments()).toBe(1);
      // Two different keys are ambiguous.
      const clash = await post(app, url, auth).set('Idempotency-Key', 'a').send({ type: 'noop', idempotency_key: 'b' });
      expect(clash.status).toBe(400);
    });

    it('run_at together with delay_seconds is 400; delays and retry values are bounded', async () => {
      const { queue, auth } = await setup();
      const url = `/v1/queues/${queue.name}/jobs`;
      const both = await post(app, url, auth).send({ type: 'noop', run_at: new Date(Date.now() + 60_000).toISOString(), delay_seconds: 5 });
      expect(both.status).toBe(400);
      expect(JSON.stringify(both.body)).toContain('either run_at or delay_seconds');

      const year = 365 * 24 * 3600;
      expect((await post(app, url, auth).send({ type: 'noop', delay_seconds: year })).status).toBe(201);
      expect((await post(app, url, auth).send({ type: 'noop', delay_seconds: year + 1 })).status).toBe(400);
      expect((await post(app, url, auth).send({ type: 'noop', delay_seconds: 1e300 })).status).toBe(400);
      const retry = { strategy: 'fixed', base_delay_seconds: 1, max_delay_seconds: 2, max_attempts: 3 };
      const month = 30 * 24 * 3600;
      expect((await post(app, url, auth).send({ type: 'noop', retry: { ...retry, max_delay_seconds: month } })).status).toBe(201);
      expect((await post(app, url, auth).send({ type: 'noop', retry: { ...retry, base_delay_seconds: month + 1 } })).status).toBe(400);
      expect((await post(app, url, auth).send({ type: 'noop', retry: { ...retry, max_delay_seconds: 1e300 } })).status).toBe(400);
      // The same bounds apply to schedule templates.
      const sched = await post(app, '/v1/schedules', auth).send({
        queue: queue.name, name: 's', cron: '* * * * *', type: 'noop', retry: { ...retry, base_delay_seconds: month + 1 },
      });
      expect(sched.status).toBe(400);
      // And in a batch item.
      const batch = await post(app, `${url}/batch`, auth).send({ jobs: [{ type: 'noop', run_at: new Date(Date.now() + 60_000).toISOString(), delay_seconds: 1 }] });
      expect(batch.status).toBe(400);
    });

    it('rejects an invalid body with 400 and does not create a job', async () => {
      const { queue, auth } = await setup();
      const url = `/v1/queues/${queue.name}/jobs`;
      expect((await post(app, url, auth).send({})).status).toBe(400);
      expect((await post(app, url, auth).set('Content-Type', 'application/json').send('{nope')).status).toBe(400);
      expect((await post(app, url, auth).send({ type: 'http', payload: { url: 'ftp://x' } })).status).toBe(400);
      expect(await db.collection('jobs').countDocuments()).toBe(0);
    });
  });

  describe('http jobs: headers at rest and in responses (S7)', () => {
    it('stored http job has headers_enc and no plaintext headers', async () => {
      const { queue, auth } = await setup();
      const res = await post(app, `/v1/queues/${queue.name}/jobs`, auth).send({
        type: 'http',
        payload: { url: RECEIVER, headers: { Authorization: 'Bearer x', 'X-Trace': 'abc' }, body: { hello: 'world' } },
      });
      expect(res.status).toBe(201);
      const stored = (await db.collection('jobs').findOne({ id: res.body.id }))!;
      expect(stored.payload.headers).toBeUndefined();
      expect(typeof stored.payload.headers_enc).toBe('string');
      expect(JSON.stringify(stored)).not.toContain('Bearer x');
      expect(JSON.parse(decryptString(stored.payload.headers_enc))).toEqual({ Authorization: 'Bearer x', 'X-Trace': 'abc' });
      expect(stored.payload.method).toBe('POST');
    });

    it('GET job redacts the Authorization header value and never shows headers_enc', async () => {
      const { queue, auth } = await setup();
      const created = await post(app, `/v1/queues/${queue.name}/jobs`, auth).send({
        type: 'http',
        payload: { url: RECEIVER, headers: { Authorization: 'Bearer x', 'X-Trace': 'abc' } },
      });
      for (const body of [created.body, (await request(app).get(`/v1/jobs/${created.body.id}`).set(auth)).body]) {
        expect(body.payload.headers).toEqual({ Authorization: '••••', 'X-Trace': 'abc' });
        expect(JSON.stringify(body)).not.toContain('headers_enc');
        expect(JSON.stringify(body)).not.toContain('Bearer x');
      }
    });

    it('rejects reserved headers and non-http urls with 400', async () => {
      const { queue, auth } = await setup();
      const res = await post(app, `/v1/queues/${queue.name}/jobs`, auth).send({
        type: 'http',
        payload: { url: RECEIVER, headers: { 'Relay-Signature': 'forged' } },
      });
      expect(res.status).toBe(400);
    });

    it('a client-supplied headers_enc is dropped, not stored', async () => {
      const { queue, auth } = await setup();
      const res = await post(app, `/v1/queues/${queue.name}/jobs`, auth).send({
        type: 'http',
        payload: { url: RECEIVER, headers_enc: 'v1:a:b:c' },
      });
      expect(res.status).toBe(201);
      expect((await db.collection('jobs').findOne({ id: res.body.id }))!.payload.headers_enc).toBeUndefined();
    });
  });

  describe('http body size is measured in bytes (Review Focus 3)', () => {
    const create = (queueName: string, auth: Record<string, string>, body: unknown) =>
      post(app, `/v1/queues/${queueName}/jobs`, auth).send({ type: 'http', payload: { url: RECEIVER, body } });

    it('body exactly 262144 bytes is 201; 262145 is 413', async () => {
      const { queue, auth } = await setup();
      expect((await create(queue.name, auth, bodyOfBytes(262144))).status).toBe(201);
      const over = await create(queue.name, auth, bodyOfBytes(262145));
      expect(over.status).toBe(413);
      expect(over.body).toEqual({ error: 'payload.body exceeds 262144 bytes' });
      expect(await db.collection('jobs').countDocuments()).toBe(1);
    });

    it('131073 x "é" (2 bytes each) is 413 although it is under 262144 characters', async () => {
      const { queue, auth } = await setup();
      const res = await create(queue.name, auth, 'é'.repeat(131073));
      expect(res.status).toBe(413);
      expect(res.body).toEqual({ error: 'payload.body exceeds 262144 bytes' });
      // 131071 x "é" is exactly at the cap.
      expect((await create(queue.name, auth, 'é'.repeat(131071))).status).toBe(201);
    });
  });

  describe('request body limits', () => {
    it('a single-job request over 300 KB is 413 with the usual JSON error shape', async () => {
      const { queue, auth } = await setup();
      const res = await post(app, `/v1/queues/${queue.name}/jobs`, auth).send({ type: 'noop', payload: { pad: 'x'.repeat(310_000) } });
      expect(res.status).toBe(413);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(res.body).toEqual({ error: 'Request body too large' });
    });

    it('a batch over 5 MB is 413; a 1 MB batch is accepted where a single job would not be', async () => {
      const { queue, auth } = await setup();
      const url = `/v1/queues/${queue.name}/jobs/batch`;
      const huge = await post(app, url, auth).send({ jobs: [{ type: 'noop', payload: { pad: 'x'.repeat(5_300_000) } }] });
      expect(huge.status).toBe(413);
      expect(huge.body).toEqual({ error: 'Request body too large' });
      const jobs = Array.from({ length: 4 }, (_, i) => ({ type: 'noop', payload: { i, pad: 'x'.repeat(250_000) } }));
      expect((await post(app, url, auth).send({ jobs })).status).toBe(201);
    });
  });

  describe('batch', () => {
    it('creates up to 1000 jobs sharing a batch_id, and masks http headers in every row', async () => {
      const { queue, auth } = await setup();
      const url = `/v1/queues/${queue.name}/jobs/batch`;
      const res = await post(app, url, auth).send({
        jobs: [
          { type: 'noop', payload: { n: 1 } },
          { type: 'http', payload: { url: RECEIVER, headers: { Authorization: 'Bearer batch-secret' } } },
        ],
      });
      expect(res.status).toBe(201);
      expect(res.body.count).toBe(2);
      expect(new Set(res.body.jobs.map((j: any) => j.batch_id)).size).toBe(1);
      expect(res.body.jobs[1].payload.headers).toEqual({ Authorization: '••••' });
      expect(JSON.stringify(res.body)).not.toContain('batch-secret');
      expect(JSON.stringify(res.body)).not.toContain('headers_enc');

      const many = Array.from({ length: 1000 }, () => ({ type: 'noop' }));
      expect((await post(app, url, auth).send({ jobs: many })).status).toBe(201);
      expect((await post(app, url, auth).send({ jobs: [...many, { type: 'noop' }] })).status).toBe(400);
      expect((await post(app, url, auth).send({ jobs: [] })).status).toBe(400);
    });

    it('the Idempotency-Key header is not supported on batch: 400, nothing created', async () => {
      const { queue, auth } = await setup();
      const res = await post(app, `/v1/queues/${queue.name}/jobs/batch`, auth).set('Idempotency-Key', 'k').send({ jobs: [{ type: 'noop' }] });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/not supported on batch/);
      expect(await db.collection('jobs').countDocuments()).toBe(0);
    });

    it('applies the byte limit to batch items and creates nothing when one is over', async () => {
      const { queue, auth } = await setup();
      const res = await post(app, `/v1/queues/${queue.name}/jobs/batch`, auth).send({
        jobs: [
          { type: 'noop' },
          { type: 'http', payload: { url: RECEIVER, body: 'é'.repeat(131073) } },
        ],
      });
      expect(res.status).toBe(413);
      expect(res.body).toEqual({ error: 'payload.body exceeds 262144 bytes' });
      expect(await db.collection('jobs').countDocuments()).toBe(0);
    });

    it('marks duplicate idempotency keys as deduplicated, 200 when nothing is new', async () => {
      const { queue, auth } = await setup();
      const url = `/v1/queues/${queue.name}/jobs/batch`;
      const jobs = [{ type: 'noop', idempotency_key: 'a' }, { type: 'noop', idempotency_key: 'a' }];
      const first = await post(app, url, auth).send({ jobs });
      expect(first.status).toBe(201);
      expect(first.body.jobs.map((j: any) => j.deduplicated)).toEqual([false, true]);
      const again = await post(app, url, auth).send({ jobs });
      expect(again.status).toBe(200);
      expect(await db.collection('jobs').countDocuments()).toBe(1);
    });
  });

  describe('tenant scoping (S5)', () => {
    it('project A key cannot read or cancel a project B job: 404 { error: "Not found" }', async () => {
      const a = await setup();
      const b = await setup();
      const job = await post(app, `/v1/queues/${b.queue.name}/jobs`, b.auth).send({ type: 'noop', delay_seconds: 3600 });
      expect(job.status).toBe(201);

      const get = await request(app).get(`/v1/jobs/${job.body.id}`).set(a.auth);
      expect(get.status).toBe(404);
      expect(get.body).toEqual({ error: 'Not found' });
      const cancel = await post(app, `/v1/jobs/${job.body.id}/cancel`, a.auth);
      expect(cancel.status).toBe(404);
      expect(cancel.body).toEqual({ error: 'Not found' });
      expect((await db.collection('jobs').findOne({ id: job.body.id }))!.status).toBe('scheduled');

      // An unknown id is indistinguishable from a foreign one.
      const unknown = await request(app).get('/v1/jobs/does-not-exist').set(a.auth);
      expect(unknown.status).toBe(404);
      expect(unknown.body).toEqual({ error: 'Not found' });
      // The owner can.
      expect((await request(app).get(`/v1/jobs/${job.body.id}`).set(b.auth)).status).toBe(200);
    });

    it('cancels an own scheduled job (200) and refuses a finished one (409)', async () => {
      const { queue, auth } = await setup();
      const job = await post(app, `/v1/queues/${queue.name}/jobs`, auth).send({ type: 'noop', delay_seconds: 3600 });
      const ok = await post(app, `/v1/jobs/${job.body.id}/cancel`, auth);
      expect(ok.status).toBe(200);
      expect(ok.body.status).toBe('cancelled');
      expect((await post(app, `/v1/jobs/${job.body.id}/cancel`, auth)).status).toBe(409);
    });

    it('schedules of another project are 404 for get-by-patch and delete, and absent from the list', async () => {
      const a = await setup();
      const b = await setup();
      const created = await post(app, '/v1/schedules', b.auth).send({ queue: b.queue.name, name: 's', cron: '*/5 * * * *', type: 'noop' });
      expect(created.status).toBe(201);
      const patch = await request(app).patch(`/v1/schedules/${created.body.id}`).set(a.auth).send({ name: 'hijack' });
      expect(patch.status).toBe(404);
      expect(patch.body).toEqual({ error: 'Not found' });
      const del = await request(app).delete(`/v1/schedules/${created.body.id}`).set(a.auth);
      expect(del.status).toBe(404);
      expect(del.body).toEqual({ error: 'Not found' });
      expect((await request(app).get('/v1/schedules').set(a.auth)).body.data).toEqual([]);
      expect((await db.collection('scheduled_jobs').findOne({ id: created.body.id }))!.name).toBe('s');
      // A queue name from another project does not resolve.
      await db.collection('queues').updateOne({ id: b.queue.id }, { $set: { name: 'theirs' } });
      const cross = await post(app, '/v1/schedules', a.auth).send({ queue: 'theirs', name: 'n', cron: '* * * * *', type: 'noop' });
      expect(cross.status).toBe(404);
      expect(cross.body).toEqual({ error: 'Queue "theirs" not found in this project' });
    });

    it('unknown /v1 paths are a JSON 404', async () => {
      const { auth } = await setup();
      const res = await request(app).get('/v1/nothing').set(auth);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'Not found' });
    });
  });

  describe('schedules', () => {
    async function create(a: any, auth: Record<string, string>, queue: string, over: Record<string, unknown> = {}) {
      return post(a, '/v1/schedules', auth).send({ queue, name: 'nightly', cron: '0 3 * * *', type: 'noop', payload: { x: 1 }, ...over });
    }

    it('creates, lists, patches and deletes', async () => {
      const { queue, auth } = await setup();
      const res = await create(app, auth, queue.name, { timezone: 'America/New_York', priority: 2 });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        queue: queue.name,
        queue_id: queue.id,
        name: 'nightly',
        cron: '0 3 * * *',
        timezone: 'America/New_York',
        type: 'noop',
        payload: { x: 1 },
        priority: 2,
        is_active: true,
        last_run_at: null,
      });
      expect(new Date(res.body.next_run_at).getTime()).toBeGreaterThan(Date.now());
      expect(res.body).not.toHaveProperty('_id');

      const list = await request(app).get('/v1/schedules').set(auth);
      expect(list.status).toBe(200);
      expect(list.body.data.map((s: any) => s.id)).toEqual([res.body.id]);

      const patched = await request(app).patch(`/v1/schedules/${res.body.id}`).set(auth).send({ name: 'renamed', is_active: false });
      expect(patched.status).toBe(200);
      expect(patched.body).toMatchObject({ name: 'renamed', is_active: false, cron: '0 3 * * *' });
      expect(patched.body.next_run_at).toBe(res.body.next_run_at); // unchanged cron: unchanged next run

      expect((await request(app).delete(`/v1/schedules/${res.body.id}`).set(auth)).status).toBe(204);
      expect((await request(app).delete(`/v1/schedules/${res.body.id}`).set(auth)).status).toBe(404);
      expect(await db.collection('scheduled_jobs').countDocuments()).toBe(0);
    });

    it('PATCH with queue_id or queue is 400 and changes nothing', async () => {
      const { queue, auth } = await setup();
      const created = await create(app, auth, queue.name);
      for (const extra of [{ queue_id: queue.id }, { queue: queue.name }, { name: 'ok', queue_id: queue.id }, { unknown: 1 }]) {
        const res = await request(app).patch(`/v1/schedules/${created.body.id}`).set(auth).send(extra);
        expect(res.status).toBe(400);
      }
      expect((await db.collection('scheduled_jobs').findOne({ id: created.body.id }))!.name).toBe('nightly');
      expect((await request(app).patch(`/v1/schedules/${created.body.id}`).set(auth).send({})).status).toBe(400);
    });

    it('validates cron and timezone on create and patch (400), and recomputes next_run_at when they change', async () => {
      const { queue, auth } = await setup();
      expect((await create(app, auth, queue.name, { cron: '0 0 30 2 *' })).status).toBe(400);
      expect((await create(app, auth, queue.name, { cron: 'nope' })).status).toBe(400);
      expect((await create(app, auth, queue.name, { timezone: 'Mars/Olympus' })).status).toBe(400);
      expect(await db.collection('scheduled_jobs').countDocuments()).toBe(0);

      const created = await create(app, auth, queue.name, { cron: '0 3 1 1 *' }); // once a year
      const id = created.body.id;
      const patch = (b: object) => request(app).patch(`/v1/schedules/${id}`).set(auth).send(b);
      expect((await patch({ cron: '0 0 30 2 *' })).status).toBe(400);
      expect((await patch({ timezone: 'Mars/Olympus' })).status).toBe(400);
      expect((await db.collection('scheduled_jobs').findOne({ id }))!.cron_expression).toBe('0 3 1 1 *');

      const everyMinute = await patch({ cron: '* * * * *' });
      expect(everyMinute.status).toBe(200);
      const next = new Date(everyMinute.body.next_run_at).getTime();
      expect(next).toBeGreaterThan(Date.now());
      expect(next).toBeLessThanOrEqual(Date.now() + 60_000);

      const tz = await patch({ cron: '0 9 * * *', timezone: 'Asia/Tokyo' });
      expect(tz.body).toMatchObject({ cron: '0 9 * * *', timezone: 'Asia/Tokyo' });
      expect(new Date(tz.body.next_run_at).getUTCMinutes()).toBe(0);
      expect(new Date(tz.body.next_run_at).getUTCHours()).toBe(0); // 09:00 JST is 00:00Z
    });

    it('an http template stores headers encrypted and shows them redacted', async () => {
      const { queue, auth } = await setup();
      const res = await create(app, auth, queue.name, {
        type: 'http',
        payload: { url: RECEIVER, headers: { Authorization: 'Bearer sched-secret' } },
      });
      expect(res.status).toBe(201);
      expect(res.body.payload.headers).toEqual({ Authorization: '••••' });
      const stored = (await db.collection('scheduled_jobs').findOne({ id: res.body.id }))!;
      expect(stored.payload.headers).toBeUndefined();
      expect(stored.payload.headers_enc).toMatch(/^v1:/);
      const list = await request(app).get('/v1/schedules').set(auth);
      expect(JSON.stringify(list.body)).not.toContain('sched-secret');
      expect(JSON.stringify(list.body)).not.toContain('headers_enc');
      // Changing the type needs a payload.
      const bad = await request(app).patch(`/v1/schedules/${res.body.id}`).set(auth).send({ type: 'noop' });
      expect(bad.status).toBe(400);
      const over = await create(app, auth, queue.name, { type: 'http', payload: { url: RECEIVER, body: 'é'.repeat(131073) } });
      expect(over.status).toBe(413);
    });
  });

  describe('rate limit', () => {
    // A fixed clock an hour ahead: windows are exact, and the TTL index cannot remove them mid-test.
    const T0 = Math.floor((Date.now() + 3_600_000) / 1000) * 1000 + 500;

    it('the 51st request in one second is 429 with Retry-After: 1', async () => {
      const a = createApp(cfg({ v1RateLimitPerSec: 50, v1Now: () => T0 }));
      const { queue, auth } = await setup();
      const other = await setup();
      const url = `/v1/queues/${queue.name}/jobs`;
      const results = await Promise.all(Array.from({ length: 51 }, () => post(a, url, auth).send({ type: 'noop' })));
      expect(results.filter((r) => r.status === 201)).toHaveLength(50);
      const limited = results.filter((r) => r.status === 429);
      expect(limited).toHaveLength(1);
      expect(limited[0].headers['retry-after']).toBe('1');
      expect(limited[0].body).toEqual({ error: 'Rate limit exceeded' });
      expect(await db.collection('jobs').countDocuments()).toBe(50); // the refused request created nothing

      // The limit is per key: another project's key is unaffected in the same second.
      expect((await request(a).get('/v1/jobs/x').set(other.auth)).status).toBe(404);
      // The window is stored under the key's hash with a TTL expiry two seconds after it.
      const win = (await db.collection('rate_windows').find({}).toArray()).find((w) => w.count > 50)!;
      expect(win.window).toBe(Math.floor(T0 / 1000));
      expect(win.key_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(win.expires_at.getTime()).toBe((win.window + 2) * 1000);
      expect(JSON.stringify(win)).not.toContain(auth.Authorization.slice(7));
    });

    it('the budget is available again in the next second', async () => {
      let t = T0;
      const a = createApp(cfg({ v1RateLimitPerSec: 2, v1Now: () => t }));
      const { auth } = await setup();
      const get = () => request(a).get('/v1/jobs/x').set(auth);
      const first = await Promise.all([get(), get(), get()]);
      expect(first.map((r) => r.status).sort()).toEqual([404, 404, 429]);
      t += 1000;
      expect((await get()).status).toBe(404);
    });

    it('requests with a bad key are refused before they are counted', async () => {
      await request(app).get('/v1/jobs/x').set({ Authorization: `Bearer ${generateApiKey().key}` });
      expect(await db.collection('rate_windows').countDocuments()).toBe(0);
    });
  });
});
