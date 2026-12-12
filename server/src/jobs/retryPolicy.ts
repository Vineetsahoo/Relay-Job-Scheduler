import { RetrySnapshot } from '../types';

/**
 * Computes how many seconds to wait before the next retry attempt.
 *
 * attemptNumber is 1-indexed: the delay returned is "how long to wait after
 * attempt N fails, before attempt N+1 is eligible to run".
 *
 *  - fixed:       base_delay_seconds (no jitter)
 *  - linear:      base_delay_seconds * attemptNumber, jittered
 *  - exponential: base_delay_seconds * 2^(attemptNumber - 1), jittered
 *
 * Jitter multiplies by (0.8 + 0.4 * random()). The result is clamped to
 * max_delay_seconds, rounded to whole seconds, and is at least 1.
 */
export function computeRetryDelaySeconds(
  policy: RetrySnapshot,
  attemptNumber: number,
  random: () => number = Math.random
): number {
  if (attemptNumber < 1) {
    throw new Error('attemptNumber must be >= 1');
  }

  let delay: number;

  switch (policy.strategy) {
    case 'fixed':
      delay = policy.base_delay_seconds;
      break;
    case 'linear':
      delay = policy.base_delay_seconds * attemptNumber * (0.8 + 0.4 * random());
      break;
    case 'exponential':
      delay = policy.base_delay_seconds * Math.pow(2, attemptNumber - 1) * (0.8 + 0.4 * random());
      break;
    default:
      throw new Error(`Unknown retry strategy: ${policy.strategy}`);
  }

  return Math.max(1, Math.round(Math.min(delay, policy.max_delay_seconds)));
}

/** True once attemptCount has exhausted the policy's max attempts. */
export function hasExhaustedRetries(policy: RetrySnapshot, attemptCount: number): boolean {
  return attemptCount >= policy.max_attempts;
}
