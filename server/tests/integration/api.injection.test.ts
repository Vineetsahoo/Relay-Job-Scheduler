import request from 'supertest';
import { Db } from 'mongodb';
import { startTestDb, resetDb, stopTestDb, testDbConnection } from '../helpers/db';
import { makeOrgProjectQueue, makeJob } from '../helpers/factories';
import { addMember, bearer } from '../helpers/api';
import { createApp } from '../../src/app';
import { connectDb, closeDb } from '../../src/db/client';
import { SCHEMA_VERSION } from '../../src/db/migrations';
import { ensureIndexes } from '../../src/db/indexes';

/**
 * Query-string operator injection (C1): `?queue_id[$ne]=x` must never become a Mongo operator.
 * Two tenants; the attacker holds a valid token for tenant A and names tenant B's data.
 */
describe('query-string operator injection', () => {
  let db: Db;
  const app = createApp({ dashboardOrigin: 'http://localhost:5173', trustProxy: false, allowRegistration: 'true' });

  beforeAll(async () => {
    db = await startTestDb();
    await ensureIndexes(db);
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

  async function twoTenants() {
    const a = await makeOrgProjectQueue(db);
    const aAuth = bearer((await addMember(db, a.org.id, 'owner')).token);
    // Created after A, so natural order cannot hide the bug.
    const b = await makeOrgProjectQueue(db, { project: { name: 'VICTIM-PROJECT' } });
    const job = await makeJob(db, b.queue.id, { type: 'victim_job' });
    await db.collection('dead_letter_entries').insertMany(
      ['d1', 'd2'].map((id) => ({
        id, original_job_id: job.id, queue_id: b.queue.id, type: 'victim_job', payload: {}, attempt_count: 1,
        last_error: 'x', moved_at: new Date(),
      }))
    );
    await db.collection('scheduled_jobs').insertOne({
      id: 'victim-sched', queue_id: b.queue.id, name: 'victim', cron_expression: '* * * * *', timezone: 'UTC',
      job_type: 'noop', payload: {}, is_active: true, last_run_at: null, next_run_at: new Date(), created_at: new Date(),
    });
    return { a, b, aAuth, job };
  }

  const LEAKS = ['VICTIM-PROJECT', 'victim_job', 'victim-sched'];
  const expectNoLeak = (body: unknown, ids: string[]) => {
    const text = JSON.stringify(body);
    for (const l of [...LEAKS, ...ids]) expect(text).not.toContain(l);
  };

  it('every id-style query param refuses operator objects, arrays and repeated keys', async () => {
    const { a, b, aAuth } = await twoTenants();
    const victimIds = [b.org.id, b.project.id, b.queue.id];
    const cases: string[] = [];
    const ops = (name: string, own: string, other: string) => [
      `${name}[$ne]=zzz`,
      `${name}[$gte]=`,
      `${name}[$regex]=.*`,
      `${name}[$in][]=${own}&${name}[$in][]=${other}`,
      `${name}=${own}&${name}=${other}`,
      `${name}[]=${own}`,
    ];
    for (const q of ops('organization_id', a.org.id, b.org.id)) cases.push(`/api/projects?${q}`);
    for (const q of ops('project_id', a.project.id, b.project.id)) {
      cases.push(`/api/queues?${q}`, `/api/dashboard/summary?${q}`, `/api/dashboard/throughput?${q}`);
    }
    for (const q of ops('queue_id', a.queue.id, b.queue.id)) {
      cases.push(`/api/jobs?${q}`, `/api/jobs/recurring?${q}`, `/api/dead-letter?${q}`);
    }
    for (const url of cases) {
      const res = await request(app).get(url).set(aAuth);
      expect({ url, status: res.status }).toEqual({ url, status: 400 });
      expectNoLeak(res.body, victimIds);
    }
  });

  it('dead-letter purge with an operator filter is 400 and deletes nothing', async () => {
    const { a, b, aAuth } = await twoTenants();
    for (const q of [
      'queue_id[$ne]=zzz',
      `queue_id[$in][]=${a.queue.id}&queue_id[$in][]=${b.queue.id}`,
      `queue_id=${a.queue.id}&queue_id=${b.queue.id}`,
      'queue_id[$gte]=',
    ]) {
      const res = await request(app).delete(`/api/dead-letter?${q}`).set(aAuth);
      expect({ q, status: res.status }).toEqual({ q, status: 400 });
    }
    expect(await db.collection('dead_letter_entries').countDocuments({ queue_id: b.queue.id })).toBe(2);
    // The plain form works on one's own queue only, and is refused for another tenant's.
    expect((await request(app).delete(`/api/dead-letter?queue_id=${b.queue.id}`).set(aAuth)).status).toBe(403);
    expect(await db.collection('dead_letter_entries').countDocuments({ queue_id: b.queue.id })).toBe(2);
  });

  it('a repeated status filter is 400; an operator-style status key is ignored, never applied', async () => {
    const { a, aAuth } = await twoTenants();
    await makeJob(db, a.queue.id, { status: 'queued' });
    const repeated = await request(app).get(`/api/jobs?queue_id=${a.queue.id}&status=queued&status=failed`).set(aAuth);
    expect(repeated.status).toBe(400);
    const op = await request(app).get(`/api/jobs?queue_id=${a.queue.id}&status[$ne]=queued`).set(aAuth);
    expect(op.status).toBe(200);
    expect(op.body.data).toHaveLength(1); // the filter did not apply as an operator
  });

  it('ids in request bodies must be strings: an operator object is 400', async () => {
    const { a, b, aAuth } = await twoTenants();
    const bad = [
      request(app).post('/api/jobs').set(aAuth).send({ queue_id: { $ne: 'x' }, type: 'noop' }),
      request(app).post('/api/jobs/batch').set(aAuth).send({ queue_id: { $in: [a.queue.id, b.queue.id] }, jobs: [{ type: 'noop' }] }),
      request(app).post('/api/jobs/recurring').set(aAuth).send({ queue_id: { $ne: 'x' }, name: 'n', cron_expression: '* * * * *', job_type: 'noop' }),
      request(app).post('/api/queues').set(aAuth).send({ project_id: { $ne: 'x' }, name: 'q' }),
      request(app).post('/api/projects').set(aAuth).send({ organization_id: { $ne: 'x' }, name: 'p' }),
    ];
    for (const r of await Promise.all(bad)) expect(r.status).toBe(400);
    expect(await db.collection('jobs').countDocuments({ type: 'noop' })).toBe(0);
  });

  it('path ids are strings and another tenant is refused (403) on every id route', async () => {
    const { b, aAuth, job } = await twoTenants();
    for (const [method, url] of [
      ['get', `/api/jobs/${job.id}`],
      ['post', `/api/jobs/${job.id}/cancel`],
      ['get', `/api/queues/${b.queue.id}`],
      ['patch', `/api/queues/${b.queue.id}`],
      ['delete', `/api/queues/${b.queue.id}`],
      ['delete', '/api/dead-letter/d1'],
      ['get', `/api/projects/${b.project.id}`],
    ] as const) {
      const res = await (request(app) as any)[method](url).set(aAuth).send({ is_paused: true });
      expect({ url, status: res.status }).toEqual({ url, status: 403 });
    }
    expect(await db.collection('dead_letter_entries').countDocuments({ queue_id: b.queue.id })).toBe(2);
    expect(await db.collection('queues').countDocuments({ id: b.queue.id })).toBe(1);
  });
});
