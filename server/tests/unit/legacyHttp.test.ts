import { legacyWithGuard } from '../../src/delivery/http';
import { startReceiver, Receiver } from '../helpers/receiver';

const ctxOf = (payload: Record<string, any>, signal = new AbortController().signal) => ({
  jobId: 'j', attempt: 1, queueName: 'q', projectId: 'p', payload, signal, log: async () => undefined,
});
const guard = { allowedHosts: [], allowPrivate: true };

describe('legacy http_request', () => {
  let rx: Receiver;
  afterEach(async () => rx?.close());

  it('GETs by default and returns the status', async () => {
    rx = await startReceiver({ '/ok': (_q, res) => res.end('x') });
    expect(await legacyWithGuard(ctxOf({ url: `${rx.url}/ok` }), guard)).toEqual({ result: { status: 200 }, httpStatus: 200 });
    expect(rx.requests[0].method).toBe('GET');
  });

  it('4xx throws a plain (retryable) Error', async () => {
    rx = await startReceiver();
    const err: any = await legacyWithGuard(ctxOf({ url: `${rx.url}/nf` }), guard).catch((e) => e);
    expect(err.message).toBe('HTTP request failed with status 404');
    expect(err.name).toBe('Error');
  });

  it('is guarded: private target and redirect to metadata are blocked', async () => {
    const strict = { allowedHosts: [], allowPrivate: false };
    expect(((await legacyWithGuard(ctxOf({ url: 'http://10.1.1.1/' }), strict).catch((e) => e)) as any).reason).toBe('ssrf_blocked');
    rx = await startReceiver({ '/r': (_q, res) => { res.statusCode = 302; res.setHeader('Location', 'http://169.254.169.254/'); res.end(); } });
    const err: any = await legacyWithGuard(ctxOf({ url: `${rx.url}/r` }), { allowedHosts: ['127.0.0.1'], allowPrivate: false }).catch((e) => e);
    expect(err.reason).toBe('ssrf_blocked');
  });

  it('honours the abort signal', async () => {
    rx = await startReceiver({ '/hang': () => undefined });
    const ac = new AbortController();
    const p = legacyWithGuard(ctxOf({ url: `${rx.url}/hang` }, ac.signal), guard).catch((e) => e);
    setTimeout(() => ac.abort('timeout'), 100);
    const err: any = await p;
    expect(err).toBeDefined();
    expect(ac.signal.aborted).toBe(true);
  });
});
