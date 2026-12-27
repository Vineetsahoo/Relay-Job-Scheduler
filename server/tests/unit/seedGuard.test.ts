import { seedRefusal } from '../../src/seedGuard';

describe('seedRefusal', () => {
  it('refuses in production without RELAY_ALLOW_SEED=1', () => {
    expect(seedRefusal({ NODE_ENV: 'production' })).toMatch(/Refusing to seed/);
    expect(seedRefusal({ NODE_ENV: 'production', RELAY_ALLOW_SEED: 'true' })).not.toBeNull();
  });
  it('allows production with the explicit override, and any other environment', () => {
    expect(seedRefusal({ NODE_ENV: 'production', RELAY_ALLOW_SEED: '1' })).toBeNull();
    expect(seedRefusal({ NODE_ENV: 'development' })).toBeNull();
    expect(seedRefusal({})).toBeNull();
  });
});
