import {
  percentile,
  parseDuration,
  KillScheduler,
  countDuplicates,
  completedWithoutAck,
  formatSummary,
  evaluate,
  parseSlotDrift,
  Summary,
} from '../../../scripts/chaosLib';

const good: Summary = {
  requestedJobs: 10, completedWithoutAck: 0, killIntervalMs: 5000, lostExecutions: 2, retriedJobs: 4,
  slotDriftMissing: false, allowNoReaps: false,
  total: 10, completed: 9, deadLettered: 1, lost: 0, nonTerminal: 0, workersKilled: 6, duplicateDeliveries: 2,
  totalAttempts: 15, latenciesMs: [1000, 2000, 3000, 4000, 10000], runningCountViolations: 0, slotDrift: 0,
  elapsedMs: 42000, settleMs: 1500, timedOut: false,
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
    ['jobs still not terminal at the cap', { timedOut: true, nonTerminal: 1, completed: 8 }],
    ['running_count', { runningCountViolations: 1 }],
    ['slot drift', { slotDrift: 2 }],
    ['short batch', { requestedJobs: 11 }],
    ['zero jobs requested', { requestedJobs: 0, total: 0, completed: 0, deadLettered: 0 }],
    ['completed without a receiver ack', { completedWithoutAck: 1 }],
    ['missing slot drift metric', { slotDriftMissing: true }],
    ['no kills in a long run', { workersKilled: 0, elapsedMs: 42000 }],
    ['no reaps after many kills', { lostExecutions: 0 }],
  ])('fails on %s', (_n, patch) => {
    expect(evaluate({ ...good, ...patch }).some((a) => !a.ok)).toBe(true);
    expect(formatSummary({ ...good, ...patch })).toContain('FAIL');
  });
  it('does not require kills in a run shorter than one interval, nor reaps with few kills or --allow-no-reaps', () => {
    expect(evaluate({ ...good, workersKilled: 0, elapsedMs: 3000 }).every((a) => a.ok)).toBe(true);
    expect(evaluate({ ...good, workersKilled: 5, lostExecutions: 0 }).every((a) => a.ok)).toBe(true);
    expect(evaluate({ ...good, lostExecutions: 0, allowNoReaps: true }).every((a) => a.ok)).toBe(true);
    expect(evaluate({ ...good, killIntervalMs: 0, workersKilled: 0 }).every((a) => a.ok)).toBe(true);
  });
  it('a run that hit the cap but ended with every job terminal does not fail on the cap itself', () => {
    const r = evaluate({ ...good, timedOut: true });
    expect(r.every((a) => a.ok)).toBe(true);
  });
  it('counts completed jobs the receiver never acked', () => {
    expect(completedWithoutAck(['a', 'b', 'c'], new Map([['a', 1], ['c', 2]]))).toBe(1);
    expect(completedWithoutAck([], new Map())).toBe(0);
  });
  it('reports a missing slot drift metric as null, not 0', () => {
    expect(parseSlotDrift('relay_jobs{} 5\n')).toBeNull();
    expect(parseSlotDrift('relay_slot_drift{queue="a"} 0\n')).toBe(0);
  });
  it('sums slot drift samples by absolute value', () => {
    const text = '# HELP relay_slot_drift x\nrelay_slot_drift{queue="a"} 0\nrelay_slot_drift{queue="b"} -2\nrelay_slot_drift 1\nrelay_jobs{} 5\n';
    expect(parseSlotDrift(text)).toBe(3);
  });
});
