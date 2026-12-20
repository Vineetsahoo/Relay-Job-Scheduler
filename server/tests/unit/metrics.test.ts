import { authorizeMetrics, deadLetterReason, isLoopback, metricsHandler, refreshScrapeGauges, safeLabel, registry } from '../../src/core/metrics';
import { jobLog, safeError } from '../../src/core/jobLog';

const req = (remoteAddress: string | undefined, headers: Record<string, string> = {}) => ({ headers, socket: { remoteAddress } }) as any;

function fakeRes() {
  const r: any = { statusCode: 0, headers: {} as Record<string, string>, body: '' };
  r.setHeader = (k: string, v: string) => (r.headers[k] = v);
  r.end = (b: string) => {
    r.body = b;
  };
  return r;
}

describe('label hygiene', () => {
  it('safeLabel limits charset and length', () => {
    expect(safeLabel('a"b\nc{d}')).toBe('a_b_c_d_');
    expect(safeLabel('x'.repeat(500))).toHaveLength(64);
    expect(safeLabel('')).toBe('unknown');
    expect(safeLabel(undefined)).toBe('unknown');
  });
  it('dead letter reasons come from a bounded set', () => {
    expect(deadLetterReason('ssrf_blocked')).toBe('ssrf_blocked');
    expect(deadLetterReason('attempts_exhausted')).toBe('attempts_exhausted');
    expect(deadLetterReason('user said so ' + Math.random())).toBe('other');
    expect(deadLetterReason(undefined)).toBe('other');
  });
});

describe('/metrics access', () => {
  it('with a token: Bearer required, compared exactly', () => {
    expect(authorizeMetrics(req('10.0.0.1', { authorization: 'Bearer s3cret' }), 's3cret')).toBe('ok');
    expect(authorizeMetrics(req('127.0.0.1'), 's3cret')).toBe('unauthorized');
    expect(authorizeMetrics(req('127.0.0.1', { authorization: 'Bearer s3cre' }), 's3cret')).toBe('unauthorized');
    expect(authorizeMetrics(req('127.0.0.1', { authorization: 'Bearer s3cret2' }), 's3cret')).toBe('unauthorized');
    expect(authorizeMetrics(req('127.0.0.1', { authorization: 's3cret' }), 's3cret')).toBe('unauthorized');
  });
  it('without a token: loopback only, X-Forwarded-For ignored', () => {
    for (const a of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) expect(authorizeMetrics(req(a), '')).toBe('ok');
    for (const a of ['10.0.0.5', '::ffff:10.0.0.5', '2001:db8::1', undefined]) expect(authorizeMetrics(req(a), '')).toBe('forbidden');
    expect(authorizeMetrics(req('10.0.0.5', { 'x-forwarded-for': '127.0.0.1' }), '')).toBe('forbidden');
    expect(isLoopback('::ffff:127.0.0.1')).toBe(true);
  });
  it('the handler answers 401 / 403 without touching the database', async () => {
    const getDb = () => {
      throw new Error('must not be called');
    };
    const r1 = fakeRes();
    await metricsHandler('api', { token: 'tok', getDb })(req('127.0.0.1'), r1);
    expect(r1.statusCode).toBe(401);
    const r2 = fakeRes();
    await metricsHandler('api', { token: '', getDb })(req('192.168.1.2'), r2);
    expect(r2.statusCode).toBe(403);
  });
  it('worker scope output never carries scrape-time gauges, even when set in-process', async () => {
    const { metrics } = await import('../../src/core/metrics');
    metrics.jobs.set({ queue: 'q', status: 'queued' }, 3);
    metrics.workers.set({ status: 'online' }, 1);
    const r = fakeRes();
    await metricsHandler('worker', { token: '' })(req('127.0.0.1'), r);
    expect(r.body).not.toMatch(/relay_jobs\b|relay_workers|relay_slot_drift|relay_template_stuck/);
    expect(r.body).toContain('relay_job_duration_seconds');
    const a = fakeRes();
    await metricsHandler('api', { token: '', getDb: () => ({}) as any })(req('127.0.0.1'), a);
    expect(a.statusCode).toBe(200);
  });
  it('worker scope never queries Mongo', async () => {
    const r = fakeRes();
    await metricsHandler('worker', { token: '', getDb: () => { throw new Error('no db in worker scope'); } })(req('127.0.0.1'), r);
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain('relay_claims_total');
    expect(r.body).toContain('process_cpu_user_seconds_total');
  });
});

describe('failed collectors', () => {
  it('are omitted and logged; the scrape still answers 200', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken: any = {
      collection: () => ({
        aggregate: () => ({ toArray: async () => { throw new Error('exceeded time limit'); } }),
        find: () => ({ limit: () => ({ toArray: async () => { throw new Error('exceeded time limit'); } }), sort: () => ({ limit: () => ({ toArray: async () => { throw new Error('boom'); } }) }) }),
      }),
    };
    await refreshScrapeGauges(broken);
    const r = fakeRes();
    await metricsHandler('api', { token: '', getDb: () => broken })(req('127.0.0.1'), r);
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toMatch(/^relay_jobs\{/m);
    expect(r.body).not.toMatch(/^relay_slot_drift\{/m);
    expect(err.mock.calls.some((c) => String(c[0]).includes('metrics_collector_failed'))).toBe(true);
    err.mockRestore();
    expect(await registry.getSingleMetricAsString('relay_workers')).toContain('# TYPE relay_workers gauge');
  });
});

describe('jobLog', () => {
  it('writes one JSON line with the ids and never user data', () => {
    const spy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jobLog('claimed', { job_id: 'j', fence: 2, worker_id: 'w', queue_id: 'q', payload: { secret: 'x' }, headers: { a: 'b' } } as any);
    const line = JSON.parse(spy.mock.calls[0][0] as string);
    spy.mockRestore();
    expect(line).toMatchObject({ event: 'claimed', level: 'info', job_id: 'j', fence: 2, worker_id: 'w', queue_id: 'q' });
    expect(typeof line.ts).toBe('string');
    expect(JSON.stringify(line)).not.toMatch(/secret|"headers"|payload/);
  });
  it('safeError truncates and masks secrets', () => {
    const s = safeError(new Error(`bad Bearer abc.def-123 key rk_live_ABCdef\nnext ${'z'.repeat(400)}`));
    expect(s.length).toBeLessThanOrEqual(203);
    expect(s).not.toContain('abc.def');
    expect(s).not.toContain('rk_live_ABC');
    expect(s).not.toContain('\n');
  });
});
