import {
  percentile,
  parseDuration,
  KillScheduler,
  countDuplicates,
  formatSummary,
  evaluate,
  parseSlotDrift,
  Summary,
} from '../../../scripts/chaosLib';

const good: Summary = {
  total: 10, completed: 9, deadLettered: 1, lost: 0, nonTerminal: 0, workersKilled: 3, duplicateDeliveries: 2,
  totalAttempts: 15, latenciesMs: [1000, 2000, 3000, 4000, 10000], runningCountViolations: 0, slotDrift: 0,
  elapsedMs: 42000, timedOut: false,
};

describe('percentile', () => {
  it('uses nearest rank', () => {
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
    expect(percentile([5, 1, 3], 0)).toBe(1);
    expect(percentile([7], 99)).toBe(7);
    expect(percentile([], 50)).toBeNaN();
  });
});

describe('parseDuration', () => {
  it('parses units and rejects junk', () => {
    expect(parseDuration('5s')).toBe(5000);
    expect(parseDuration('250ms')).toBe(250);
    expect(parseDuration('2m')).toBe(120000);
    expect(parseDuration('3')).toBe(3000);
    expect(() => parseDuration('abc')).toThrow();
    expect(() => parseDuration('0s')).toThrow();
  });
});

describe('KillScheduler', () => {
  it('fires once per interval, picks a live slot, and does not burst after a stall', () => {
    const k = new KillScheduler(5000, 0, () => 0.99);
    expect(k.tick(4999, 3)).toBeNull();
    expect(k.tick(5000, 3)).toBe(2);
    expect(k.tick(5001, 3)).toBeNull();
    expect(k.tick(60000, 3)).toBe(2); // one kill after a long stall, not eleven
    expect(k.tick(60001, 3)).toBeNull();
  });
  it('skips (but reschedules) when nothing is alive and never returns an out-of-range index', () => {
    const k = new KillScheduler(1000, 0, () => 1);
    expect(k.tick(1000, 0)).toBeNull();
    expect(k.tick(2000, 2)).toBe(1);
  });
});

describe('summary', () => {
  it('counts jobs acknowledged more than once', () => {
    expect(countDuplicates(new Map([['a', 1], ['b', 2], ['c', 3]]))).toBe(2);
  });
  it('passes all four assertions for a clean run and prints the table', () => {
    expect(evaluate(good).every((a) => a.ok)).toBe(true);
    const out = formatSummary(good);
    expect(out).toContain('workers killed');
    expect(out).toContain('p50');
    expect(out).toContain('3.00 s');
    expect(out).not.toContain('FAIL');
  });
  it.each([
    ['lost job', { lost: 1 }],
    ['stuck job', { nonTerminal: 1, completed: 8 }],
    ['timeout', { timedOut: true }],
    ['running_count', { runningCountViolations: 1 }],
    ['slot drift', { slotDrift: 2 }],
  ])('fails on %s', (_n, patch) => {
    expect(evaluate({ ...good, ...patch }).some((a) => !a.ok)).toBe(true);
    expect(formatSummary({ ...good, ...patch })).toContain('FAIL');
  });
  it('sums slot drift samples by absolute value', () => {
    const text = '# HELP relay_slot_drift x\nrelay_slot_drift{queue="a"} 0\nrelay_slot_drift{queue="b"} -2\nrelay_slot_drift 1\nrelay_jobs{} 5\n';
    expect(parseSlotDrift(text)).toBe(3);
  });
});
