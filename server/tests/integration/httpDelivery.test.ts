import { Db } from 'mongodb';
import { startTestDb, resetDb, stopTestDb } from '../helpers/db';
import { makeOrgProjectQueue, makeJob, TEST_SIGNING_SECRET } from '../helpers/factories';
import { startReceiver, Receiver } from '../helpers/receiver';
import { RelayWorker } from '../../src/core/runner';
import { reserveSlot } from '../../src/core/slots';
import { claimJob } from '../../src/core/claim';
import { registerHandler, getHandler, sleep } from '../../src/jobs/handlers';
import { leakedTimers } from '../helpers/timers';
import { deliverHttp, httpPayloadSchema, createLegacyHttpRequestHandler } from '../../src/delivery/http';
import { verifySignature } from '../../src/delivery/signing';
import { encryptString } from '../../src/security/crypto';
import { getSigningSecrets } from '../../src/security/apiKeys';
import { SCHEMA_VERSION } from '../../src/db/migrations';
import type { GuardOptions } from '../../src/delivery/ssrf';

const SECRET = TEST_SIGNING_SECRET;
const RETRY = { strategy: 'fixed', base_delay_seconds: 10, max_delay_seconds: 100, max_attempts: 3 };

describe('http job type through the runner', () => {
  let db: Db;
  let rx: Receiver | undefined;
  let guard: GuardOptions = { allowedHosts: [], allowPrivate: true };
  // Overrides for the project the next run() creates (the factory default has SECRET).
  let projectOver: Record<string, unknown> = {};
  const workers: RelayWorker[] = [];

  const originalLegacy = getHandler('http_request')!; // the real registered default (config guard)
  beforeAll(async () => {
    db = await startTestDb();
    registerHandler('http_request', createLegacyHttpRequestHandler({ allowedHosts: [], allowPrivate: true }));
    // Same wiring as production: secrets come from the project document, the guard is injected.
    registerHandler('http', (ctx) =>
      deliverHttp(ctx, { getSigningSecrets: (projectId) => getSigningSecrets(db, projectId), guard })
    );
  }, 120000);
  afterAll(async () => {
    registerHandler('http_request', originalLegacy);
    await stopTestDb();
  });
  beforeEach(async () => {
    await resetDb(db);
    await db.collection('meta').insertOne({ key: 'schema_version', value: SCHEMA_VERSION });
    guard = { allowedHosts: [], allowPrivate: true };
    projectOver = {};
  });
  afterEach(async () => {
    await rx?.close();
    rx = undefined;
    for (const w of workers.splice(0)) await w.stop();
  });

  async function run(type: string, payload: Record<string, any>, over: Record<string, unknown> = {}) {
    const { queue, project } = await makeOrgProjectQueue(db, { project: projectOver });
    const w = new RelayWorker(db, {
      name: 't',
      concurrency: 5,
      pollIntervalMs: 50,
      heartbeatIntervalMs: 50,
      reaperIntervalMs: 50,
      renewIntervalMs: 30,
      shutdownDeadlineMs: 100,
    });
    workers.push(w);
    await makeJob(db, queue.id, { type, payload, retry: RETRY, run_at: new Date(Date.now() - 1000), ...over });
    const reservation = (await reserveSlot(db, queue.id, w.id))!;
    const claimed = (await claimJob(db, queue.id, w.id, reservation))!;
    const start = Date.now();
    await w.execute({ ...claimed, queue_name: queue.name, project_id: project.id } as any);
    const job = (await db.collection('jobs').findOne({ id: claimed.id })) as any;
    const dlq = await db.collection('dead_letter_entries').findOne({ original_job_id: claimed.id });
    return { job, dlq, elapsed: Date.now() - start, queue };
  }

  it('signs exact bytes', async () => {
    rx = await startReceiver({ '/h': (_q, res) => res.end('ok') });
    const { job } = await run('http', { url: `${rx.url}/h`, body: { msg: 'héllo ✓' } });
    expect(job.status).toBe('completed');
    const r = rx.requests[0];
    const ts = Number(r.headers['relay-timestamp']);
    expect(verifySignature(String(r.headers['relay-signature']), SECRET, ts, r.body)).toBe(true);
    expect(r.body.toString()).toBe(JSON.stringify({ msg: 'héllo ✓' }));
  });

  it('2xx completes with truncated 4KB result', async () => {
    rx = await startReceiver({ '/big': (_q, res) => res.end('y'.repeat(9000)) });
    const { job } = await run('http', { url: `${rx.url}/big` });
    expect(job.status).toBe('completed');
    expect(job.result.status).toBe(200);
    expect(job.result.body.length).toBe(4096);
    expect(job.result.truncated).toBe(true);
  });

  it('404 -> dead_letter first attempt, reason non_retryable_status', async () => {
    rx = await startReceiver();
    const { job, dlq } = await run('http', { url: `${rx.url}/missing` });
    expect(job.status).toBe('dead_letter');
    expect(job.attempt_count).toBe(1);
    expect(dlq?.reason).toBe('non_retryable_status');
  });

  it('500 -> retrying', async () => {
    rx = await startReceiver({ '/s': (_q, res) => { res.statusCode = 500; res.end(); } });
    const { job } = await run('http', { url: `${rx.url}/s` });
    expect(job.status).toBe('retrying');
  });

  it('429 Retry-After: 7 -> run_at ~ now+7s', async () => {
    rx = await startReceiver({
      '/s': (_q, res) => {
        res.statusCode = 429;
        res.setHeader('Retry-After', '7');
        res.end();
      },
    });
    const { job } = await run('http', { url: `${rx.url}/s` });
    expect(job.status).toBe('retrying');
    const delta = job.run_at.getTime() - Date.now();
    expect(delta).toBeGreaterThan(4000);
    expect(delta).toBeLessThan(9000);
  });

  it('Relay-No-Retry: true on 500 -> dead_letter', async () => {
    rx = await startReceiver({
      '/s': (_q, res) => {
        res.statusCode = 500;
        res.setHeader('Relay-No-Retry', 'true');
        res.end();
      },
    });
    const { job } = await run('http', { url: `${rx.url}/s` });
    expect(job.status).toBe('dead_letter');
  });

  it('user cannot override Relay-Signature (rejected at creation by the schema)', () => {
    const r = httpPayloadSchema.safeParse({ url: 'https://a.example', headers: { 'relay-signature': 'forged' } });
    expect(r.success).toBe(false);
  });

  it('forged stored headers fail at delivery with invalid_headers', async () => {
    rx = await startReceiver({ '/h': (_q, res) => res.end('ok') });
    const headers_enc = encryptString(JSON.stringify({ 'Relay-Signature': 'forged' }));
    const { job, dlq } = await run('http', { url: `${rx.url}/h`, headers_enc });
    expect(job.status).toBe('dead_letter');
    expect(dlq?.reason).toBe('invalid_headers');
    expect(rx.requests).toHaveLength(0);
  });

  it('redirect to 169.254.169.254 blocked (Review Focus 1)', async () => {
    rx = await startReceiver({
      '/r': (_q, res) => {
        res.statusCode = 302;
        res.setHeader('Location', 'http://169.254.169.254/');
        res.end();
      },
    });
    guard = { allowedHosts: ['127.0.0.1'], allowPrivate: false };
    const { job, dlq } = await run('http', { url: `${rx.url}/r` });
    expect(job.status).toBe('dead_letter');
    expect(dlq?.reason).toBe('ssrf_blocked');
  });

  it('no signing secret -> dead_letter no_signing_secret', async () => {
    rx = await startReceiver();
    projectOver = { signing_secret: null };
    const { dlq } = await run('http', { url: `${rx.url}/h` });
    expect(dlq?.reason).toBe('no_signing_secret');
  });

  it('slow receiver that never sends headers aborts at timeout (Review Focus 2)', async () => {
    rx = await startReceiver({ '/hang': () => undefined });
    const { value, leaked } = await leakedTimers(() => run('http', { url: `${rx!.url}/hang` }, { timeout_ms: 500 }));
    const { job, elapsed } = value;
    expect(job.status).toBe('retrying');
    expect(elapsed).toBeLessThan(3000); // brief: 1.5 s; slack for CI
    const end = Date.now() + 2000;
    while (rx.openSockets() > 0 && Date.now() < end) await sleep(20);
    expect(rx.openSockets()).toBe(0);
    expect(leaked).toBe(0);
  });

  it('endless response body does not OOM (R4)', async () => {
    rx = await startReceiver({
      '/endless': (_q, res) => {
        res.writeHead(200);
        const chunk = Buffer.alloc(64 * 1024, 97);
        const pump = () => {
          while (!res.destroyed && res.write(chunk)) continue;
          if (!res.destroyed) res.once('drain', pump);
        };
        pump();
      },
    });
    const heap0 = process.memoryUsage().heapUsed;
    const { job } = await run('http', { url: `${rx.url}/endless` });
    expect(job.status).toBe('completed');
    expect(job.result.body.length).toBe(4096);
    expect(process.memoryUsage().heapUsed - heap0).toBeLessThan(20 * 1024 * 1024);
  });

  it('rotation sends two signatures', async () => {
    rx = await startReceiver({ '/h': (_q, res) => res.end('ok') });
    projectOver = {
      signing_secret: encryptString('new_secret'),
      signing_secret_prev: encryptString('old_secret'),
      signing_secret_prev_expires_at: new Date(Date.now() + 3_600_000),
    };
    await run('http', { url: `${rx.url}/h`, body: { a: 1 } });
    const r = rx.requests[0];
    const header = String(r.headers['relay-signature']);
    const ts = Number(r.headers['relay-timestamp']);
    expect(header.split(',')).toHaveLength(2);
    expect(verifySignature(header, 'new_secret', ts, r.body)).toBe(true);
    expect(verifySignature(header, 'old_secret', ts, r.body)).toBe(true);
  });

  it('an expired previous secret is not sent', async () => {
    rx = await startReceiver({ '/h': (_q, res) => res.end('ok') });
    projectOver = {
      signing_secret: encryptString('new_secret'),
      signing_secret_prev: encryptString('old_secret'),
      signing_secret_prev_expires_at: new Date(Date.now() - 1000),
    };
    await run('http', { url: `${rx.url}/h`, body: { a: 1 } });
    expect(String(rx.requests[0].headers['relay-signature']).split(',')).toHaveLength(1);
  });

  it('a project created through the factory delivers without extra seeding', async () => {
    rx = await startReceiver({ '/h': (_q, res) => res.end('ok') });
    const { job } = await run('http', { url: `${rx.url}/h` });
    expect(job.status).toBe('completed');
  });

  it('an undecryptable stored secret dead-letters as invalid_signing_secret', async () => {
    rx = await startReceiver();
    projectOver = { signing_secret: 'v1:AAAA:AAAA:AAAA' };
    const { dlq } = await run('http', { url: `${rx.url}/h` });
    expect(dlq?.reason).toBe('invalid_signing_secret');
    expect(rx.requests).toHaveLength(0);
  });

  it('legacy http_request keeps GET + retries 4xx', async () => {
    rx = await startReceiver({ '/nf': (_q, res) => { res.statusCode = 404; res.end(); } });
    const { job } = await run('http_request', { url: `${rx.url}/nf` });
    expect(rx.requests).toHaveLength(1);
    expect(rx.requests[0].method).toBe('GET');
    expect(job.status).toBe('retrying');
  });

  it('legacy http_request to a private address with the default guard is dead-lettered as ssrf_blocked', async () => {
    registerHandler('http_request', originalLegacy); // config-derived guard: private targets off under test
    const { job, dlq } = await run('http_request', { url: 'http://10.0.0.5/' });
    expect(job.status).toBe('dead_letter');
    expect(dlq?.reason).toBe('ssrf_blocked');
  });
});
