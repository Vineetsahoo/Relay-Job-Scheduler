import jwt from 'jsonwebtoken';
import request from 'supertest';
import { Db } from 'mongodb';
import { startTestDb, resetDb, stopTestDb, testDbConnection } from '../helpers/db';
import { makeOrgProjectQueue, TEST_SIGNING_SECRET } from '../helpers/factories';
import { addMember, bearer, forgeToken } from '../helpers/api';
import { createApp, AppConfig } from '../../src/app';
import { connectDb, closeDb } from '../../src/db/client';
import { SCHEMA_VERSION } from '../../src/db/migrations';
import { ensureIndexes } from '../../src/db/indexes';
import { hashApiKey, getSigningSecrets, generateApiKey } from '../../src/security/apiKeys';
import projectRoutes from '../../src/routes/projects';
import jobRoutes from '../../src/routes/jobs';
import deadLetterRoutes from '../../src/routes/deadLetter';
import queueRoutes from '../../src/routes/queues';

const cfg = (over: Partial<AppConfig> = {}): AppConfig => ({
  dashboardOrigin: 'http://localhost:5173',
  trustProxy: false,
  allowRegistration: 'true',
  ...over,
});

const FORBIDDEN_KEYS = new Set([
  'signing_secret',
  'signing_secret_prev',
  'signing_secret_prev_expires_at',
  'api_key_hash',
  'api_key',
  'password_hash',
  'password',
]);

/** Every object key at any depth. */
function allKeys(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) v.forEach((x) => allKeys(x, out));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      allKeys(x, out);
    }
  }
  return out;
}

