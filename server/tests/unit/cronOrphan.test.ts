import { Db } from 'mongodb';
import { materializeDue } from '../../src/core/cron';

describe('materializeDue with a missing queue', () => {
  it('deactivates the template and creates nothing', async () => {
    const updates: unknown[] = [];
    const tpl = { id: 't1', queue_id: 'gone', cron_expression: '* * * * *', timezone: 'UTC', job_type: 'noop', payload: {}, next_run_at: new Date('2026-06-01T10:00:00Z') };
    const db = {
      collection: (name: string) => {
        if (name === 'scheduled_jobs') {
          return {
            find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [tpl] }) }) }),
            updateOne: async (...args: unknown[]) => { updates.push(args); return { modifiedCount: 1 }; },
            updateMany: async () => ({ modifiedCount: 0 }),
          };
        }
        if (name === 'queues') return { findOne: async () => null };
        throw new Error(`unexpected collection ${name}`);
      },
    } as unknown as Db;
    const r = await materializeDue(db, new Date('2026-06-01T10:00:30Z'));
    expect(r).toEqual({ created: 0, deduped: 0, errors: 0 });
    expect(updates).toEqual([[{ id: 't1' }, { $set: { is_active: false } }]]);
  });
});
