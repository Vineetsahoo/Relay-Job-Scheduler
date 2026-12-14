import { createHmac } from 'crypto';
import { signBody, buildSignatureHeader, verifySignature } from '../../src/delivery/signing';

const ts = 1700000000;
const hmac = (secret: string, t: number, body: Buffer | string) =>
  createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${t}.`), Buffer.from(body)]))
    .digest('hex');

describe('signBody', () => {
  it('matches a fixed vector computed with Node crypto', () => {
    const expected = createHmac('sha256', 's').update('1700000000.{}').digest('hex');
    expect(signBody('s', ts, '{}')).toBe(expected);
    expect(signBody('s', ts, Buffer.from('{}'))).toBe(expected);
  });

  it('signs raw bytes without UTF-8 mangling', () => {
    const body = Buffer.from([0xff, 0xfe, 0x00, 0x80]);
    expect(signBody('s', ts, body)).toBe(hmac('s', ts, body));
    expect(signBody('s', ts, body)).not.toBe(signBody('s', ts, body.toString('utf8')));
  });
});

describe('buildSignatureHeader', () => {
  it('has one entry for one secret and two joined by a comma for two', () => {
    const a = signBody('new', ts, '{}');
    const b = signBody('old', ts, '{}');
    expect(buildSignatureHeader(['new'], ts, '{}')).toBe(`v1=${a}`);
    expect(buildSignatureHeader(['new', 'old'], ts, '{}')).toBe(`v1=${a},v1=${b}`);
  });
});

describe('verifySignature', () => {
  const body = '{"a":1}';
  const good = signBody('s', ts, body);
  const other = signBody('other', ts, body);

  it('accepts a valid single entry', () => {
    expect(verifySignature(`v1=${good}`, 's', ts, body, ts)).toBe(true);
  });

  it('accepts the second entry and tolerates whitespace', () => {
    expect(verifySignature(`v1=${other},v1=${good}`, 's', ts, body, ts)).toBe(true);
    expect(verifySignature(` v1=${other} , v1=${good} `, 's', ts, body, ts)).toBe(true);
  });

  it('accepts a Buffer body and upper-case hex', () => {
    expect(verifySignature(`v1=${good.toUpperCase()}`, 's', ts, Buffer.from(body), ts)).toBe(true);
  });

  it('rejects a wrong secret, wrong body or wrong ts', () => {
    expect(verifySignature(`v1=${other}`, 's', ts, body, ts)).toBe(false);
    expect(verifySignature(`v1=${good}`, 's', ts, '{"a":2}', ts)).toBe(false);
    expect(verifySignature(`v1=${good}`, 's', ts + 1, body, ts)).toBe(false);
  });

  it('enforces the timestamp tolerance (300 s by default, either direction)', () => {
    expect(verifySignature(`v1=${good}`, 's', ts, body, ts + 300)).toBe(true);
    expect(verifySignature(`v1=${good}`, 's', ts, body, ts + 301)).toBe(false);
    expect(verifySignature(`v1=${good}`, 's', ts, body, ts - 301)).toBe(false);
    expect(verifySignature(`v1=${good}`, 's', ts, body, ts + 301, 400)).toBe(true);
  });

  it('rejects a non-finite ts or now without throwing', () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      expect(verifySignature(`v1=${good}`, 's', bad, body, ts)).toBe(false);
      expect(verifySignature(`v1=${good}`, 's', ts, body, bad)).toBe(false);
    }
  });

  it('rejects wrong-length, odd-length and non-hex entries without throwing', () => {
    const headers = [
      '',
      ',',
      'v1=',
      'v1',
      'v1=abc',
      `v1=${good.slice(0, -1)}`,
      `v1=${good}00`,
      `v1=${'zz'.repeat(32)}`,
      `v1=${good.slice(0, 62)}zz`,
      '=',
      '===',
      'v1=,v1=,,',
    ];
    for (const h of headers) {
      expect(() => verifySignature(h, 's', ts, body, ts)).not.toThrow();
      expect(verifySignature(h, 's', ts, body, ts)).toBe(false);
    }
  });

  it('skips malformed entries and still accepts a later valid one', () => {
    expect(verifySignature(`v1=abc,v1=${good}`, 's', ts, body, ts)).toBe(true);
  });

  it('ignores entries with unknown versions', () => {
    expect(verifySignature(`v2=${good}`, 's', ts, body, ts)).toBe(false);
    expect(verifySignature(`v2=${good},v1=${good}`, 's', ts, body, ts)).toBe(true);
  });
});
