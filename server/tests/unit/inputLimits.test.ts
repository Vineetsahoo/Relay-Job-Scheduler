import { Db } from 'mongodb';
import { ZodError, z } from 'zod';
import { ApiError, assertBatchSize, errorHandler, MAX_BATCH_JOBS, MAX_ERROR_DETAILS } from '../../src/middleware/errors';
import { assertTemplateCapacity, buildScheduleDoc, MAX_ACTIVE_TEMPLATES_PER_QUEUE } from '../../src/core/schedules';
import { materializeDue } from '../../src/core/cron';

describe('assertBatchSize', () => {
  it('rejects more than 1000 jobs with a 400 before validation, accepts the limit and non-arrays', () => {
    expect(() => assertBatchSize({ jobs: new Array(MAX_BATCH_JOBS + 1).fill({}) })).toThrow(ApiError);
    try {
      assertBatchSize({ jobs: new Array(1001).fill(1) });
    } catch (e) {
      expect((e as ApiError).status).toBe(400);
    }
    expect(() => assertBatchSize({ jobs: new Array(MAX_BATCH_JOBS).fill({}) })).not.toThrow();
    expect(() => assertBatchSize({ jobs: 'x' })).not.toThrow();
    expect(() => assertBatchSize(undefined)).not.toThrow();
  });
});

describe('errorHandler details cap', () => {
  it('returns at most 20 validation details', () => {
    const r = z.array(z.number()).safeParse(new Array(500).fill('x'));
    expect(r.success).toBe(false);
    let body: any;
    const res: any = { status: () => res, json: (b: unknown) => { body = b; return res; } };
    errorHandler((r as { error: ZodError }).error, {} as any, res, () => undefined);
    expect(body.details).toHaveLength(MAX_ERROR_DETAILS);
  });
});

describe('schedule limits', () => {
  const base = { queueId: 'q', name: 'n', type: 'noop', payload: {} };
  it('rejects an over-long cron expression or timezone with a 400', () => {
    expect(() => buildScheduleDoc({ ...base, cron: '* '.repeat(100), timezone: 'UTC' })).toThrow(/exceeds 128/);
    expect(() => buildScheduleDoc({ ...base, cron: '* * * * *', timezone: 'Z'.repeat(65) })).toThrow(/exceeds 64/);
    expect(buildScheduleDoc({ ...base, cron: '* * * * *', timezone: 'UTC' }).is_active).toBe(true);
  });

  const countDb = (n: number) => ({ collection: () => ({ countDocuments: async () => n }) }) as unknown as Db;
  it('caps active templates per queue with a 409', async () => {
    await expect(assertTemplateCapacity(countDb(MAX_ACTIVE_TEMPLATES_PER_QUEUE - 1), 'q')).resolves.toBeUndefined();
    await expect(assertTemplateCapacity(countDb(MAX_ACTIVE_TEMPLATES_PER_QUEUE), 'q')).rejects.toMatchObject({ status: 409 });
  });

  it('materializeDue first deactivates stored templates with an over-long cron expression', async () => {
    const calls: unknown[][] = [];
    const db = {
      collection: () => ({
        updateMany: async (...a: unknown[]) => { calls.push(a); return {}; },
        find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) }),
      }),
    } as unknown as Db;
    await materializeDue(db, new Date());
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0])).toContain('$strLenCP');
    expect((calls[0][1] as any).$set).toEqual({ is_active: false });
  });
});

describe('errorHandler body-parser errors', () => {
  const run = (err: unknown) => {
    let status = 0;
    let body: any;
    const res: any = { status: (c: number) => { status = c; return res; }, json: (b: unknown) => { body = b; return res; } };
    errorHandler(err, {} as any, res, () => undefined);
    return { status, body };
  };
  it('answers 415 JSON for an unsupported Content-Encoding instead of a 500', () => {
    expect(run({ type: 'encoding.unsupported', status: 415 })).toEqual({ status: 415, body: { error: 'Content-Encoding not supported' } });
  });
});
