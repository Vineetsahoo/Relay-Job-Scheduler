import express from 'express';
import request from 'supertest';
import { Db } from 'mongodb';
import { startTestDb, resetDb, stopTestDb, testDbConnection } from '../helpers/db';
import { makeOrgProjectQueue, makeJob } from '../helpers/factories';
import { createApp } from '../../src/app';
import { connectDb, closeDb } from '../../src/db/client';
import { metricsHandler, registry } from '../../src/core/metrics';
import { startWorkerMetricsServer } from '../../src/core/metricsServer';
import { reserveSlot } from '../../src/core/slots';
import { claimJob } from '../../src/core/claim';
import { finishAttempt } from '../../src/core/attempt';
import { reapExpiredLeases } from '../../src/core/reaper';
import { RelayWorker } from '../../src/core/runner';
import { registerHandler, sleep } from '../../src/jobs/handlers';
import { ensureIndexes } from '../../src/db/indexes';
import { SCHEMA_VERSION } from '../../src/db/migrations';

const RETRY = { strategy: 'fixed', base_delay_seconds: 10, max_delay_seconds: 100, max_attempts: 1 };
const appCfg = { dashboardOrigin: 'http://localhost:5173', trustProxy: false as const, allowRegistration: 'true' as const };

/** Current value of one sample (full sample name), 0 when the series does not exist yet. */
async function val(sample: string, labels: Record<string, string> = {}): Promise<number> {
  for (const m of await registry.getMetricsAsJSON()) {
    for (const v of m.values as any[]) {
      if ((v.metricName ?? m.name) === sample && Object.entries(labels).every(([k, w]) => v.labels[k] === w)) return v.value;
    }
  }
  return 0;
}

