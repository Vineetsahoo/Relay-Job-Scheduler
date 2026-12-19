import { createDbClock } from '../../src/middleware/rateLimit';

/** A fake db whose `hello` answers with a chosen server time, or fails. */
function fakeDb(serverTime: () => number, fail = () => false) {
  const calls: number[] = [];
  const db = {
    command: async () => {
      calls.push(1);
      if (fail()) throw new Error('down');
      return { localTime: new Date(serverTime()) };
    },
  };
  return { db: db as any, calls };
}

describe('createDbClock', () => {
  it('applies the measured offset (server 5 s ahead) and reuses it for 30 s', async () => {
    let local = 1_000_000;
    const { db, calls } = fakeDb(() => local + 5_000);
    const clock = createDbClock(() => local);
    expect(await clock.nowMs(db)).toBe(local + 5_000);
    local += 10_000;
    expect(await clock.nowMs(db)).toBe(local + 5_000);
    expect(calls).toHaveLength(1);
    local += 21_000; // past the 30 s refresh
    expect(await clock.nowMs(db)).toBe(local + 5_000);
    expect(calls).toHaveLength(2);
  });

  it('assumes the server stamped the middle of the round trip', async () => {
    let local = 0;
    const db = {
      command: async () => {
        local += 100; // 100 ms round trip
        return { localTime: new Date(1_000_050) }; // server time at the middle: local 50 -> 1_000_050
      },
    } as any;
    const clock = createDbClock(() => local);
    // offset = 1_000_050 - 50 = 1_000_000
    expect(await clock.nowMs(db)).toBe(100 + 1_000_000);
  });

  it('falls back to the last offset (0 at first) when hello fails, and retries after 5 s', async () => {
    let local = 1_000;
    let down = true;
    const { db, calls } = fakeDb(() => local + 7_000, () => down);
    const clock = createDbClock(() => local);
    expect(await clock.nowMs(db)).toBe(local);
    local += 1_000;
    await clock.nowMs(db);
    expect(calls).toHaveLength(1); // not hammering a failing db
    down = false;
    local += 5_000;
    expect(await clock.nowMs(db)).toBe(local + 7_000);
    expect(calls).toHaveLength(2);
  });
});
