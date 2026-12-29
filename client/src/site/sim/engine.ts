/**
 * The hero race: a small model of Relay's crash recovery, with no drawing in it.
 *
 * Workers carry batons (jobs) from the queue (x = 0) to your endpoint (x = 1). Kill one and its
 * baton stays where it fell, under a lease that still belongs to the dead worker. When the lease
 * runs out the reaper puts the baton back at the front of the queue, and the next claim gets a
 * higher fence. The real rule is the same; only the clock is shortened (LEASE_SECONDS here, the
 * job timeout plus 30 s in Relay).
 *
 * `lost` is not a constant: it is every job created minus every job that can be accounted for.
 */

export const LEASE_SECONDS = 2.4;
export const RESPAWN_SECONDS = 2.8;
const QUEUE_TARGET = 6;

export interface Job {
  id: number;
  fence: number;
}

export interface Runner {
  name: string;
  x: number;
  speed: number;
  phase: 'idle' | 'running' | 'returning' | 'dead';
  job: Job | null;
  timer: number;
}

export interface Dropped {
  job: Job;
  lane: number;
  x: number;
  lease: number;
}

export interface Race {
  runners: Runner[];
  queue: Job[];
  dropped: Dropped[];
  created: number;
  delivered: number;
  killed: number;
  recovered: number;
  /** The last thing that happened, in words. */
  event: string;
  /** Goes up whenever something other than a position changes. */
  version: number;
}

const FIRST_JOB = 4471;

function addJob(r: Race): void {
  r.queue.push({ id: FIRST_JOB + r.created, fence: 0 });
  r.created += 1;
}

export function createRace(names: string[]): Race {
  const race: Race = {
    runners: names.map((name, i) => ({ name, x: 0, speed: 0.2 + 0.035 * ((i * 2) % 3), phase: 'idle', job: null, timer: 0.25 * i })),
    queue: [],
    dropped: [],
    created: 0,
    delivered: 0,
    killed: 0,
    recovered: 0,
    event: 'Workers are on the track.',
    version: 0,
  };
  for (let i = 0; i < QUEUE_TARGET; i++) addJob(race);
  return race;
}

export function lost(r: Race): number {
  const carried = r.runners.filter((w) => w.job).length;
  return r.created - r.delivered - r.queue.length - r.dropped.length - carried;
}

export function kill(r: Race, lane: number): boolean {
  const w = r.runners[lane];
  if (!w || w.phase === 'dead') return false;
  if (w.job) {
    r.dropped.push({ job: w.job, lane, x: w.x, lease: LEASE_SECONDS });
    r.event = `${w.name} was killed holding job ${w.job.id}. Its lease is running out.`;
  } else {
    r.event = `${w.name} was killed. It was not holding a job.`;
  }
  w.job = null;
  w.phase = 'dead';
  w.timer = RESPAWN_SECONDS;
  r.killed += 1;
  r.version += 1;
  return true;
}

/** Advances the race. Long gaps (a hidden tab) are cut to a tenth of a second. */
export function tick(r: Race, seconds: number): void {
  const dt = Math.min(Math.max(seconds, 0), 0.1);

  for (const d of [...r.dropped]) {
    d.lease -= dt;
    if (d.lease > 0) continue;
    r.dropped.splice(r.dropped.indexOf(d), 1);
    r.queue.unshift(d.job);
    r.recovered += 1;
    r.event = `The reaper put job ${d.job.id} back in the queue.`;
    r.version += 1;
  }

  for (const w of r.runners) {
    if (w.phase === 'dead') {
      w.timer -= dt;
      if (w.timer <= 0) {
        w.phase = 'idle';
        w.x = 0;
        w.timer = 0;
        r.version += 1;
      }
    } else if (w.phase === 'idle') {
      w.timer -= dt;
      const job = w.timer <= 0 ? r.queue.shift() : undefined;
      if (job) {
        job.fence += 1;
        w.job = job;
        w.phase = 'running';
        if (job.fence > 1) r.event = `${w.name} claimed job ${job.id} again, now with fence ${job.fence}.`;
        r.version += 1;
      }
    } else if (w.phase === 'running') {
      w.x = Math.min(1, w.x + w.speed * dt);
      if (w.x >= 1 && w.job) {
        r.delivered += 1;
        r.event = w.job.fence > 1 ? `Job ${w.job.id} was delivered on attempt ${w.job.fence}.` : `Job ${w.job.id} was delivered.`;
        w.job = null;
        w.phase = 'returning';
        r.version += 1;
      }
    } else {
      w.x = Math.max(0, w.x - w.speed * 2.6 * dt);
      if (w.x <= 0) {
        w.phase = 'idle';
        w.timer = 0.15;
        r.version += 1;
      }
    }
  }

  while (r.queue.length < QUEUE_TARGET) addJob(r);
}
