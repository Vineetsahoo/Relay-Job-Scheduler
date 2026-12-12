import { renewIntervalMs } from '../../src/core/lease';

describe('renewIntervalMs', () => {
  it('is capped at 5000 for long and short timeouts', () => {
    expect(renewIntervalMs({ timeout_ms: 300000 })).toBe(5000);
    expect(renewIntervalMs({ timeout_ms: 1000 })).toBe(5000);
  });
});
