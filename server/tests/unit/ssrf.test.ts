import { Agent } from 'undici';
import {
  classifyAddress,
  assertUrlAllowed,
  createGuardedDispatcher,
  guardedLookup,
  SsrfBlockedError,
} from '../../src/delivery/ssrf';
import { NonRetryableError } from '../../src/jobs/handlers';

const strict = { allowedHosts: [] as string[], allowPrivate: false };

describe('classifyAddress', () => {
  const blocked = [
    '127.0.0.1',
    '127.255.255.254',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '169.254.0.1',
    '100.64.0.1',
    '100.127.255.255',
    '0.0.0.0',
    '0.1.2.3',
    '224.0.0.1',
    '239.255.255.255',
    '255.255.255.255',
    '240.0.0.1',
    '192.0.0.1',
    '198.18.0.1',
    '::',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:7f00:1',
    '64:ff9b::7f00:1',
    '2002:7f00:1::1',
    '2001::1',
    '::127.0.0.1',
    '::7f00:1',
    '::a00:1',
    '::a9fe:a9fe',
    '::1.2.3.4',
    '::8.8.8.8',
    '168.63.129.16',
    '::ffff:168.63.129.16',
    'not-an-ip',
    '',
    '1.2.3',
  ];
  it.each(blocked)('blocks %p', (ip) => {
    expect(classifyAddress(ip)).toBe('blocked');
  });

  it.each(['8.8.8.8', '1.1.1.1', '100.63.255.255', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8'])(
    'allows %p',
    (ip) => {
      expect(classifyAddress(ip)).toBe('public');
    },
  );
});

describe('assertUrlAllowed', () => {
  const blockedUrls = [
    'file:///etc/passwd',
    'ftp://example.com/',
    'gopher://example.com/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[fe80::1]/',
    'http://[fc00::1]/',
    'http://127.0.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://0.0.0.0/',
    'http://100.64.0.1/',
    'http://224.0.0.1/',
    // numeric forms the URL parser normalizes to 127.0.0.1
    'http://2130706433/',
    'http://0x7f000001/',
    'http://0x7f.0.0.1/',
    'http://017700000001/',
    'http://0177.0.0.1/',
    'http://127.1/',
    'http://127.0.0.1./',
    'http://localhost/',
    'http://LOCALHOST/',
    'http://localhost./',
    'http://foo.localhost/',
    'http://user:pass@example.com/',
    'http://user@example.com/',
    'http://:pass@example.com/',
  ];
  it.each(blockedUrls)('throws for %p', (u) => {
    expect(() => assertUrlAllowed(new URL(u), strict)).toThrow(SsrfBlockedError);
  });

  it.each([
    'http://example.com/',
    'https://example.com:8443/x?y=1',
    'https://8.8.8.8/',
    'http://[2606:4700:4700::1111]/',
  ])('passes for %p', (u) => {
    expect(() => assertUrlAllowed(new URL(u), strict)).not.toThrow();
  });

  it('passes an allowlisted hostname, case- and trailing-dot-insensitively', () => {
    const opts = { allowedHosts: ['echo-receiver', 'Internal.Example.com.'], allowPrivate: false };
    expect(() => assertUrlAllowed(new URL('http://echo-receiver/'), opts)).not.toThrow();
    expect(() => assertUrlAllowed(new URL('http://ECHO-RECEIVER./'), opts)).not.toThrow();
    expect(() => assertUrlAllowed(new URL('http://internal.example.com/'), opts)).not.toThrow();
  });

  it('allowlist is exact: subdomains and look-alikes are not covered', () => {
    const opts = { allowedHosts: ['echo-receiver'], allowPrivate: false };
    expect(() => assertUrlAllowed(new URL('http://127.0.0.1/'), opts)).toThrow(SsrfBlockedError);
    expect(() => assertUrlAllowed(new URL('http://localhost/'), opts)).toThrow(SsrfBlockedError);
  });

  it('allows an allowlisted IP literal', () => {
    expect(() =>
      assertUrlAllowed(new URL('http://10.0.0.5/'), { allowedHosts: ['10.0.0.5'], allowPrivate: false }),
    ).not.toThrow();
  });

  it('allowPrivate lifts the address and localhost checks but never the scheme or userinfo checks', () => {
    const opts = { allowedHosts: [], allowPrivate: true };
    expect(() => assertUrlAllowed(new URL('http://127.0.0.1:9000/'), opts)).not.toThrow();
    expect(() => assertUrlAllowed(new URL('http://localhost/'), opts)).not.toThrow();
    expect(() => assertUrlAllowed(new URL('file:///etc/passwd'), opts)).toThrow(SsrfBlockedError);
    expect(() => assertUrlAllowed(new URL('http://u:p@127.0.0.1/'), opts)).toThrow(SsrfBlockedError);
  });

  describe('allowPrivate keeps metadata and link-local blocked', () => {
    const priv = { allowedHosts: [] as string[], allowPrivate: true };
    it.each([
      'http://169.254.169.254/',
      'http://169.254.1.1/',
      'http://[fe80::1]/',
      'http://[::ffff:169.254.169.254]/',
      'http://168.63.129.16/',
      'http://[::a9fe:a9fe]/',
    ])('throws for %p', (u) => {
      expect(() => assertUrlAllowed(new URL(u), priv)).toThrow(SsrfBlockedError);
    });
    it.each(['http://10.0.0.5/', 'http://127.0.0.1/', 'http://[::1]/', 'http://[fc00::1]/'])('allows %p', (u) => {
      expect(() => assertUrlAllowed(new URL(u), priv)).not.toThrow();
    });
    it('an explicit allowlist entry still wins', () => {
      const o = { allowedHosts: ['169.254.169.254'], allowPrivate: true };
      expect(() => assertUrlAllowed(new URL('http://169.254.169.254/'), o)).not.toThrow();
    });
    it('applies to resolved addresses too', async () => {
      const l = guardedLookup(priv, stub([{ address: '169.254.169.254', family: 4 }]));
      expect((await run(l, 'meta.example.com')).err).toBeInstanceOf(SsrfBlockedError);
      const ok = guardedLookup(priv, stub([{ address: '10.0.0.5', family: 4 }]));
      expect((await run(ok, 'svc.internal')).err).toBeNull();
      const allowed = guardedLookup(
        { allowedHosts: ['meta.example.com'], allowPrivate: true },
        stub([{ address: '169.254.169.254', family: 4 }]),
      );
      expect((await run(allowed, 'meta.example.com')).err).toBeNull();
    });
  });

  it('SsrfBlockedError is a non-retryable error with reason ssrf_blocked', () => {
    let caught: unknown;
    try {
      assertUrlAllowed(new URL('http://127.0.0.1/'), strict);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(NonRetryableError);
    expect((caught as SsrfBlockedError).reason).toBe('ssrf_blocked');
  });
});

type Rec = { address: string; family: number };
const stub = (records: Rec[] | Error) => (_host: string, _opts: unknown, cb: (err: Error | null, r?: Rec[]) => void) =>
  records instanceof Error ? cb(records) : cb(null, records);

function run(lookup: ReturnType<typeof guardedLookup>, host: string, options: object = {}) {
  return new Promise<{ err: Error | null; address?: unknown; family?: number }>((resolve) => {
    lookup(host, options, (err, address, family) => resolve({ err, address, family }));
  });
}

describe('guardedLookup', () => {
  it('rejects when ANY resolved address is blocked, even if the first is public', async () => {
    const l = guardedLookup(
      strict,
      stub([
        { address: '8.8.8.8', family: 4 },
        { address: '10.0.0.1', family: 4 },
      ]),
    );
    const r = await run(l, 'evil.example.com');
    expect(r.err).toBeInstanceOf(SsrfBlockedError);
  });

  it('rejects an IPv4-mapped IPv6 answer', async () => {
    const l = guardedLookup(strict, stub([{ address: '::ffff:127.0.0.1', family: 6 }]));
    expect((await run(l, 'x.example.com')).err).toBeInstanceOf(SsrfBlockedError);
  });

  it('pins the first address when all are public (single-address callback form)', async () => {
    const l = guardedLookup(
      strict,
      stub([
        { address: '8.8.8.8', family: 4 },
        { address: '1.1.1.1', family: 4 },
      ]),
    );
    expect(await run(l, 'ok.example.com')).toEqual({ err: null, address: '8.8.8.8', family: 4 });
  });

  it('answers with only the pinned address when the caller asked for all', async () => {
    const l = guardedLookup(
      strict,
      stub([
        { address: '2606:4700:4700::1111', family: 6 },
        { address: '1.1.1.1', family: 4 },
      ]),
    );
    const r = await run(l, 'ok.example.com', { all: true });
    expect(r.err).toBeNull();
    expect(r.address).toEqual([{ address: '2606:4700:4700::1111', family: 6 }]);
  });

  it('skips the address check for an allowlisted host (trailing dot ignored)', async () => {
    const l = guardedLookup(
      { allowedHosts: ['echo-receiver'], allowPrivate: false },
      stub([{ address: '10.0.0.7', family: 4 }]),
    );
    expect(await run(l, 'echo-receiver.')).toEqual({ err: null, address: '10.0.0.7', family: 4 });
  });

  it('skips the check when allowPrivate is set', async () => {
    const l = guardedLookup({ allowedHosts: [], allowPrivate: true }, stub([{ address: '127.0.0.1', family: 4 }]));
    expect((await run(l, 'localhost')).err).toBeNull();
  });

  it('fails closed on an empty answer and propagates resolver errors', async () => {
    expect((await run(guardedLookup(strict, stub([])), 'x.example.com')).err).toBeInstanceOf(SsrfBlockedError);
    const boom = new Error('ENOTFOUND');
    expect((await run(guardedLookup(strict, stub(boom)), 'x.example.com')).err).toBe(boom);
  });

  it('asks the resolver for every address', async () => {
    const seen: object[] = [];
    const l = guardedLookup(strict, (h, o, cb) => {
      seen.push(o as object);
      cb(null, [{ address: '8.8.8.8', family: 4 }]);
    });
    await run(l, 'ok.example.com', { all: false, family: 0 });
    expect(seen[0]).toMatchObject({ all: true });
  });
});

describe('createGuardedDispatcher', () => {
  it('returns an undici Agent', async () => {
    const d = createGuardedDispatcher(strict);
    expect(d).toBeInstanceOf(Agent);
    await d.close();
  });
});
