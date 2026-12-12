import { buildJobDoc, resolveTimeoutMs, resolveJobTimeoutMs, DEFAULT_RETRY } from '../../src/core/jobDoc';
import { RetrySnapshot } from '../../src/types';

const baseInput = () => ({
  queueId: 'q1',
  type: 'noop',
  payload: { a: 1 },
  priority: 2,
  runAt: new Date(),
  retry: { ...DEFAULT_RETRY },
  timeoutMs: 300000,
});

describe('buildJobDoc', () => {
  it('is scheduled when runAt is in the future', () => {
    const doc = buildJobDoc({ ...baseInput(), runAt: new Date(Date.now() + 10_000) });
    expect(doc.status).toBe('scheduled');
  });

  it('is queued when runAt is now or past', () => {
    expect(buildJobDoc({ ...baseInput(), runAt: new Date(Date.now() - 1000) }).status).toBe('queued');
    expect(buildJobDoc(baseInput()).status).toBe('queued');
  });

  it('starts with fence 0, release_count 0 and no lease', () => {
    const doc = buildJobDoc(baseInput());
    expect(doc.fence).toBe(0);
    expect(doc.release_count).toBe(0);
    expect(doc.lease_owner).toBeNull();
    expect(doc.lease_expires_at).toBeNull();
    expect(doc.attempt_count).toBe(0);
  });

  it('copies the retry snapshot by value', () => {
    const retry: RetrySnapshot = { strategy: 'linear', base_delay_seconds: 7, max_delay_seconds: 70, max_attempts: 4 };
    const doc = buildJobDoc({ ...baseInput(), retry });
    expect(doc.retry).toEqual(retry);
    expect(doc.retry).not.toBe(retry);
    expect(doc.max_attempts).toBe(4);
  });

  it('stores timeout_ms and optional links', () => {
    const doc = buildJobDoc({ ...baseInput(), timeoutMs: 12000, scheduledJobId: 's1', batchId: 'b1', idempotencyKey: 'k' });
    expect(doc.timeout_ms).toBe(12000);
    expect(doc.scheduled_job_id).toBe('s1');
    expect(doc.batch_id).toBe('b1');
    expect(doc.idempotency_key).toBe('k');
  });
});

describe('resolveTimeoutMs', () => {
  it('defaults to 300000', () => {
    expect(resolveTimeoutMs(undefined, undefined, undefined)).toBe(300000);
  });
  it('prefers request, then payload, then queue default', () => {
    expect(resolveTimeoutMs(10, 20, 30)).toBe(10000);
    expect(resolveTimeoutMs(undefined, 20, 30)).toBe(20000);
    expect(resolveTimeoutMs(undefined, undefined, 30)).toBe(30000);
  });
  it('clamps to 1000..900000', () => {
    expect(resolveTimeoutMs(2000)).toBe(900000);
    expect(resolveTimeoutMs(0.5)).toBe(1000);
  });
});

describe('resolveTimeoutMs with invalid inputs', () => {
  it('treats non-finite-positive values as absent', () => {
    expect(resolveTimeoutMs('abc' as any, undefined, 45)).toBe(45000);
    expect(resolveTimeoutMs(0, 20, 30)).toBe(20000);
    expect(resolveTimeoutMs(-5)).toBe(300000);
    expect(resolveTimeoutMs(NaN, NaN, NaN)).toBe(300000);
    expect(resolveTimeoutMs(true as any, Infinity as any, undefined)).toBe(300000);
  });
});

describe('resolveJobTimeoutMs', () => {
  it('uses payload timeout only for http jobs', () => {
    expect(resolveJobTimeoutMs('http', { timeout_seconds: 20 }, undefined, 30)).toBe(20000);
    expect(resolveJobTimeoutMs('noop', { timeout_seconds: 20 }, undefined, 30)).toBe(30000);
  });
  it('request value wins and bad payload values fall through', () => {
    expect(resolveJobTimeoutMs('http', { timeout_seconds: 20 }, 10, 30)).toBe(10000);
    expect(resolveJobTimeoutMs('http', { timeout_seconds: 'x' }, undefined, 30)).toBe(30000);
  });
});
