/** Pure helpers of chaos.ts, split out so they are unit tested (server/tests/unit/chaosLib.test.ts). */

/** Nearest-rank percentile (p in 0..100) of a list of numbers; NaN for an empty list. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((Math.min(Math.max(p, 0), 100) / 100) * sorted.length);
  return sorted[Math.max(rank, 1) - 1];
}

/** "5s", "500ms", "2m" or a bare number of seconds -> milliseconds. Throws on anything else. */
export function parseDuration(s: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(s.trim());
  if (!m) throw new Error(`invalid duration: ${s}`);
  const n = Number(m[1]);
  const ms = m[2] === 'ms' ? n : m[2] === 'm' ? n * 60_000 : n * 1000;
  if (ms <= 0) throw new Error(`duration must be positive: ${s}`);
  return ms;
}

/**
 * Decides when to kill and which worker. Ticks are called with the current time; it fires once per
 * interval (no catch-up burst after a stall) and picks uniformly from the live slots with `random`.
 */
export class KillScheduler {
  private next: number;
  constructor(
    private readonly intervalMs: number,
    start: number,
    private readonly random: () => number = Math.random,
  ) {
    this.next = start + intervalMs;
  }
  /** The slot index to kill now, or null if it is not time yet or nothing is alive. */
  tick(now: number, liveSlots: number): number | null {
    if (now < this.next) return null;
    this.next = now + this.intervalMs;
    if (liveSlots <= 0) return null;
    return Math.min(Math.floor(this.random() * liveSlots), liveSlots - 1);
  }
}

export interface DeliveryRecord {
  /** Responses with a 2xx status per Relay-Job-Id (what the receiver acknowledged). */
  accepted: Map<string, number>;
  attempts: Map<string, number>;
}

/** Jobs acknowledged more than once: the at-least-once duplicates. */
export function countDuplicates(accepted: Map<string, number>): number {
  let n = 0;
  for (const c of accepted.values()) if (c > 1) n++;
  return n;
}

export interface Summary {
  /** Jobs the run was asked to create (--jobs) and the number the API actually acknowledged. */
  requestedJobs: number;
  total: number;
  completed: number;
  deadLettered: number;
  lost: number;
  nonTerminal: number;
  workersKilled: number;
  duplicateDeliveries: number;
  totalAttempts: number;
  latenciesMs: number[];
  runningCountViolations: number;
  slotDrift: number;
  elapsedMs: number;
  /** How long running_count and drift took to reach 0 after the last job was terminal. */
  settleMs: number;
  timedOut: boolean;
  /** `completed` in the DB although the receiver never answered 2xx for it. */
  completedWithoutAck: number;
  /** Kill interval in ms when --kill-every was given (0 = none) and the kills performed. */
  killIntervalMs: number;
  /** Executions the reaper closed as `lost`, and jobs that needed more than one attempt. */
  lostExecutions: number;
  retriedJobs: number;
  /** relay_slot_drift was absent from /metrics (or the scrape failed): the check cannot pass. */
  slotDriftMissing: boolean;
  allowNoReaps: boolean;
}

export const REAP_CHECK_MIN_KILLS = 5;

export interface Assertion {
  name: string;
  ok: boolean;
  detail: string;
}

export function evaluate(s: Summary): Assertion[] {
  const killsExpected = s.killIntervalMs > 0 && s.elapsedMs > s.killIntervalMs;
  const reapCheckApplies = s.workersKilled > REAP_CHECK_MIN_KILLS && !s.allowNoReaps;
  return [
    { name: 'job count matches --jobs', ok: s.requestedJobs >= 1 && s.total === s.requestedJobs, detail: `created ${s.total} of ${s.requestedJobs}` },
    { name: 'every job completed or dead_letter', ok: s.completed + s.deadLettered === s.total && !s.timedOut, detail: `${s.completed + s.deadLettered}/${s.total} terminal${s.timedOut ? ' (timed out)' : ''}` },
    { name: '0 jobs lost', ok: s.lost === 0 && s.nonTerminal === 0, detail: `${s.lost} missing, ${s.nonTerminal} stuck` },
    { name: 'every completed job was acked by the receiver', ok: s.completedWithoutAck === 0, detail: `${s.completedWithoutAck} completed without a 2xx at the receiver` },
    { name: 'every queue running_count === 0', ok: s.runningCountViolations === 0, detail: `${s.runningCountViolations} queue(s) non-zero` },
    { name: 'relay_slot_drift === 0', ok: !s.slotDriftMissing && s.slotDrift === 0, detail: s.slotDriftMissing ? 'metric missing from scrape' : `drift ${s.slotDrift}` },
    { name: 'workers were killed', ok: !killsExpected || s.workersKilled > 0, detail: `${s.workersKilled} kills${killsExpected ? '' : ' (run shorter than one interval, not required)'}` },
    { name: 'reaper recovered killed attempts', ok: !reapCheckApplies || s.lostExecutions > 0, detail: `${s.lostExecutions} lost executions after ${s.workersKilled} kills${s.allowNoReaps ? ' (skipped: --allow-no-reaps)' : ''}` },
  ];
}

const fmtMs = (v: number) => (Number.isNaN(v) ? 'n/a' : `${(v / 1000).toFixed(2)} s`);

export function formatSummary(s: Summary): string {
  const rows: Array<[string, string]> = [
    ['total jobs', String(s.total)],
    ['completed', String(s.completed)],
    ['dead-lettered', String(s.deadLettered)],
    ['workers killed', String(s.workersKilled)],
    ['jobs with >1 attempt', String(s.retriedJobs)],
    ['lost executions (reaped)', String(s.lostExecutions)],
    ['deliveries (all attempts)', String(s.totalAttempts)],
    ['duplicate deliveries (jobs acked >1x)', String(s.duplicateDeliveries)],
    ['create->complete p50', fmtMs(percentile(s.latenciesMs, 50))],
    ['create->complete p95', fmtMs(percentile(s.latenciesMs, 95))],
    ['settle (slot repair)', fmtMs(s.settleMs)],
    ['elapsed', fmtMs(s.elapsedMs)],
  ];
  const w = Math.max(...rows.map((r) => r[0].length));
  const lines = rows.map(([k, v]) => `| ${k.padEnd(w)} | ${v.padStart(10)} |`);
  const sep = `|${'-'.repeat(w + 2)}|${'-'.repeat(12)}|`;
  const checks = evaluate(s).map((a) => `${a.ok ? 'PASS' : 'FAIL'}  ${a.name} (${a.detail})`);
  return [sep, ...lines, sep, '', ...checks].join('\n');
}

/** Sums |value| of every `relay_slot_drift{...}` sample; null if the metric has no sample at all. */
export function parseSlotDrift(metricsText: string): number | null {
  let total = 0;
  let seen = false;
  for (const line of metricsText.split('\n')) {
    const m = /^relay_slot_drift(?:\{[^}]*\})?\s+(-?[\d.eE+-]+)/.exec(line);
    if (m) {
      seen = true;
      total += Math.abs(Number(m[1]));
    }
  }
  return seen ? total : null;
}

/** Completed job ids that the receiver never acknowledged with a 2xx. */
export function completedWithoutAck(completedIds: string[], accepted: Map<string, number>): number {
  let n = 0;
  for (const id of completedIds) if (!accepted.get(id)) n++;
  return n;
}
