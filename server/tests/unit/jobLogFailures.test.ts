import { RelayWorker } from '../../src/core/runner';
import { jobLog, safeError } from '../../src/core/jobLog';
import { startWorkerMetricsServer } from '../../src/core/metricsServer';
import { registerHandler } from '../../src/jobs/handlers';

const SECRET = 'rk_live_TOPSECRET123';

describe('failure logs are JSON lines without raw errors or secrets', () => {
  it('a failing finishAttempt logs finish_failed with ids and a masked, truncated error', async () => {
    registerHandler('jl_ok', async () => ({ result: { ok: true } }));
    const db: any = { collection: () => ({ insertOne: async () => ({}), updateOne: async () => ({}) }) };
    const w = new RelayWorker(db, {
      name: 'w',
      concurrency: 1,
      pollIntervalMs: 1000,
      heartbeatIntervalMs: 1000,
      deps: {
        finishAttempt: async () => {
          throw new Error(`mongo down at mongodb://admin:hunter2@db:27017 using ${SECRET} Bearer abc.def ${'x'.repeat(500)}`);
        },
      },
    });
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const out = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    let lines: unknown[] = [];
    try {
      await w.execute({ id: 'job-1', fence: 4, queue_id: 'q-1', type: 'jl_ok', payload: { token: 'PAYLOADSECRET' }, attempt_count: 0, lease_owner: 'w-1' } as any);
      lines = err.mock.calls.map((c) => c[0]);
    } finally {
      err.mockRestore();
      out.mockRestore();
    }
    expect(lines.every((l) => typeof l === 'string')).toBe(true); // no raw Error objects
    const line = JSON.parse(lines.find((l) => String(l).includes('finish_failed')) as string);
    expect(line).toMatchObject({ event: 'finish_failed', level: 'error', job_id: 'job-1', fence: 4, queue_id: 'q-1', kind: 'completed' });
    expect(typeof line.worker_id).toBe('string');
    const text = JSON.stringify(line);
    for (const s of [SECRET, 'hunter2', 'abc.def', 'PAYLOADSECRET']) expect(text).not.toContain(s);
    expect(line.error.length).toBeLessThanOrEqual(203);
  });

  it('claim_error and template_error carry their own ids instead of job_id', () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jobLog('claim_error', { worker_id: 'w', queue_id: 'q', error: new Error('boom') });
    jobLog('template_error', { template_id: 't-9', queue_id: 'q', error: 'Invalid cron expression' });
    const [a, b] = err.mock.calls.map((c) => JSON.parse(c[0] as string));
    err.mockRestore();
    expect(a).toMatchObject({ event: 'claim_error', job_id: null, worker_id: 'w', queue_id: 'q', error: 'boom' });
    expect(b).toMatchObject({ event: 'template_error', template_id: 't-9', queue_id: 'q' });
  });
});

describe('safeError masking', () => {
  it.each([
    ['whsec_abcDEF123_x', 'abcDEF123'],
    ['Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
    ['connect https://user:pa55@host/path failed', 'pa55'],
    ['Bearer tok.en-1', 'tok.en'],
  ])('masks secret material in %s', (input, secret) => {
    const out = safeError(new Error(input));
    expect(out).not.toContain(secret);
    expect(out).toContain('redacted');
  });
  it('leaves ordinary text and plain URLs alone', () => {
    expect(safeError('HTTP 500 from https://example.com/a')).toBe('HTTP 500 from https://example.com/a');
  });
});

describe('worker metrics server errors', () => {
  it('a bind error is logged as JSON and rejects the start; the listener is permanent', async () => {
    const db: any = { command: async () => ({ ok: 1 }) };
    const first = await startWorkerMetricsServer(db, { port: 0, host: '127.0.0.1', token: '', isRunning: () => true });
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(startWorkerMetricsServer(db, { port: first.port, host: '127.0.0.1', token: '', isRunning: () => true })).rejects.toThrow();
      expect(JSON.parse(err.mock.calls[0][0] as string)).toMatchObject({ event: 'metrics_server_error' });
    } finally {
      err.mockRestore();
      await first.close();
    }
  });
});
