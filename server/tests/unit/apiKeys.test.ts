import { createHash } from 'crypto';
import {
  generateApiKey,
  hashApiKey,
  generateSigningSecret,
  getSigningSecrets,
  SigningSecretError,
} from '../../src/security/apiKeys';
import { encryptString } from '../../src/security/crypto';

describe('generateApiKey', () => {
  it('has the rk_live_ + 43 base62 format, a 12 char prefix and a sha256 hash', () => {
    const { key, hash, prefix } = generateApiKey();
    expect(key).toMatch(/^rk_live_[0-9A-Za-z]{43}$/);
    expect(prefix).toBe(key.slice(0, 12));
    expect(prefix).toHaveLength(12);
    expect(hash).toBe(createHash('sha256').update(key).digest('hex'));
    expect(hashApiKey(key)).toBe(hash);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('never repeats', () => {
    const keys = new Set(Array.from({ length: 200 }, () => generateApiKey().key));
    expect(keys.size).toBe(200);
  });
});

describe('generateSigningSecret', () => {
  it('is long, prefixed and random', () => {
    const a = generateSigningSecret();
    expect(a).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(generateSigningSecret()).not.toBe(a);
  });
});

describe('getSigningSecrets', () => {
  const now = new Date('2026-01-02T00:00:00Z');
  const dbWith = (doc: any) => ({ collection: () => ({ findOne: async () => doc }) }) as any;

  it('returns the current secret, then the previous one while it has not expired', async () => {
    const doc = {
      signing_secret: encryptString('new'),
      signing_secret_prev: encryptString('old'),
      signing_secret_prev_expires_at: new Date('2026-01-02T12:00:00Z'),
    };
    expect(await getSigningSecrets(dbWith(doc), 'p', now)).toEqual(['new', 'old']);
  });

  it('drops an expired previous secret', async () => {
    const doc = {
      signing_secret: encryptString('new'),
      signing_secret_prev: encryptString('old'),
      signing_secret_prev_expires_at: new Date('2026-01-02T00:00:00Z'), // exactly now: expired
    };
    expect(await getSigningSecrets(dbWith(doc), 'p', now)).toEqual(['new']);
  });

  it('ignores a previous secret that has no expiry (never trusted forever)', async () => {
    const doc = { signing_secret: encryptString('new'), signing_secret_prev: encryptString('old') };
    expect(await getSigningSecrets(dbWith(doc), 'p', now)).toEqual(['new']);
  });

  it('returns [] for a project with none, a null field or no project', async () => {
    expect(await getSigningSecrets(dbWith({}), 'p', now)).toEqual([]);
    expect(await getSigningSecrets(dbWith({ signing_secret: null }), 'p', now)).toEqual([]);
    expect(await getSigningSecrets(dbWith(null), 'p', now)).toEqual([]);
  });

  it('throws SigningSecretError, without echoing the blob, when a secret cannot be decrypted', async () => {
    const err: any = await getSigningSecrets(dbWith({ signing_secret: 'v1:AAAA:AAAA:SECRETBLOB' }), 'p', now).catch((e) => e);
    expect(err).toBeInstanceOf(SigningSecretError);
    expect(err.message).not.toContain('SECRETBLOB');
  });
});
