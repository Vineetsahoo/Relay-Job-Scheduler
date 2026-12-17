import { randomBytes } from 'crypto';
import { encryptString, decryptString } from '../../src/security/crypto';

const key = randomBytes(32);

describe('encryptString / decryptString', () => {
  it('round-trips, including empty and non-ASCII text', () => {
    for (const plain of ['hello', '', 'héllo ✓ 日本語']) {
      expect(decryptString(encryptString(plain, key), key)).toBe(plain);
    }
  });

  it('uses the v1:<iv>:<tag>:<ct> format with a fresh 12-byte IV each time', () => {
    const a = encryptString('x', key);
    const b = encryptString('x', key);
    const [v, iv, tag] = a.split(':');
    expect(a.split(':')).toHaveLength(4);
    expect(v).toBe('v1');
    expect(Buffer.from(iv, 'base64')).toHaveLength(12);
    expect(Buffer.from(tag, 'base64')).toHaveLength(16);
    expect(a).not.toBe(b);
  });

  it('round-trips with the default config key', () => {
    expect(decryptString(encryptString('secret'))).toBe('secret');
  });

  it('throws when the ciphertext is tampered with', () => {
    const [v, iv, tag, ct] = encryptString('hello world', key).split(':');
    const bytes = Buffer.from(ct, 'base64');
    bytes[0] ^= 0x01;
    expect(() => decryptString([v, iv, tag, bytes.toString('base64')].join(':'), key)).toThrow();
  });

  it('throws when the tag is tampered with', () => {
    const [v, iv, tag, ct] = encryptString('hello world', key).split(':');
    const bytes = Buffer.from(tag, 'base64');
    bytes[0] ^= 0x01;
    expect(() => decryptString([v, iv, bytes.toString('base64'), ct].join(':'), key)).toThrow();
  });

  it('throws with the wrong key', () => {
    expect(() => decryptString(encryptString('hello', key), randomBytes(32))).toThrow();
  });

  it('throws on a wrong version prefix', () => {
    const blob = encryptString('hello', key);
    expect(() => decryptString(blob.replace(/^v1/, 'v2'), key)).toThrow(/version/);
  });

  it('throws on malformed blobs and wrong IV or tag lengths', () => {
    const [v, iv, tag, ct] = encryptString('hello', key).split(':');
    const short = randomBytes(8).toString('base64');
    expect(() => decryptString('', key)).toThrow();
    expect(() => decryptString('v1:a:b', key)).toThrow();
    expect(() => decryptString([v, iv, tag, ct, 'extra'].join(':'), key)).toThrow();
    expect(() => decryptString([v, short, tag, ct].join(':'), key)).toThrow(/iv/i);
    expect(() => decryptString([v, iv, short, ct].join(':'), key)).toThrow(/tag/i);
    expect(() => decryptString([v, '!!!', tag, ct].join(':'), key)).toThrow();
  });

  it('rejects a key that is not 32 bytes', () => {
    expect(() => encryptString('x', randomBytes(16))).toThrow(/32 bytes/);
    expect(() => decryptString('v1:a:b:c', randomBytes(16))).toThrow(/32 bytes/);
  });

  it('does not put the plaintext in error messages', () => {
    const blob = encryptString('super-secret-plaintext', key);
    try {
      decryptString(blob, randomBytes(32));
      throw new Error('expected decrypt to fail');
    } catch (err) {
      expect((err as Error).message).not.toContain('super-secret-plaintext');
    }
  });
});