describe('api security', () => {
  let db: Db;
  const app = createApp(cfg());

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

  async function setup() {
    const made = await makeOrgProjectQueue(db);
    const owner = await addMember(db, made.org.id, 'owner');
    const admin = await addMember(db, made.org.id, 'admin');
    const member = await addMember(db, made.org.id, 'member');
    return { ...made, owner, admin, member };
  }

  describe('secret-free responses (S1)', () => {
    it('no /api response contains signing_secret, api_key_hash or api_key', async () => {
      const { org, project, owner, member } = await setup();
      // The real secrets, created through the API.
      const key = (await request(app).post(`/api/projects/${project.id}/api-key`).set(bearer(owner.token))).body.key;
      const rot1 = (await request(app).post(`/api/projects/${project.id}/signing-secret/rotate`).set(bearer(owner.token))).body.secret;
      const rot2 = (await request(app).post(`/api/projects/${project.id}/signing-secret/rotate`).set(bearer(owner.token))).body.secret;
      const created = await request(app)
        .post('/api/projects')
        .set(bearer(owner.token))
        .send({ organization_id: org.id, name: 'Second' });
      expect(created.status).toBe(201);
      const createdSecret: string = created.body.signing_secret;
      // Fields a later change might add to the document must not leak either.
      await db.collection('projects').updateOne(
        { id: project.id },
        { $set: { api_key: 'LEGACY-PLAIN-KEY', future_secret_field: 'LEAK-ME', password_hash: 'LEAK-HASH' } }
      );
      const stored = await db.collection('projects').find({}).toArray();
      const sensitive = [
        key,
        rot1,
        rot2,
        createdSecret,
        'LEGACY-PLAIN-KEY',
        'LEAK-ME',
        'LEAK-HASH',
        ...stored.flatMap((p) => [p.api_key_hash, p.signing_secret, p.signing_secret_prev]).filter((x) => typeof x === 'string'),
      ];

      // Every GET route of the router mounted at /api (projects and organizations). If someone adds
      // one, this fails until it is covered below.
      const getPaths = (projectRoutes as any).stack
        .filter((l: any) => l.route?.methods.get)
        .map((l: any) => l.route.path)
        .sort();
      expect(getPaths).toEqual(['/organizations', '/projects', '/projects/:id']);

      const urls = [
        '/api/organizations',
        `/api/projects?organization_id=${org.id}`,
        `/api/projects/${project.id}`,
        `/api/projects/${created.body.id}`,
      ];
      for (const token of [owner.token, member.token]) {
        for (const url of urls) {
          const res = await request(app).get(url).set(bearer(token));
          expect(res.status).toBe(200);
          const text = JSON.stringify(res.body);
          for (const k of allKeys(res.body)) expect(FORBIDDEN_KEYS.has(k)).toBe(false);
          for (const s of sensitive) expect(text).not.toContain(s);
        }
      }
    });

    it('no job-bearing response (/api or /v1) contains headers_enc, signing_secret, a ciphertext or a plaintext header value', async () => {
      const { project, queue, owner } = await setup();
      const key = generateApiKey();
      await db.collection('projects').updateOne({ id: project.id }, { $set: { api_key_hash: key.hash, api_key_prefix: key.prefix } });
      const v1 = { Authorization: `Bearer ${key.key}` };
      const AUTH = 'Bearer PLAIN-AUTH-VALUE-123';
      const COOKIE = 'session=PLAIN-COOKIE-456';
      const httpPayload = { url: 'https://hooks.example.com/x', headers: { Authorization: AUTH, Cookie: COOKIE, 'X-Plain': 'visible' } };
      const dash = bearer(owner.token);
      const ids: string[] = [];

      // Every way a job gets created, through both APIs.
      const single = await request(app).post('/api/jobs').set(dash).send({ queue_id: queue.id, type: 'http', payload: httpPayload });
      expect(single.status).toBe(201);
      ids.push(single.body.id);
      const batch = await request(app)
        .post('/api/jobs/batch')
        .set(dash)
        .send({ queue_id: queue.id, jobs: [{ type: 'http', payload: httpPayload }, { type: 'noop' }] });
      expect(batch.status).toBe(201);
      ids.push(batch.body.jobs[0].id);
      const viaV1 = await request(app).post(`/v1/queues/${queue.name}/jobs`).set(v1).send({ type: 'http', payload: httpPayload });
      expect(viaV1.status).toBe(201);
      ids.push(viaV1.body.id);
      const v1Batch = await request(app).post(`/v1/queues/${queue.name}/jobs/batch`).set(v1).send({ jobs: [{ type: 'http', payload: httpPayload }] });
      expect(v1Batch.status).toBe(201);
      ids.push(v1Batch.body.jobs[0].id);
      const recurring = await request(app)
        .post('/api/jobs/recurring')
        .set(dash)
        .send({ queue_id: queue.id, name: 'r', cron_expression: '0 3 * * *', job_type: 'http', payload: httpPayload });
      expect(recurring.status).toBe(201);
      const v1Schedule = await request(app)
        .post('/v1/schedules')
        .set(v1)
        .send({ queue: queue.name, name: 's', cron: '0 4 * * *', type: 'http', payload: httpPayload });
      expect(v1Schedule.status).toBe(201);

      // A dead-letter entry (it keeps the encrypted payload as stored), executions and logs. Extra
      // fields a later change might add must not leak either.
      const stored = (await db.collection('jobs').findOne({ id: single.body.id }))!;
      await db.collection('dead_letter_entries').insertOne({
        id: 'dl-1',
        original_job_id: single.body.id,
        queue_id: queue.id,
        type: 'http',
        payload: stored.payload,
        attempt_count: 3,
        last_error: 'boom',
        reason: 'max_attempts',
        moved_at: new Date(),
        future_secret_field: 'LEAK-ME',
      });
      await db.collection('job_executions').insertOne({
        id: 'ex-1',
        job_id: single.body.id,
        worker_id: 'w1',
        attempt_number: 1,
        status: 'failed',
        started_at: new Date(),
        finished_at: new Date(),
        duration_ms: 5,
        error: 'x',
        future_secret_field: 'LEAK-ME',
        payload: stored.payload,
      });
      await db.collection('job_logs').insertOne({
        id: 'lg-1',
        job_id: single.body.id,
        level: 'info',
        message: 'm',
        created_at: new Date(),
        future_secret_field: 'LEAK-ME',
      });

      const projectDoc = (await db.collection('projects').findOne({ id: project.id }))!;
      const forbidden = [
        'headers_enc',
        'signing_secret',
        AUTH,
        'PLAIN-AUTH-VALUE-123',
        COOKIE,
        'PLAIN-COOKIE-456',
        'LEAK-ME',
        TEST_SIGNING_SECRET,
        stored.payload.headers_enc,
        projectDoc.signing_secret,
        key.key,
        key.hash,
      ];
      const ciphertext = /v1:[A-Za-z0-9+/]+={0,2}:[A-Za-z0-9+/]+={0,2}:[A-Za-z0-9+/]+={0,2}/;
      const scan = (label: string, body: unknown) => {
        const text = JSON.stringify(body);
        for (const f of forbidden) expect({ label, leaked: text.includes(f) ? f : null }).toEqual({ label, leaked: null });
        expect({ label, ciphertext: ciphertext.test(text) }).toEqual({ label, ciphertext: false });
      };

      // Every GET route of the job, dead-letter and queue routers. If someone adds one, this
      // fails until it is covered below.
      const getPaths = (r: any) =>
        r.stack
          .filter((l: any) => l.route?.methods.get)
          .map((l: any) => l.route.path)
          .sort();
      expect(getPaths(jobRoutes)).toEqual(['/', '/:id', '/recurring']);
      expect(getPaths(deadLetterRoutes)).toEqual(['/']);
      expect(getPaths(queueRoutes)).toEqual(['/', '/:id']);

      for (const body of [single.body, batch.body, viaV1.body, v1Batch.body, recurring.body, v1Schedule.body]) scan('create', body);
      expect(single.body.payload.headers).toEqual({ Authorization: '••••', Cookie: '••••', 'X-Plain': 'visible' });

      const reads: [string, Record<string, string>][] = [
        [`/api/jobs?queue_id=${queue.id}`, dash],
        [`/api/jobs/${single.body.id}`, dash],
        [`/api/jobs/recurring?queue_id=${queue.id}`, dash],
        [`/api/dead-letter?queue_id=${queue.id}`, dash],
        [`/api/queues?project_id=${project.id}`, dash],
        [`/api/queues/${queue.id}`, dash],
        [`/v1/jobs/${single.body.id}`, v1],
        ['/v1/schedules', v1],
        ...ids.map((id): [string, Record<string, string>] => [`/api/jobs/${id}`, dash]),
        ...ids.map((id): [string, Record<string, string>] => [`/v1/jobs/${id}`, v1]),
      ];
      for (const [url, auth] of reads) {
        const res = await request(app).get(url).set(auth);
        expect({ url, status: res.status }).toEqual({ url, status: 200 });
        scan(url, res.body);
      }
      // The detail view carries the executions and logs, through their allowlists.
      const detail = (await request(app).get(`/api/jobs/${single.body.id}`).set(dash)).body;
      expect(detail.executions).toHaveLength(1);
      expect(detail.executions[0]).not.toHaveProperty('payload');
      expect(detail.logs).toHaveLength(1);
      expect(detail.payload.headers).toEqual({ Authorization: '••••', Cookie: '••••', 'X-Plain': 'visible' });
      const dead = (await request(app).get(`/api/dead-letter?queue_id=${queue.id}`).set(dash)).body.data;
      expect(dead[0].payload.headers).toEqual({ Authorization: '••••', Cookie: '••••', 'X-Plain': 'visible' });

      // Mutating routes that return a job: cancel, retry.
      const cancel = await request(app).post(`/api/jobs/${ids[1]}/cancel`).set(dash);
      expect(cancel.status).toBe(200);
      scan('cancel', cancel.body);
      const retry = await request(app).post(`/api/jobs/${ids[1]}/retry`).set(dash);
      expect(retry.status).toBe(200);
      scan('retry', retry.body);
      const v1Cancel = await request(app).post(`/v1/jobs/${ids[2]}/cancel`).set(v1);
      expect(v1Cancel.status).toBe(200);
      scan('v1 cancel', v1Cancel.body);
    });

    it('project creation returns the first signing secret once; every read afterwards omits it', async () => {
      const { org, owner } = await setup();
      const res = await request(app).post('/api/projects').set(bearer(owner.token)).send({ organization_id: org.id, name: 'P2' });
      expect(res.status).toBe(201);
      expect(Object.keys(res.body).sort()).toEqual(
        ['api_key_prefix', 'created_at', 'id', 'name', 'organization_id', 'signing_secret', 'signing_secret_set'].sort()
      );
      expect(res.body.api_key_prefix).toBeNull();
      expect(res.body.signing_secret_set).toBe(true);
      expect(res.body.signing_secret).toMatch(/^whsec_/);
      expect(res.headers['cache-control']).toBe('no-store');

      // It is the real secret (what deliveries sign with), stored encrypted.
      expect(await getSigningSecrets(db, res.body.id)).toEqual([res.body.signing_secret]);
      const doc = (await db.collection('projects').findOne({ id: res.body.id }))!;
      expect(doc.signing_secret).toMatch(/^v1:/);
      expect(JSON.stringify(doc)).not.toContain(res.body.signing_secret);

      for (const url of [`/api/projects/${res.body.id}`, `/api/projects?organization_id=${org.id}`, '/api/organizations']) {
        const got = await request(app).get(url).set(bearer(owner.token));
        expect(JSON.stringify(got.body)).not.toContain(res.body.signing_secret);
        for (const k of allKeys(got.body)) expect(FORBIDDEN_KEYS.has(k)).toBe(false);
      }
    });
  });

  describe('credential roles (S4)', () => {
    it('member cannot create, delete or rotate (403); admin and owner can', async () => {
      const { project, owner, admin, member } = await setup();
      const base = `/api/projects/${project.id}`;
      expect((await request(app).post(`${base}/api-key`).set(bearer(member.token))).status).toBe(403);
      expect((await request(app).delete(`${base}/api-key`).set(bearer(member.token))).status).toBe(403);
      expect((await request(app).post(`${base}/signing-secret/rotate`).set(bearer(member.token))).status).toBe(403);
      expect(await db.collection('projects').findOne({ id: project.id, api_key_hash: { $type: 'string' } })).toBeNull();

      expect((await request(app).post(`${base}/api-key`).set(bearer(admin.token))).status).toBe(201);
      expect((await request(app).post(`${base}/api-key`).set(bearer(owner.token))).status).toBe(201);
      expect((await request(app).post(`${base}/signing-secret/rotate`).set(bearer(admin.token))).status).toBe(200);
      expect((await request(app).delete(`${base}/api-key`).set(bearer(admin.token))).status).toBe(204);
    });

    it('a user from another organization gets 403 and an unknown project is 403', async () => {
      const { project } = await setup();
      const other = await setup();
      const res = await request(app).post(`/api/projects/${project.id}/api-key`).set(bearer(other.owner.token));
      expect(res.status).toBe(403);
      const missing = await request(app).post('/api/projects/does-not-exist/api-key').set(bearer(other.owner.token));
      expect(missing.status).toBe(403);
    });

    it('api key is shown once: only the prefix is readable afterwards, and a new key replaces the old', async () => {
      const { project, owner } = await setup();
      const first = await request(app).post(`/api/projects/${project.id}/api-key`).set(bearer(owner.token));
      expect(first.body.key).toMatch(/^rk_live_[0-9A-Za-z]{43}$/);
      expect(first.body.prefix).toBe(first.body.key.slice(0, 12));
      expect(first.headers['cache-control']).toBe('no-store');

      const got = await request(app).get(`/api/projects/${project.id}`).set(bearer(owner.token));
      expect(got.body.api_key_prefix).toBe(first.body.prefix);
      expect(JSON.stringify(got.body)).not.toContain(first.body.key);

      const stored = (await db.collection('projects').findOne({ id: project.id }))!;
      expect(stored.api_key_hash).toBe(hashApiKey(first.body.key));
      expect(JSON.stringify(stored)).not.toContain(first.body.key);

      const second = await request(app).post(`/api/projects/${project.id}/api-key`).set(bearer(owner.token));
      expect(second.body.key).not.toBe(first.body.key);
      expect((await db.collection('projects').findOne({ id: project.id }))!.api_key_hash).toBe(hashApiKey(second.body.key));

      await request(app).delete(`/api/projects/${project.id}/api-key`).set(bearer(owner.token));
      const after = await request(app).get(`/api/projects/${project.id}`).set(bearer(owner.token));
      expect(after.body.api_key_prefix).toBeNull();
    });

    it('rotation returns the new secret once and keeps the old one for 24 h', async () => {
      const { project, owner } = await setup();
      const [original] = await getSigningSecrets(db, project.id);
      const res = await request(app).post(`/api/projects/${project.id}/signing-secret/rotate`).set(bearer(owner.token));
      expect(res.status).toBe(200);
      expect(res.body.secret).toMatch(/^whsec_/);
      expect(res.body.secret).not.toBe(original);
      expect(await getSigningSecrets(db, project.id)).toEqual([res.body.secret, original]);

      const stored = (await db.collection('projects').findOne({ id: project.id }))!;
      const ms = stored.signing_secret_prev_expires_at.getTime() - Date.now();
      expect(ms).toBeGreaterThan(23.9 * 3600_000);
      expect(ms).toBeLessThan(24.1 * 3600_000);

      // After the overlap only the new secret remains.
      expect(await getSigningSecrets(db, project.id, new Date(Date.now() + 25 * 3600_000))).toEqual([res.body.secret]);
    });

    it('rotation gives a v1 project without a secret its first one, with no previous', async () => {
      const { project, owner } = await setup();
      await db.collection('projects').updateOne({ id: project.id }, { $unset: { signing_secret: '' } });
      expect(await getSigningSecrets(db, project.id)).toEqual([]);
      const res = await request(app).post(`/api/projects/${project.id}/signing-secret/rotate`).set(bearer(owner.token));
      expect(await getSigningSecrets(db, project.id)).toEqual([res.body.secret]);
      expect(await db.collection('projects').findOne({ id: project.id })).not.toHaveProperty('signing_secret_prev');
    });
  });

  describe('JWT (S9)', () => {
    it('HS256 token is accepted; HS512, alg none and a token without exp are rejected', async () => {
      const { owner } = await setup();
      const { sid } = jwt.decode(owner.token) as { sid: string };
      const payload = { id: owner.user.id, email: owner.user.email, sid };
      const status = async (t: string) => (await request(app).get('/api/organizations').set(bearer(t))).status;
      expect(await status(forgeToken({ payload, algorithm: 'HS256', expiresIn: '1h' }))).toBe(200);
      expect(await status(forgeToken({ payload, algorithm: 'HS512', expiresIn: '1h' }))).toBe(401);
      expect(await status(forgeToken({ payload, algorithm: 'HS256' }))).toBe(401);
      const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(
        JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + 3600 })
      ).toString('base64url')}.`;
      expect(await status(none)).toBe(401);
    });
  });

  describe('workers (S8)', () => {
    it('plain member gets 403; owner and admin get an allowlisted list', async () => {
      const { owner, admin, member } = await setup();
      const w = { id: 'w1', name: 'n', hostname: 'h', status: 'online', concurrency: 1, active_job_count: 0, started_at: new Date(), last_heartbeat_at: new Date(), secret_token: 'LEAK-WORKER' };
      await db.collection('workers').insertOne(w);
      await db.collection('worker_heartbeats').insertOne({ id: 'h1', worker_id: 'w1', active_jobs: 0, created_at: new Date(), secret_token: 'LEAK-WORKER' });
      for (const url of ['/api/workers', '/api/workers/w1/heartbeats']) {
        expect((await request(app).get(url).set(bearer(member.token))).status).toBe(403);
        for (const t of [owner.token, admin.token]) {
          const res = await request(app).get(url).set(bearer(t));
          expect(res.status).toBe(200);
          expect(res.body.data).toHaveLength(1);
          expect(JSON.stringify(res.body)).not.toContain('LEAK-WORKER');
        }
      }
    });
  });

  describe('registration (S8)', () => {
    const reg = (a: any, email: string) =>
      request(a).post('/api/auth/register').send({ name: 'N', email, password: 'password123', organization_name: 'O' });

    it('is closed after the first user unless ALLOW_REGISTRATION=always', async () => {
      const closed = createApp(cfg({ allowRegistration: 'true' }));
      expect((await reg(closed, 'a@example.com')).status).toBe(201);
      const second = await reg(closed, 'b@example.com');
      expect(second.status).toBe(403);
      expect(await db.collection('users').countDocuments()).toBe(1);

      const always = createApp(cfg({ allowRegistration: 'always' }));
      expect((await reg(always, 'c@example.com')).status).toBe(201);
    });

    it('false is closed even for the first user', async () => {
      const app2 = createApp(cfg({ allowRegistration: 'false' }));
      expect((await reg(app2, 'a@example.com')).status).toBe(403);
      expect(await db.collection('users').countDocuments()).toBe(0);
    });

    it('never returns the password hash', async () => {
      const a = createApp(cfg());
      const r = await reg(a, 'a@example.com');
      const l = await request(a).post('/api/auth/login').send({ email: 'a@example.com', password: 'password123' });
      expect(l.status).toBe(200);
      for (const body of [r.body, l.body]) {
        expect(JSON.stringify(body)).not.toContain('password');
        expect(JSON.stringify(body)).not.toContain('$2');
      }
    });
  });

  describe('rate limits (S10)', () => {
    it('11th login attempt within a minute from one IP gets 429', async () => {
      const a = createApp(cfg());
      const login = () => request(a).post('/api/auth/login').send({ email: 'nobody@example.com', password: 'wrong-password' });
      for (let i = 0; i < 10; i++) expect((await login()).status).toBe(401);
      expect((await login()).status).toBe(429);
    });

    it('a forged X-Forwarded-For does not reset the limit by default', async () => {
      const a = createApp(cfg());
      for (let i = 0; i < 10; i++) {
        await request(a).post('/api/auth/login').set('X-Forwarded-For', `1.2.3.${i}`).send({ email: 'x@example.com', password: 'p' });
      }
      const res = await request(a).post('/api/auth/login').set('X-Forwarded-For', '9.9.9.9').send({ email: 'x@example.com', password: 'p' });
      expect(res.status).toBe(429);
    });
  });

  describe('HTTP hardening (S10)', () => {
    it('CORS: a disallowed origin gets no Access-Control-Allow-Origin', async () => {
      const { owner } = await setup();
      const bad = await request(app).get('/api/organizations').set(bearer(owner.token)).set('Origin', 'https://evil.example');
      expect(bad.status).toBe(200);
      expect(bad.headers['access-control-allow-origin']).toBeUndefined();
      const good = await request(app).get('/api/organizations').set(bearer(owner.token)).set('Origin', 'http://localhost:5173');
      expect(good.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    });

    it('sends helmet headers', async () => {
      const res = await request(app).get('/health');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
    });
  });

  describe('health probes', () => {
    it('/health is 200 with Mongo up and 503 once the db is closed', async () => {
      expect((await request(app).get('/health')).status).toBe(200);
      await closeDb();
      try {
        const res = await request(app).get('/health');
        expect(res.status).toBe(503);
        expect(JSON.stringify(res.body)).not.toMatch(/mongo|connect/i);
      } finally {
        const { uri, name } = testDbConnection();
        await connectDb(uri, name);
      }
    });

    it('/ready is 200 on the current schema and 503 when it is not migrated', async () => {
      const ok = await request(app).get('/ready');
      expect(ok.status).toBe(200);
      expect(ok.body.schema_version).toBe(SCHEMA_VERSION);
      await db.collection('meta').deleteMany({});
      expect((await request(app).get('/ready')).status).toBe(503);
    });
  });
});
