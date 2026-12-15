import { userHeadersSchema, mergeHeaders } from '../../src/delivery/headers';

const ok = (h: Record<string, string>) => userHeadersSchema.safeParse(h).success;

describe('userHeadersSchema', () => {
  it('accepts ordinary headers, including content-type and user-agent', () => {
    expect(ok({ 'X-Tenant': 'acme' })).toBe(true);
    expect(ok({ 'Content-Type': 'text/plain', 'User-Agent': 'x', Accept: '*/*' })).toBe(true);
    expect(ok({})).toBe(true);
  });

  it('rejects reserved names in any case', () => {
    for (const name of [
      'Relay-Signature',
      'relay-timestamp',
      'RELAY-X',
      'HOST',
      'Content-Length',
      'transfer-encoding',
      'Connection',
      'UPGRADE',
      'TE',
      'Proxy-Authorization',
      'proxy-connection',
    ]) {
      expect(ok({ [name]: 'v' })).toBe(false);
    }
  });

  it('does not over-reject names that merely start with or contain a reserved word', () => {
    expect(ok({ 'X-Relay-Id': 'v', Terms: 'v', Hostname: 'v', 'X-Proxy': 'v' })).toBe(true);
  });

  it('rejects the empty name and names with invalid characters', () => {
    expect(ok({ '': 'v' })).toBe(false);
    expect(ok({ 'X Tenant': 'v' })).toBe(false);
    expect(ok({ 'X:Tenant': 'v' })).toBe(false);
    expect(ok({ 'X-Ténant': 'v' })).toBe(false);
    expect(ok({ "X-!#$%&'*+-.^_`|~09aZ": 'v' })).toBe(true);
  });

  it('rejects values with CR or LF, and values over 8 KB', () => {
    expect(ok({ 'X-A': 'a\r\nb' })).toBe(false);
    expect(ok({ 'X-A': 'a\nb' })).toBe(false);
    expect(ok({ 'X-A': 'a\rb' })).toBe(false);
    expect(ok({ 'X-A': 'a'.repeat(8192) })).toBe(true);
    expect(ok({ 'X-A': 'a'.repeat(8193) })).toBe(false);
    expect(ok({ 'X-A': 'é'.repeat(4097) })).toBe(false);
  });

  it('rejects NUL and other control characters except HTAB', () => {
    expect(ok({ 'X-A': 'a\tb' })).toBe(true);
    for (const c of ['\x00', '\x01', '\x08', '\x0b', '\x1f', '\x7f']) {
      expect(ok({ 'X-A': `a${c}b` })).toBe(false);
    }
  });

  it('caps header names at 256 characters', () => {
    expect(ok({ ['X'.repeat(256)]: 'v' })).toBe(true);
    expect(ok({ ['X'.repeat(257)]: 'v' })).toBe(false);
  });

  it('rejects case-insensitive duplicate names', () => {
    expect(ok({ 'X-A': '1', 'x-a': '2' })).toBe(false);
    expect(ok({ 'X-A': '1', 'X-B': '2' })).toBe(true);
  });

  it('allows at most 50 headers', () => {
    const make = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`X-H${i}`, 'v']));
    expect(ok(make(50))).toBe(true);
    expect(ok(make(51))).toBe(false);
  });

  it('rejects non-string values', () => {
    expect(userHeadersSchema.safeParse({ 'X-A': 1 }).success).toBe(false);
  });
});

describe('mergeHeaders', () => {
  it('applies relay headers last', () => {
    expect(mergeHeaders({ 'X-A': '1', 'X-B': '2' }, { 'X-B': 'relay' })).toEqual({ 'X-A': '1', 'X-B': 'relay' });
  });

  it('dedupes case-insensitively and keeps the relay casing', () => {
    const out = mergeHeaders({ 'content-type': 'text/plain', 'x-a': '1' }, { 'Content-Type': 'application/json' });
    expect(out).toEqual({ 'x-a': '1', 'Content-Type': 'application/json' });
    expect(Object.keys(out).filter((k) => k.toLowerCase() === 'content-type')).toEqual(['Content-Type']);
  });

  it('collapses user duplicates that differ only by case (last wins)', () => {
    const out = mergeHeaders({ 'X-A': '1', 'x-a': '2' }, {});
    expect(Object.keys(out)).toHaveLength(1);
    expect(Object.values(out)).toEqual(['2']);
  });

  it('does not mutate inputs and keeps a __proto__ key as data', () => {
    const user = JSON.parse('{"__proto__":"v"}');
    const out = mergeHeaders(user, { 'X-R': '1' });
    expect(Object.keys(out).sort()).toEqual(['X-R', '__proto__']);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(user).toEqual(JSON.parse('{"__proto__":"v"}'));
  });
});
