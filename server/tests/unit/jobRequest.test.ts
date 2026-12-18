import { ZodError } from 'zod';
import { preparePayload, MAX_HTTP_BODY_BYTES } from '../../src/core/jobRequest';
import { buildSchedulePatch, buildScheduleDoc } from '../../src/core/schedules';
import { ApiError } from '../../src/middleware/errors';
import { decryptString } from '../../src/security/crypto';
import { toPublicPayload, toPublicJob } from '../../src/security/publicShapes';

// A body whose JSON form (with the two quotes) is exactly `bytes` bytes of UTF-8.
const bodyOfBytes = (bytes: number, ch = 'a') => ch.repeat((bytes - 2) / Buffer.byteLength(ch));

describe('preparePayload', () => {
  it('passes non-http payloads through untouched', () => {
    const p = { headers: { Authorization: 'x' }, anything: 1 };
    expect(preparePayload('noop', p)).toBe(p);
  });

  it('encrypts headers into headers_enc and removes the plain key', () => {
    const out = preparePayload('http', { url: 'https://example.com/h', headers: { Authorization: 'Bearer s3cret', 'X-A': 'b' } });
    expect(out).not.toHaveProperty('headers');
    expect(JSON.stringify(out)).not.toContain('s3cret');
    expect(JSON.parse(decryptString(out.headers_enc))).toEqual({ Authorization: 'Bearer s3cret', 'X-A': 'b' });
    expect(out.method).toBe('POST');
  });

  it('stores no headers_enc when there are no headers, and drops a client-supplied one', () => {
    const out = preparePayload('http', { url: 'https://example.com/', headers: {}, headers_enc: 'v1:a:b:c' });
    expect(out).not.toHaveProperty('headers_enc');
    expect(out).not.toHaveProperty('headers');
  });

  it('rejects an invalid http payload and reserved headers with a ZodError', () => {
    expect(() => preparePayload('http', {})).toThrow(ZodError);
    expect(() => preparePayload('http', { url: 'ftp://x/', })).toThrow(ZodError);
    expect(() => preparePayload('http', { url: 'https://x/', headers: { 'Relay-Signature': 'x' } })).toThrow(ZodError);
  });

  it('measures the body in bytes: exactly the cap passes, one over and multi-byte over fail with 413', () => {
    const url = 'https://example.com/';
    expect(() => preparePayload('http', { url, body: bodyOfBytes(MAX_HTTP_BODY_BYTES) })).not.toThrow();
    const over = () => preparePayload('http', { url, body: bodyOfBytes(MAX_HTTP_BODY_BYTES + 1) });
    expect(over).toThrow(ApiError);
    try {
      over();
    } catch (e) {
      expect((e as ApiError).status).toBe(413);
      expect((e as ApiError).message).toBe('payload.body exceeds 262144 bytes');
    }
    // 131073 "é" is 131073 characters (under 262144) but 262146 bytes.
    const multi = 'é'.repeat(131073);
    expect(multi.length).toBeLessThan(MAX_HTTP_BODY_BYTES);
    expect(() => preparePayload('http', { url, body: multi })).toThrow(ApiError);
    // 131071 "é" + quotes = exactly 262144 bytes.
    expect(() => preparePayload('http', { url, body: 'é'.repeat(131071) })).not.toThrow();
  });
});

describe('toPublicPayload', () => {
  it('never returns headers_enc; shows names with redacted values', () => {
    const stored = preparePayload('http', {
      url: 'https://example.com/',
      headers: { Authorization: 'Bearer s3cret', 'X-Trace': 'abc' },
    });
    const out = toPublicPayload(stored) as any;
    expect(out).not.toHaveProperty('headers_enc');
    expect(out.headers).toEqual({ Authorization: '••••', 'X-Trace': 'abc' });
    expect(JSON.stringify(out)).not.toContain('s3cret');
    expect(out.url).toBe('https://example.com/');
  });

  it('omits headers when the blob cannot be decrypted, and masks legacy plaintext headers', () => {
    expect(toPublicPayload({ url: 'u', headers_enc: 'v1:AAAA:BBBB:CCCC' })).toEqual({ url: 'u' });
    expect(toPublicPayload({ headers_enc: 42 })).toEqual({});
    expect(toPublicPayload({ headers: { Authorization: 'x', Accept: 'y' } })).toEqual({
      headers: { Authorization: '••••', Accept: 'y' },
    });
    expect((toPublicPayload({ headers: { a: { nested: 'secret' } } }) as any).headers).toEqual({ a: '••••' });
  });

  it('replaces any other ciphertext-looking string, at any depth', () => {
    const blob = 'v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB==:Q0NDQw==';
    expect(toPublicPayload({ a: blob, n: [{ b: blob }], ok: 'v1:not a blob' })).toEqual({
      a: '[encrypted]',
      n: [{ b: '[encrypted]' }],
      ok: 'v1:not a blob',
    });
  });

  it('toPublicJob is an allowlist: unknown fields and _id are not returned', () => {
    const out = toPublicJob({ _id: 1, id: 'j', payload: { x: 1 }, future_secret: 'z', status: 'queued' }) as any;
    expect(out).not.toHaveProperty('_id');
    expect(out).not.toHaveProperty('future_secret');
    expect(out.id).toBe('j');
    expect(out.payload).toEqual({ x: 1 });
  });
});

describe('schedule building', () => {
  const existing = { cron_expression: '0 9 * * *', timezone: 'UTC', job_type: 'noop' } as any;

  it('rejects an invalid cron or timezone with 400, at create and at patch', () => {
    const base = { queueId: 'q', name: 'n', cron: '0 0 30 2 *', timezone: 'UTC', type: 'noop', payload: {} };
    expect(() => buildScheduleDoc(base)).toThrow(/Invalid cron expression/);
    expect(() => buildScheduleDoc({ ...base, cron: '* * * * *', timezone: 'Mars/Olympus' })).toThrow(/Invalid timezone/);
    expect(() => buildSchedulePatch(existing, { cron: 'nope' })).toThrow(ApiError);
    expect(() => buildSchedulePatch(existing, { timezone: 'Mars/Olympus' })).toThrow(ApiError);
  });

  it('recomputes next_run_at when cron or timezone changes, and not otherwise', () => {
    expect(buildSchedulePatch(existing, { name: 'x' })).toEqual({ name: 'x' });
    const a = buildSchedulePatch(existing, { cron: '*/5 * * * *' });
    expect(a.cron_expression).toBe('*/5 * * * *');
    expect(a.timezone).toBe('UTC');
    expect(a.next_run_at).toBeInstanceOf(Date);
    const b = buildSchedulePatch({ ...existing, timezone: undefined }, { timezone: 'America/New_York' });
    expect(b.cron_expression).toBe('0 9 * * *');
    expect(b.next_run_at).toBeInstanceOf(Date);
  });

  it('requires a payload when the type changes, and encrypts an http payload', () => {
    expect(() => buildSchedulePatch(existing, { type: 'http' })).toThrow(/payload is required/);
    const set = buildSchedulePatch(existing, { type: 'http', payload: { url: 'https://x.test/', headers: { Authorization: 'a' } } });
    expect(set.job_type).toBe('http');
    expect(set.payload.headers_enc).toMatch(/^v1:/);
    expect(set.payload).not.toHaveProperty('headers');
  });
});
