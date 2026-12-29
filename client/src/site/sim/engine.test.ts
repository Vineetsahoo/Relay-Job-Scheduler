import { describe, expect, it } from 'vitest';
import { createRace, kill, lost, tick, LEASE_SECONDS } from './engine';

const run = (race: ReturnType<typeof createRace>, seconds: number) => {
  for (let t = 0; t < seconds; t += 0.05) tick(race, 0.05);
};

describe('the hero race', () => {
  it('delivers jobs', () => {
    const r = createRace(['A', 'B', 'C']);
    run(r, 20);
    expect(r.delivered).toBeGreaterThan(5);
    expect(lost(r)).toBe(0);
  });

  it('a killed worker drops its job; the lease runs out; the next claim has a higher fence', () => {
    const r = createRace(['A']);
    run(r, 2);
    const job = r.runners[0].job!;
    expect(kill(r, 0)).toBe(true);
    expect(kill(r, 0)).toBe(false); // already dead
    expect(r.dropped[0].job).toBe(job);
    run(r, LEASE_SECONDS + 0.1);
    expect(r.queue[0]).toBe(job);
    run(r, 1);
    expect(r.runners[0].job).toBe(job);
    expect(job.fence).toBe(2);
    run(r, 6);
    expect(r.delivered).toBeGreaterThan(0);
  });

  it('never loses a job, however often workers are killed', () => {
    const r = createRace(['A', 'B', 'C', 'D']);
    let seed = 7;
    for (let i = 0; i < 20_000; i++) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      if (seed % 40 === 0) kill(r, seed % 4);
      tick(r, 0.03);
      expect(lost(r)).toBe(0);
    }
    expect(r.killed).toBeGreaterThan(50);
    expect(r.recovered).toBeGreaterThan(10);
  });
});
