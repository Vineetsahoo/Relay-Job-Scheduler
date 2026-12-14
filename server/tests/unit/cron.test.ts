import { nextTick, catchUpNext, validateCron } from '../../src/core/cron';

describe('validateCron', () => {
  it('accepts a normal expression and defaults to UTC', () => {
    expect(validateCron('*/5 * * * *')).toEqual({ ok: true });
    expect(validateCron('0 9 * * 1', 'America/New_York')).toEqual({ ok: true });
  });

  it('rejects an expression that never fires (Feb 30)', () => {
    const r = validateCron('0 0 30 2 *');
    expect(r.ok).toBe(false);
  });

  it('accepts a leap-day schedule but still rejects Feb 30', () => {
    expect(validateCron('0 0 29 2 *')).toEqual({ ok: true });
    expect(validateCron('0 0 30 2 *').ok).toBe(false);
  });

  it('rejects garbage expressions', () => {
    const r = validateCron('not a cron');
    expect(r).toEqual({ ok: false, error: 'Invalid cron expression: not a cron' });
  });

  it('rejects an unknown timezone', () => {
    const r = validateCron('* * * * *', 'Mars/Olympus');
    expect(r).toEqual({ ok: false, error: 'Invalid timezone: Mars/Olympus' });
  });
});

describe('nextTick', () => {
  it('returns the first tick strictly after `after`', () => {
    const after = new Date('2026-01-01T10:00:00Z');
    expect(nextTick('0 10 * * *', 'UTC', after).toISOString()).toBe('2026-01-02T10:00:00.000Z');
    expect(nextTick('0 * * * *', 'UTC', after).toISOString()).toBe('2026-01-01T11:00:00.000Z');
  });

  it('honours the timezone', () => {
    const after = new Date('2026-01-15T00:00:00Z');
    // 09:00 in New York (EST, UTC-5) is 14:00Z.
    expect(nextTick('0 9 * * *', 'America/New_York', after).toISOString()).toBe('2026-01-15T14:00:00.000Z');
  });

  it('gives one tick per day across the spring-forward gap (2026-03-08)', () => {
    const ticks: Date[] = [];
    let cur = new Date('2026-03-06T12:00:00Z');
    for (let i = 0; i < 5; i++) {
      cur = nextTick('30 2 * * *', 'America/New_York', cur);
      ticks.push(cur);
    }
    for (let i = 1; i < ticks.length; i++) expect(ticks[i].getTime()).toBeGreaterThan(ticks[i - 1].getTime());
    const days = new Set(ticks.map((d) => d.toISOString().slice(0, 10)));
    expect(days.size).toBe(ticks.length);
  });

  it('gives exactly one 1:30 local tick across the fall-back repeat (2026-11-01)', () => {
    // 1:30 local happens twice on 2026-11-01 (05:30Z EDT and 06:30Z EST).
    const ticks: Date[] = [];
    let cur = new Date('2026-10-30T12:00:00Z');
    for (let i = 0; i < 5; i++) {
      cur = nextTick('30 1 * * *', 'America/New_York', cur);
      ticks.push(cur);
    }
    for (let i = 1; i < ticks.length; i++) expect(ticks[i].getTime()).toBeGreaterThan(ticks[i - 1].getTime());
    const onNov1 = ticks.filter(
      (d) => d.getTime() >= Date.parse('2026-11-01T04:00:00Z') && d.getTime() < Date.parse('2026-11-02T05:00:00Z'),
    );
    expect(onNov1).toHaveLength(1);
  });
});

describe('catchUpNext', () => {
  it('skips missed ticks: first tick strictly after now', () => {
    const from = new Date('2026-01-01T00:00:00Z');
    const now = new Date('2026-01-01T00:10:30Z');
    expect(catchUpNext('* * * * *', 'UTC', from, now).toISOString()).toBe('2026-01-01T00:11:00.000Z');
  });

  it('never returns a tick at or before `from` when now is earlier', () => {
    const from = new Date('2026-01-01T00:05:00Z');
    const now = new Date('2026-01-01T00:00:00Z');
    expect(catchUpNext('* * * * *', 'UTC', from, now).toISOString()).toBe('2026-01-01T00:06:00.000Z');
  });

  it('fall-back: after the first 1:30 fired, skips the repeated 1:30 (2026-11-01)', () => {
    const from = new Date('2026-11-01T05:30:00Z'); // 1:30 EDT
    const now = new Date('2026-11-01T06:10:00Z');
    expect(catchUpNext('30 1 * * *', 'America/New_York', from, now).toISOString()).toBe('2026-11-02T06:30:00.000Z');
  });
});

describe('nextTick through the fall-back repeat', () => {
  it('an every-15-minutes expression still ticks through the repeated hour', () => {
    const ticks: string[] = [];
    let cur = new Date('2026-11-01T05:00:00Z');
    for (let i = 0; i < 8; i++) {
      cur = nextTick('*/15 * * * *', 'America/New_York', cur);
      ticks.push(cur.toISOString());
    }
    expect(ticks).toEqual([
      '2026-11-01T05:15:00.000Z',
      '2026-11-01T05:30:00.000Z',
      '2026-11-01T05:45:00.000Z',
      '2026-11-01T06:00:00.000Z',
      '2026-11-01T06:15:00.000Z',
      '2026-11-01T06:30:00.000Z',
      '2026-11-01T06:45:00.000Z',
      '2026-11-01T07:00:00.000Z',
    ]);
  });

  it.each([['0 * * * *'], ['30 * * * *']])('%s keeps real-time ticks through the repeated hour', (expr) => {
    const minute = expr.startsWith('0') ? '00' : '30';
    const ticks: string[] = [];
    let cur = new Date('2026-11-01T03:59:00Z');
    for (let i = 0; i < 4; i++) {
      cur = nextTick(expr, 'America/New_York', cur);
      ticks.push(cur.toISOString());
    }
    expect(ticks).toEqual([
      `2026-11-01T04:${minute}:00.000Z`,
      `2026-11-01T05:${minute}:00.000Z`,
      `2026-11-01T06:${minute}:00.000Z`,
      `2026-11-01T07:${minute}:00.000Z`,
    ]);
  });
});
