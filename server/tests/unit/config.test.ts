import { loadConfig, ConfigError } from '../../src/config';

const GOOD_KEY = Buffer.alloc(32, 7).toString('base64');
const GOOD_JWT = 'j'.repeat(32);
const valid = { JWT_SECRET: GOOD_JWT, RELAY_ENCRYPTION_KEY: GOOD_KEY } as NodeJS.ProcessEnv;

describe('loadConfig', () => {
  it('names every missing required variable', () => {
    expect(() => loadConfig({} as NodeJS.ProcessEnv)).toThrow(ConfigError);
    try {
      loadConfig({} as NodeJS.ProcessEnv);
    } catch (e) {
      expect((e as Error).message).toContain('JWT_SECRET');
      expect((e as Error).message).toContain('RELAY_ENCRYPTION_KEY');
    }
  });

  it('rejects a 31-byte JWT_SECRET', () => {
    expect(() => loadConfig({ ...valid, JWT_SECRET: 'x'.repeat(31) })).toThrow(
      'JWT_SECRET must be at least 32 bytes'
    );
  });

  it('rejects an encryption key that is not 32 bytes', () => {
    const k = Buffer.alloc(16).toString('base64');
    expect(() => loadConfig({ ...valid, RELAY_ENCRYPTION_KEY: k })).toThrow(/RELAY_ENCRYPTION_KEY/);
  });

  it('parses a valid env and trims allowed hosts', () => {
    const c = loadConfig({ ...valid, RELAY_ALLOWED_HOSTS: ' a.com , b.com,, ' });
    expect(c.allowedHosts).toEqual(['a.com', 'b.com']);
    expect(c.jwtSecret).toBe(GOOD_JWT);
    expect(c.encryptionKey.length).toBe(32);
  });

  it('applies documented defaults', () => {
    const c = loadConfig(valid);
    expect(c.allowedHosts).toEqual([]);
    expect(c.allowPrivateTargets).toBe(false);
    expect(c.dashboardOrigin).toBe('http://localhost:5173');
    expect(c.metricsToken).toBe('');
    expect(c.workerMetricsPort).toBe(9464);
    expect(c.allowRegistration).toBe('true');
    expect(c.v1RateLimitPerSec).toBe(50);
  });

  it('rejects an invalid ALLOW_REGISTRATION value', () => {
    expect(() => loadConfig({ ...valid, ALLOW_REGISTRATION: 'maybe' })).toThrow(/ALLOW_REGISTRATION/);
  });

  it('returns deterministic test secrets when NODE_ENV=test', () => {
    const a = loadConfig({ NODE_ENV: 'test' } as NodeJS.ProcessEnv);
    const b = loadConfig({ NODE_ENV: 'test' } as NodeJS.ProcessEnv);
    expect(a.jwtSecret.length).toBeGreaterThanOrEqual(32);
    expect(a.encryptionKey.length).toBe(32);
    expect(a.jwtSecret).toBe(b.jwtSecret);
    expect(a.encryptionKey.equals(b.encryptionKey)).toBe(true);
  });

  it('TRUST_PROXY defaults to off and accepts true or a hop count', () => {
    expect(loadConfig(valid).trustProxy).toBe(false);
    expect(loadConfig({ ...valid, TRUST_PROXY: 'false' }).trustProxy).toBe(false);
    expect(loadConfig({ ...valid, TRUST_PROXY: 'true' }).trustProxy).toBe(true);
    expect(loadConfig({ ...valid, TRUST_PROXY: '1' }).trustProxy).toBe(1);
    expect(loadConfig({ ...valid, TRUST_PROXY: '0' }).trustProxy).toBe(false);
    expect(() => loadConfig({ ...valid, TRUST_PROXY: 'yes' })).toThrow(/TRUST_PROXY/);
    expect(() => loadConfig({ ...valid, TRUST_PROXY: '-1' })).toThrow(/TRUST_PROXY/);
  });
});
