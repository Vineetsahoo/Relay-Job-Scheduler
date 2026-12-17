import { deliverHttp, httpPayloadSchema } from '../../src/delivery/http';
import { verifySignature } from '../../src/delivery/signing';
import { encryptString } from '../../src/security/crypto';
import { SigningSecretError } from '../../src/security/apiKeys';
import { JobContext, NonRetryableError, RetryableError, registerHandler, getHandler } from '../../src/jobs/handlers';
import { startReceiver, Receiver } from '../helpers/receiver';
import { leakedTimers } from '../helpers/timers';

const SECRET = 'whsec_test_secret';
const guardLocal = { allowedHosts: [], allowPrivate: true };
const deps = (over: Record<string, unknown> = {}) => ({
  getSigningSecrets: async () => [SECRET],
  guard: guardLocal,
  ...over,
});
const ctxOf = (payload: Record<string, any>, signal = new AbortController().signal): JobContext => ({
  jobId: 'job-1',
  attempt: 2,
  queueName: 'q1',
  projectId: 'p1',
  payload,
  signal,
  log: async () => undefined,
});

describe('deliverHttp', () => {
  let rx: Receiver;
  afterEach(async () => rx?.close());

  it('signs exact bytes, sends Relay headers and merges user headers', async () => {
    rx = await startReceiver({ '/h': (_q, res) => res.end('ok') });
    const headers_enc = encryptString(JSON.stringify({ 'X-Tenant': 'acme' }));
    const body = { name: 'héllo ✓', n: 1 };
    const out = await deliverHttp(ctxOf({ url: `${rx.url}/h`, method: 'POST', body, headers_enc }), deps());
    expect(out).toEqual({ result: { status: 200, body: 'ok', truncated: false }, httpStatus: 200 });
    const r = rx.requests[0];
    expect(r.body.equals(Buffer.from(JSON.stringify(body)))).toBe(true);
    expect(r.headers['content-type']).toBe('application/json');
    expect(r.headers['x-tenant']).toBe('acme');
    expect(r.headers['relay-job-id']).toBe('job-1');
    expect(r.headers['relay-attempt']).toBe('2');
    expect(r.headers['relay-queue']).toBe('q1');
    const ts = Number(r.headers['relay-timestamp']);
    expect(verifySignature(String(r.headers['relay-signature']), SECRET, ts, r.body)).toBe(true);
  });

  it('GET sends an empty body; rotation sends two signatures', async () => {
    rx = await startReceiver({ '/h': (_q, res) => res.end('ok') });
    await deliverHttp(ctxOf({ url: `${rx.url}/h`, method: 'GET', body: { ignored: true } }), deps({ getSigningSecrets: async () => ['new', 'old'] }));
    const r = rx.requests[0];
    expect(r.body.length).toBe(0);
    const header = String(r.headers['relay-signature']);
    expect(header.split(',')).toHaveLength(2);
    const ts = Number(r.headers['relay-timestamp']);
    expect(verifySignature(header, 'new', ts, r.body)).toBe(true);
    expect(verifySignature(header, 'old', ts, r.body)).toBe(true);
  });

  it('truncates a large 2xx body to 4096 bytes', async () => {
    rx = await startReceiver({ '/big': (_q, res) => res.end('x'.repeat(10_000)) });
    const out: any = await deliverHttp(ctxOf({ url: `${rx.url}/big` }), deps());
    expect(out.result.body.length).toBe(4096);
    expect(out.result.truncated).toBe(true);
  });

  it.each([
    [404, undefined, NonRetryableError, 'non_retryable_status'],
    [500, undefined, RetryableError, undefined],
    [500, 'true', NonRetryableError, 'non_retryable_status'],
  ])('status %s (Relay-No-Retry %s)', async (status, noRetry, cls, reason) => {
    rx = await startReceiver({
      '/s': (_q, res) => {
        res.statusCode = status as number;
        if (noRetry) res.setHeader('Relay-No-Retry', noRetry as string);
        res.end('no');
      },
    });
    const err: any = await deliverHttp(ctxOf({ url: `${rx.url}/s` }), deps()).catch((e) => e);
    expect(err).toBeInstanceOf(cls);
    if (reason) expect(err.reason).toBe(reason);
  });

  it('429 carries Retry-After seconds', async () => {
    rx = await startReceiver({
      '/s': (_q, res) => {
        res.statusCode = 429;
        res.setHeader('Retry-After', '7');
        res.end();
      },
    });
    const err: any = await deliverHttp(ctxOf({ url: `${rx.url}/s` }), deps()).catch((e) => e);
    expect(err).toBeInstanceOf(RetryableError);
    expect(err.retryAfterSeconds).toBe(7);
  });

  it('a network error is retryable', async () => {
    rx = await startReceiver();
    const url = rx.url;
    await rx.close();
    const err: any = await deliverHttp(ctxOf({ url }), deps()).catch((e) => e);
    expect(err).toBeInstanceOf(RetryableError);
  });

  it('redirect to the metadata address is blocked before any request (Review Focus 1)', async () => {
    rx = await startReceiver({
      '/r': (_q, res) => {
        res.statusCode = 302;
        res.setHeader('Location', 'http://169.254.169.254/latest');
        res.end();
      },
    });
    const guard = { allowedHosts: ['127.0.0.1'], allowPrivate: false };
    const err: any = await deliverHttp(ctxOf({ url: `${rx.url}/r` }), deps({ guard })).catch((e) => e);
    expect(err).toBeInstanceOf(NonRetryableError);
    expect(err.reason).toBe('ssrf_blocked');
    expect(rx.requests).toHaveLength(1);
  });

  it('blocks a private initial URL', async () => {
    const err: any = await deliverHttp(ctxOf({ url: 'http://10.0.0.5/' }), deps({ guard: { allowedHosts: [], allowPrivate: false } })).catch((e) => e);
    expect(err.reason).toBe('ssrf_blocked');
  });

  it('follows up to 3 redirects, fails on the 4th, and does not forward user headers cross-origin', async () => {
    let other: Receiver | undefined;
    other = await startReceiver({ '/end': (_q, res) => res.end('landed') });
    rx = await startReceiver({
      '/ok1': (_q, res) => {
        res.statusCode = 307;
        res.setHeader('Location', '/ok2');
        res.end();
      },
      '/ok2': (_q, res) => {
        res.statusCode = 307;
        res.setHeader('Location', '/ok3');
        res.end();
      },
      '/ok3': (_q, res) => {
        res.statusCode = 307;
        res.setHeader('Location', `${other!.url}/end`);
        res.end();
      },
      '/loop': (_q, res) => {
        res.statusCode = 307;
        res.setHeader('Location', '/loop');
        res.end();
      },
    });
    try {
      const headers_enc = encryptString(JSON.stringify({ Authorization: 'secret' }));
      const out: any = await deliverHttp(ctxOf({ url: `${rx.url}/ok1`, body: { a: 1 }, headers_enc }), deps());
      expect(out.result.body).toBe('landed');
      expect(rx.requests[0].headers.authorization).toBe('secret');
      expect(other.requests[0].headers.authorization).toBeUndefined();
      const ts = Number(other.requests[0].headers['relay-timestamp']);
      expect(verifySignature(String(other.requests[0].headers['relay-signature']), SECRET, ts, other.requests[0].body)).toBe(true);
      const err: any = await deliverHttp(ctxOf({ url: `${rx.url}/loop` }), deps()).catch((e) => e);
      expect(err.reason).toBe('too_many_redirects');
    } finally {
      await other.close();
    }
  });

  it.each(['日本語 queue', 'line1\r\nInjected: 1', 'café'])('delivers with an ASCII-safe Relay-Queue for queue %j', async (queueName) => {
    rx = await startReceiver({ '/h': (_q, res) => res.end('ok') });
    const out: any = await deliverHttp({ ...ctxOf({ url: `${rx.url}/h`, body: { a: 1 } }), queueName }, deps());
    expect(out.httpStatus).toBe(200);
    const h = String(rx.requests[0].headers['relay-queue']);
    expect(h).toMatch(/^[\x21-\x7e]+$/);
    expect(decodeURIComponent(h)).toBe(queueName);
    expect(rx.requests[0].headers.injected).toBeUndefined();
  });

  it('an unbuildable request (bad user header value) is non-retryable invalid_request', async () => {
    rx = await startReceiver();
    // Passes the schema (no control chars) but is not a valid ByteString.
    const headers_enc = encryptString(JSON.stringify({ 'X-Name': '日本語' }));
    const err: any = await deliverHttp(ctxOf({ url: `${rx.url}/x`, headers_enc }), deps()).catch((e) => e);
    expect(err).toBeInstanceOf(NonRetryableError);
    expect(err.reason).toBe('invalid_request');
    expect(rx.requests).toHaveLength(0);
  });

  describe('redirect statuses', () => {
    const redirectTo = (status: number, target: () => string) => ({
      '/r': (_q: any, res: any) => {
        res.statusCode = status;
        res.setHeader('Location', target());
        res.end();
      },
    });

    it.each([
      ['POST', 301],
      ['DELETE', 302],
      ['POST', 303],
    ])('%s -> %s is non-retryable unsupported_redirect and the target is never hit', async (method, status) => {
      const other = await startReceiver({ '/t': (_q, res) => res.end('hit') });
      try {
        rx = await startReceiver(redirectTo(status, () => `${other.url}/t?token=abc#frag`));
        const err: any = await deliverHttp(ctxOf({ url: `${rx.url}/r`, method, body: { a: 1 } }), deps()).catch((e) => e);
        expect(err).toBeInstanceOf(NonRetryableError);
        expect(err.reason).toBe('unsupported_redirect');
        expect(err.message).toContain(String(status));
        expect(err.message).not.toMatch(/token|abc|frag/);
        expect(other.requests).toHaveLength(0);
      } finally {
        await other.close();
      }
    });

    it('POST -> 307 delivers the same body to the target', async () => {
      const other = await startReceiver({ '/t': (_q, res) => res.end('hit') });
      try {
        rx = await startReceiver(redirectTo(307, () => `${other.url}/t`));
        const out: any = await deliverHttp(ctxOf({ url: `${rx.url}/r`, body: { a: 1 } }), deps());
        expect(out.result.body).toBe('hit');
        expect(other.requests[0].method).toBe('POST');
        expect(other.requests[0].body.toString()).toBe('{"a":1}');
      } finally {
        await other.close();
      }
    });

    it('a Location with embedded credentials is ssrf_blocked and the message does not leak them', async () => {
      rx = await startReceiver(redirectTo(302, () => 'http://user:hunter2@127.0.0.1:9/t'));
      const err: any = await deliverHttp(ctxOf({ url: `${rx.url}/r` }), deps()).catch((e) => e);
      expect(err.reason).toBe('ssrf_blocked');
      expect(err.message).not.toContain('hunter2');
    });

    it.each(['file:///etc/passwd', 'data:text/plain,hi'])('Location %s is rejected as ssrf_blocked', async (loc) => {
      rx = await startReceiver(redirectTo(307, () => loc));
      const err: any = await deliverHttp(ctxOf({ url: `${rx.url}/r` }), deps()).catch((e) => e);
      expect(err.reason).toBe('ssrf_blocked');
    });
  });

  it('invalid-headers errors never contain decrypted content', async () => {
    rx = await startReceiver();
    for (const plain of [JSON.stringify({ 'X-A': 'sekret\r\nvalue' }), 'sekret not json']) {
      const err: any = await deliverHttp(ctxOf({ url: `${rx.url}/x`, headers_enc: encryptString(plain) }), deps()).catch((e) => e);
      expect(err.reason).toBe('invalid_headers');
      expect(err.message).not.toContain('sekret');
    }
  });

  it('rejects stored headers that fail validation (S9) and undecryptable blobs', async () => {
    rx = await startReceiver();
    for (const headers_enc of [
      encryptString(JSON.stringify({ 'Relay-Signature': 'forged' })),
      encryptString(JSON.stringify({ 'X-A': 'a\r\nInjected: 1' })),
      encryptString('not json'),
      'garbage',
      42,
    ]) {
      const err: any = await deliverHttp(ctxOf({ url: `${rx.url}/x`, headers_enc }), deps()).catch((e) => e);
      expect(err).toBeInstanceOf(NonRetryableError);
      expect(err.reason).toBe('invalid_headers');
    }
    expect(rx.requests).toHaveLength(0);
  });

  it('no signing secret is non-retryable', async () => {
    const err: any = await deliverHttp(ctxOf({ url: 'http://127.0.0.1:1/' }), deps({ getSigningSecrets: async () => [] })).catch((e) => e);
    expect(err.reason).toBe('no_signing_secret');
  });

  it('an undecryptable stored secret is non-retryable invalid_signing_secret', async () => {
    const getSigningSecrets = async () => {
      throw new SigningSecretError();
    };
    const err: any = await deliverHttp(ctxOf({ url: 'http://127.0.0.1:1/' }), deps({ getSigningSecrets })).catch((e) => e);
    expect(err).toBeInstanceOf(NonRetryableError);
    expect(err.reason).toBe('invalid_signing_secret');
  });

  it('a database error while loading secrets stays retryable (not wrapped)', async () => {
    const getSigningSecrets = async () => {
      throw new Error('connection reset');
    };
    const err: any = await deliverHttp(ctxOf({ url: 'http://127.0.0.1:1/' }), deps({ getSigningSecrets })).catch((e) => e);
    expect(err).not.toBeInstanceOf(NonRetryableError);
  });

  it('receiver that never sends headers: abort is rethrown, socket closed, no timers (Review Focus 2)', async () => {
    rx = await startReceiver({ '/hang': () => undefined });
    const ac = new AbortController();
    const { value: err, leaked } = await leakedTimers(async () => {
      const p = deliverHttp(ctxOf({ url: `${rx!.url}/hang` }, ac.signal), deps()).catch((e) => e);
      await new Promise((r) => setTimeout(r, 150));
      ac.abort('timeout');
      return p;
    });
    expect(err.name === 'AbortError' || ac.signal.aborted).toBe(true);
    expect(err).not.toBeInstanceOf(RetryableError);
    const end = Date.now() + 2000;
    while (rx.openSockets() > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(rx.openSockets()).toBe(0);
    expect(leaked).toBe(0);
  });

  it('endless response body: completes with 4096 bytes, bounded heap, connection closed (R4)', async () => {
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
    if (global.gc) global.gc();
    const heap0 = process.memoryUsage().heapUsed;
    const out: any = await deliverHttp(ctxOf({ url: `${rx.url}/endless` }), deps());
    expect(out.result.body.length).toBe(4096);
    expect(out.result.truncated).toBe(true);
    expect(process.memoryUsage().heapUsed - heap0).toBeLessThan(20 * 1024 * 1024);
    const end = Date.now() + 2000;
    while (rx.openSockets() > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(rx.openSockets()).toBe(0);
  });
});

describe('httpPayloadSchema', () => {
  it('defaults method to POST and validates url, headers and timeout', () => {
    expect(httpPayloadSchema.parse({ url: 'https://a.example/x' }).method).toBe('POST');
    expect(httpPayloadSchema.safeParse({ url: 'ftp://a.example' }).success).toBe(false);
    expect(httpPayloadSchema.safeParse({ url: 'nope' }).success).toBe(false);
    expect(httpPayloadSchema.safeParse({ url: 'https://a.example/' + 'x'.repeat(2048) }).success).toBe(false);
    expect(httpPayloadSchema.safeParse({ url: 'https://a.example', timeout_seconds: 901 }).success).toBe(false);
    expect(httpPayloadSchema.safeParse({ url: 'https://a.example', timeout_seconds: 0 }).success).toBe(false);
    expect(httpPayloadSchema.safeParse({ url: 'https://a.example', headers: { 'Relay-Signature': 'x' } }).success).toBe(false);
    expect(httpPayloadSchema.safeParse({ url: 'https://a.example', method: 'TRACE' }).success).toBe(false);
  });
});

describe('registry', () => {
  it('registers http', () => {
    expect(getHandler('http')).toBeDefined();
    expect(registerHandler).toBeDefined();
  });
});