describe('metrics', () => {
  let db: Db;
  beforeAll(async () => {
    db = await startTestDb();
    await ensureIndexes(db);
  }, 120000);
  afterAll(async () => {
    await closeDb();
    await stopTestDb();
  });
  beforeEach(async () => {
    await resetDb(db);
    await db.collection('meta').insertOne({ key: 'schema_version', value: SCHEMA_VERSION });
  });

  const apiApp = (token = 'tok') => express().get('/metrics', metricsHandler('api', { token, getDb: () => db }));
  const scrape = (token = 'tok') => request(apiApp(token)).get('/metrics').set('Authorization', `Bearer ${token}`);

  async function claimOne(queueId: string, over: Record<string, unknown> = {}) {
    await makeJob(db, queueId, { run_at: new Date(Date.now() - 1000), retry: RETRY, type: 'http', ...over });
    const reservation = (await reserveSlot(db, queueId, 'w1'))!;
    return (await claimJob(db, queueId, 'w1', reservation))!;
  }

  it('/metrics 401 without token when METRICS_TOKEN set', async () => {
    const app = createApp({ ...appCfg, metricsToken: 'sekrit' });
    expect((await request(app).get('/metrics')).status).toBe(401);
    expect((await request(app).get('/metrics').set('Authorization', 'Bearer nope')).status).toBe(401);
    const ok = await request(app).get('/metrics').set('Authorization', 'Bearer sekrit');
    expect(ok.status).toBe(200);
    expect(ok.text).toContain('relay_claims_total');
  });

  it('without a token the API serves loopback only (X-Forwarded-For is not believed)', async () => {
    const app = createApp({ ...appCfg, metricsToken: '', trustProxy: true });
    expect((await request(app).get('/metrics')).status).toBe(200); // supertest connects from loopback
    expect((await request(app).get('/metrics').set('X-Forwarded-For', '8.8.8.8')).status).toBe(200);
  });

  it('after one completed and one dead-lettered job, counters reflect both', async () => {
    const { queue } = await makeOrgProjectQueue(db, { queue: { running_count: 0, concurrency_limit: 5 } });
    const q = { queue: queue.id };
    const before = {
      done: await val('relay_job_duration_seconds_count', { ...q, type: 'http', outcome: 'completed' }),
      failed: await val('relay_job_duration_seconds_count', { ...q, type: 'http', outcome: 'failed' }),
      dlq: await val('relay_dead_letter_total', { ...q, reason: 'ssrf_blocked' }),
    };
    const a = await claimOne(queue.id);
    expect(await finishAttempt(db, a, { kind: 'completed', result: { ok: 1 } })).toBe('applied');
    const b = await claimOne(queue.id);
    expect(await finishAttempt(db, b, { kind: 'failed', error: 'blocked', retryable: false, reason: 'ssrf_blocked' })).toBe('applied');
    // a stale second finish of the same attempt is fenced out and must not count again
    expect(await finishAttempt(db, b, { kind: 'failed', error: 'blocked', retryable: false, reason: 'ssrf_blocked' })).toBe('fenced_out');

    expect(await val('relay_job_duration_seconds_count', { ...q, type: 'http', outcome: 'completed' })).toBe(before.done + 1);
    expect(await val('relay_job_duration_seconds_count', { ...q, type: 'http', outcome: 'failed' })).toBe(before.failed + 1);
    expect(await val('relay_dead_letter_total', { ...q, reason: 'ssrf_blocked' })).toBe(before.dlq + 1);

    // two scrapes do not change counters
    const s1 = (await scrape()).text.split('\n').filter((l) => l.startsWith('relay_dead_letter_total'));
    const s2 = (await scrape()).text.split('\n').filter((l) => l.startsWith('relay_dead_letter_total'));
    expect(s2).toEqual(s1);
    expect(s1.join('\n')).toContain(`queue="${queue.id}"`);
  });

  it('retries, releases and reaped leases are counted once, by the matched writer', async () => {
    const { queue } = await makeOrgProjectQueue(db, { queue: { running_count: 0, concurrency_limit: 5 } });
    const retries = await val('relay_retries_total', { queue: queue.id });
    const releases = await val('relay_release_total');
    const reaped = await val('relay_leases_reaped_total');
    const a = await claimOne(queue.id, { retry: { ...RETRY, max_attempts: 3 } });
    await finishAttempt(db, a, { kind: 'failed', error: 'x', retryable: true });
    const b = await claimOne(queue.id);
    await finishAttempt(db, b, { kind: 'released' });
    const c = await claimOne(queue.id);
    await db.collection('jobs').updateOne({ id: c.id }, { $set: { lease_expires_at: new Date(Date.now() - 60_000) } });
    expect(await reapExpiredLeases(db)).toBe(1);
    expect(await reapExpiredLeases(db)).toBe(0);
    expect(await val('relay_retries_total', { queue: queue.id })).toBe(retries + 1);
    expect(await val('relay_release_total')).toBe(releases + 1);
    expect(await val('relay_leases_reaped_total')).toBe(reaped + 1);
  });

  it('relay_slot_drift is 0 after a contention scenario, and nonzero when a slot leaks', async () => {
    registerHandler('m_sleep', async (ctx) => {
      await sleep(10, ctx.signal);
      return { result: { ok: true } };
    });
    const queues = [];
    for (const limit of [1, 3]) queues.push((await makeOrgProjectQueue(db, { queue: { concurrency_limit: limit, running_count: 0 } })).queue);
    for (let i = 0; i < 30; i++) {
      await makeJob(db, queues[i % 2].id, { type: 'm_sleep', retry: RETRY, run_at: new Date(Date.now() - 1000) });
    }
    const workers = [0, 1].map(
      (i) => new RelayWorker(db, { name: `m${i}`, concurrency: 4, pollIntervalMs: 20, heartbeatIntervalMs: 100, reaperIntervalMs: 100, renewIntervalMs: 100, shutdownDeadlineMs: 500 })
    );
    try {
      for (const w of workers) await w.start();
      const end = Date.now() + 15000;
      while (Date.now() < end && (await db.collection('jobs').countDocuments({ status: { $ne: 'completed' } })) > 0) {
        await new Promise((r) => setTimeout(r, 25));
      }
    } finally {
      for (const w of workers) await w.stop();
    }
    expect(await db.collection('jobs').countDocuments({ status: 'completed' })).toBe(30);
    const text = (await scrape()).text;
    for (const q of queues) expect(text).toContain(`relay_slot_drift{queue="${q.id}"} 0`);

    await db.collection('queues').updateOne({ id: queues[0].id }, { $inc: { running_count: 1 } });
    expect((await scrape()).text).toContain(`relay_slot_drift{queue="${queues[0].id}"} 1`);
  });

  it('relay_jobs, relay_workers and relay_template_stuck are computed on scrape', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    await makeJob(db, queue.id, { status: 'queued' });
    await makeJob(db, queue.id, { status: 'queued' });
    await makeJob(db, queue.id, { status: 'completed' });
    await db.collection('workers').insertMany([{ id: 'a', status: 'online' }, { id: 'b', status: 'offline' }]);
    const tpl = (id: string, next: Date) => ({ id, queue_id: queue.id, cron_expression: '* * * * *', timezone: 'UTC', is_active: true, next_run_at: next });
    await db.collection('scheduled_jobs').insertMany([tpl('t-old', new Date(Date.now() - 3_600_000)), tpl('t-ok', new Date(Date.now() - 30_000))]);
    const text = (await scrape()).text;
    expect(text).toContain(`relay_jobs{queue="${queue.id}",status="queued"} 2`);
    expect(text).not.toContain('status="completed"');
    expect(text).toContain('relay_workers{status="online"} 1');
    expect(text).toContain('relay_workers{status="offline"} 1');
    expect(text).toMatch(/^relay_template_stuck 1$/m);
  });

  it('/health 200 with db, 503 after closeDb', async () => {
    const { uri, name } = testDbConnection();
    await connectDb(uri, name);
    const app = createApp(appCfg);
    expect((await request(app).get('/health')).status).toBe(200);
    await closeDb();
    expect((await request(app).get('/health')).status).toBe(503);
  });

  it('the worker serves /metrics and /health on its own port and shuts down cleanly', async () => {
    const worker = new RelayWorker(db, { name: 'mw', concurrency: 1, pollIntervalMs: 1000, heartbeatIntervalMs: 1000 });
    const srv = await startWorkerMetricsServer(db, { port: 0, host: '127.0.0.1', token: 'wt', isRunning: () => worker.isRunning });
    const base = `http://127.0.0.1:${srv.port}`;
    try {
      expect((await request(base).get('/health')).status).toBe(503); // not started yet
      await worker.start();
      expect((await request(base).get('/health')).status).toBe(200);
      expect((await request(base).get('/metrics')).status).toBe(401);
      const m = await request(base).get('/metrics').set('Authorization', 'Bearer wt');
      expect(m.status).toBe(200);
      expect(m.text).toContain('relay_claim_attempts_total');
      expect(m.text).not.toMatch(/^relay_jobs\{/m); // no Mongo gauges in worker scope
      expect((await request(base).get('/nope')).status).toBe(404);
      const stopping = worker.stop();
      expect((await request(base).get('/health')).status).toBe(503);
      await stopping;
    } finally {
      await worker.stop();
      await srv.close();
    }
    await expect(request(base).get('/health')).rejects.toThrow();
  });
});
