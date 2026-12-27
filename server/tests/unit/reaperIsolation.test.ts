import { Db } from 'mongodb';

jest.mock('../../src/core/attempt', () => ({ finishAttempt: jest.fn() }));
import { finishAttempt } from '../../src/core/attempt';
import { reapExpiredLeases } from '../../src/core/reaper';

const finish = finishAttempt as jest.Mock;

function fakeDb(docs: Array<Record<string, unknown>>): Db {
  return {
    collection: (name: string) =>
      name === 'jobs'
        ? { find: () => ({ limit: () => ({ toArray: async () => docs }) }) }
        : { findOne: async () => null },
  } as unknown as Db;
}

describe('reapExpiredLeases isolation', () => {
  beforeEach(() => finish.mockReset());

  it('keeps reaping the other jobs when one job fails', async () => {
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    finish.mockRejectedValueOnce(new Error('boom')).mockResolvedValue('applied');
    const db = fakeDb([
      { _id: 1, id: 'bad', fence: 1, queue_id: 'q' },
      { _id: 2, id: 'good-1', fence: 1, queue_id: 'q' },
      { _id: 3, id: 'good-2', fence: 1, queue_id: 'q' },
    ]);
    expect(await reapExpiredLeases(db)).toBe(2);
    expect(finish).toHaveBeenCalledTimes(3);
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
  });
});
