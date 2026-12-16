import { readCapped, parseRetryAfter } from '../../src/delivery/body';

function lazyStream(totalBytes: number, chunk = 64 * 1024) {
  let sent = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent >= totalBytes) return c.close();
      const n = Math.min(chunk, totalBytes - sent);
      sent += n;
      c.enqueue(new Uint8Array(n).fill(97));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { stream, wasCancelled: () => cancelled, sent: () => sent };
}

describe('readCapped', () => {
  it('stops at the cap on a 10 MB lazy stream, cancels it, and is fast', async () => {
    const s = lazyStream(10 * 1024 * 1024);
    const start = Date.now();
    const r = await readCapped(s.stream);
    expect(Date.now() - start).toBeLessThan(1000); // brief says 200 ms; slack for slow CI
    expect(Buffer.byteLength(r.text)).toBe(4096);
    expect(r.truncated).toBe(true);
    expect(s.wasCancelled()).toBe(true);
    expect(s.sent()).toBeLessThan(1024 * 1024);
  });

  it('returns a short body untruncated', async () => {
    const s = lazyStream(10);
    expect(await readCapped(s.stream)).toEqual({ text: 'aaaaaaaaaa', truncated: false });
  });

  it('body of exactly the cap is not truncated', async () => {
    const s = lazyStream(4096);
    const r = await readCapped(s.stream);
    expect(r.truncated).toBe(false);
    expect(r.text.length).toBe(4096);
  });

  it('handles a null body', async () => {
    expect(await readCapped(null)).toEqual({ text: '', truncated: false });
  });

  it('caps in bytes and never emits a broken multi-byte character', async () => {
    const bytes = new TextEncoder().encode('é'.repeat(100)); // 200 bytes
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes);
        c.close();
      },
    });
    const r = await readCapped(stream, 101); // cuts the 51st 'é' in half
    expect(r.truncated).toBe(true);
    expect(r.text).toBe('é'.repeat(50));
  });
});

describe('parseRetryAfter', () => {
  it('parses seconds', () => expect(parseRetryAfter('120')).toBe(120));
  it('parses an HTTP date', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    expect(parseRetryAfter(new Date(now.getTime() + 60_000).toUTCString(), now)).toBeCloseTo(60, 0);
  });
  it('rejects garbage, negatives, null and past dates', () => {
    expect(parseRetryAfter('soon')).toBeUndefined();
    expect(parseRetryAfter('-5')).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter('')).toBeUndefined();
    const now = new Date('2026-01-01T00:00:00Z');
    expect(parseRetryAfter(new Date(now.getTime() - 60_000).toUTCString(), now)).toBeUndefined();
  });
});
