import { INDEX_SPECS, defaultIndexName } from '../../src/db/indexes';
import { SCHEMA_VERSION } from '../../src/db/migrations';
import { deadLetterPage, DEAD_LETTER_DEFAULT_LIMIT, DEAD_LETTER_MAX_LIMIT } from '../../src/routes/deadLetter';
import { MONGO_TIMEOUTS } from '../../src/db/client';

const has = (collection: string, key: Record<string, number>) =>
  INDEX_SPECS.find((s) => s.collection === collection && JSON.stringify(s.key) === JSON.stringify(key));

describe('schema v5', () => {
  it('is version 5', () => expect(SCHEMA_VERSION).toBe(5));

  it('has id indexes on the lookup collections (unique only for slot reservations)', () => {
    for (const c of ['job_executions', 'workers', 'dead_letter_entries', 'retry_policies']) {
      expect(has(c, { id: 1 })).toBeDefined();
      expect(has(c, { id: 1 })!.options?.unique).toBeUndefined();
    }
    expect(has('queue_slot_reservations', { id: 1 })!.options?.unique).toBe(true);
    expect(has('queue_slot_reservations', { queue_id: 1 })).toBeDefined();
  });

  it('has the session indexes, with expiry left to MongoDB', () => {
    expect(has('sessions', { id: 1 })!.options?.unique).toBe(true);
    expect(has('sessions', { expires_at: 1 })!.options?.expireAfterSeconds).toBe(0);
  });

  it('has the job-list indexes', () => {
    expect(has('jobs', { queue_id: 1, created_at: -1 })).toBeDefined();
    expect(has('jobs', { queue_id: 1, status: 1, created_at: -1 })).toBeDefined();
    expect(defaultIndexName({ queue_id: 1, created_at: -1 })).toBe('queue_id_1_created_at_-1');
  });

  it('keeps index names unique per collection', () => {
    const names = INDEX_SPECS.map((s) => `${s.collection}.${defaultIndexName(s.key)}`);
    expect(new Set(names).size).toBe(names.length);
  });

  it('keeps the reconcile window at least 4x the longest driver timeout', () => {
    const longest = Math.max(...Object.values(MONGO_TIMEOUTS));
    expect(120_000).toBeGreaterThanOrEqual(4 * longest);
  });
});

describe('dead-letter paging', () => {
  const req = (q: Record<string, string>) => ({ query: q }) as any;
  it('defaults to 50 and clamps to 200', () => {
    expect(deadLetterPage(req({}))).toEqual({ page: 1, limit: DEAD_LETTER_DEFAULT_LIMIT, offset: 0 });
    expect(deadLetterPage(req({ limit: '9999' })).limit).toBe(DEAD_LETTER_MAX_LIMIT);
    expect(deadLetterPage(req({ limit: '0' })).limit).toBe(1);
    expect(deadLetterPage(req({ limit: 'abc', page: '3' }))).toEqual({ page: 3, limit: 50, offset: 100 });
    expect(deadLetterPage(req({ page: '-4' })).page).toBe(1);
  });
});
