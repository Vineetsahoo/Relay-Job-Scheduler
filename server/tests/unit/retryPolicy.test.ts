import { computeRetryDelaySeconds, hasExhaustedRetries } from '../../src/jobs/retryPolicy';
import { RetrySnapshot } from '../../src/types';

describe('computeRetryDelaySeconds', () => {
  const mid = () => 0.5; // jitter factor exactly 1.0

  const base: RetrySnapshot = {
    strategy: 'fixed',
    base_delay_seconds: 10,
    max_delay_seconds: 1000,
    max_attempts: 5,
  };

  it('fixed strategy always returns the base delay', () => {
    expect(computeRetryDelaySeconds({ ...base, strategy: 'fixed' }, 1)).toBe(10);
    expect(computeRetryDelaySeconds({ ...base, strategy: 'fixed' }, 4)).toBe(10);
  });

  it('linear strategy scales delay by attempt number', () => {
    const policy: RetrySnapshot = { ...base, strategy: 'linear' };
    expect(computeRetryDelaySeconds(policy, 1, mid)).toBe(10);
    expect(computeRetryDelaySeconds(policy, 2, mid)).toBe(20);
    expect(computeRetryDelaySeconds(policy, 3, mid)).toBe(30);
  });

  it('exponential strategy doubles delay each attempt', () => {
    const policy: RetrySnapshot = { ...base, strategy: 'exponential' };
    expect(computeRetryDelaySeconds(policy, 1, mid)).toBe(10);
    expect(computeRetryDelaySeconds(policy, 2, mid)).toBe(20);
    expect(computeRetryDelaySeconds(policy, 3, mid)).toBe(40);
    expect(computeRetryDelaySeconds(policy, 4, mid)).toBe(80);
  });

  it('clamps delay to max_delay_seconds', () => {
    const policy: RetrySnapshot = { ...base, strategy: 'exponential', max_delay_seconds: 50 };
    expect(computeRetryDelaySeconds(policy, 10, mid)).toBe(50);
  });

  it('exponential jitter spans 0.8x to 1.2x', () => {
    const policy: RetrySnapshot = { ...base, strategy: 'exponential' };
    expect(computeRetryDelaySeconds(policy, 3, () => 0)).toBe(32);
    expect(computeRetryDelaySeconds(policy, 3, () => 1)).toBe(48);
  });

  it('linear applies jitter too', () => {
    const policy: RetrySnapshot = { ...base, strategy: 'linear' };
    expect(computeRetryDelaySeconds(policy, 2, () => 0)).toBe(16);
  });

  it('fixed ignores random', () => {
    expect(computeRetryDelaySeconds(base, 2, () => 0)).toBe(10);
    expect(computeRetryDelaySeconds(base, 2, () => 1)).toBe(10);
  });

  it('never exceeds max_delay_seconds even with max jitter', () => {
    const policy: RetrySnapshot = { ...base, strategy: 'exponential', max_delay_seconds: 50 };
    expect(computeRetryDelaySeconds(policy, 10, () => 1)).toBe(50);
    expect(computeRetryDelaySeconds(policy, 3, () => 1)).toBe(48);
    expect(computeRetryDelaySeconds({ ...policy, max_delay_seconds: 40 }, 3, () => 1)).toBe(40);
  });

  it('returns at least 1 second', () => {
    expect(computeRetryDelaySeconds({ ...base, strategy: 'linear', base_delay_seconds: 0 }, 1, () => 0)).toBe(1);
  });

  it('throws on invalid attempt numbers', () => {
    expect(() => computeRetryDelaySeconds(base, 0)).toThrow();
    expect(() => computeRetryDelaySeconds(base, -1)).toThrow();
  });
});

describe('hasExhaustedRetries', () => {
  const policy: RetrySnapshot = {
    strategy: 'fixed',
    base_delay_seconds: 10,
    max_delay_seconds: 100,
    max_attempts: 3,
  };

  it('is false while attempts remain', () => {
    expect(hasExhaustedRetries(policy, 1)).toBe(false);
    expect(hasExhaustedRetries(policy, 2)).toBe(false);
  });

  it('is true once attemptCount reaches max_attempts', () => {
    expect(hasExhaustedRetries(policy, 3)).toBe(true);
    expect(hasExhaustedRetries(policy, 4)).toBe(true);
  });
});
