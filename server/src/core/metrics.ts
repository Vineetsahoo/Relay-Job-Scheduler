/**
 * Prometheus metrics (spec 7).
 *
 * A dedicated Registry (never the global one) holds every metric, plus the default
 * process metrics. Invariants:
 *   - Event counters are incremented only by the writer whose fenced update matched
 *     (attempt.ts after `matchedCount === 1`, the reaper after 'applied'), so a
 *     stale or racing writer never double counts. Scraping never changes a counter.
 *   - Label cardinality is bounded. `queue` is the queue ID (a system-generated
 *     uuid, one per queue, not a user-chosen string; names repeat across projects
 *     and are user controlled), passed through `safeLabel` (charset-limited, cut to
 *     64 chars). `reason` is mapped onto a fixed set, unknown values become 'other'.
 *   - Scrape-time gauges (jobs, slot drift, stuck templates, workers) are computed
 *     from Mongo ONLY in the API scope, each with maxTimeMS and over indexed,
 *     bounded queries. A collector that fails is logged and its gauge is left
 *     empty; the scrape still answers 200. Worker scope serves local counters only, and its output is filtered so the
 *     scrape-time gauges never appear there even if this process also ran the API.
 *   - /metrics needs `Authorization: Bearer <METRICS_TOKEN>` (constant-time compare)
 *     when the token is set, otherwise only loopback peers (socket address; the
 *     X-Forwarded-For header is never consulted).
 */
import { createHash, timingSafeEqual } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { Db } from 'mongodb';
import { config } from '../config';
import { getDb } from '../db/client';
import { getHandler } from '../jobs/handlers';
import { nextTick } from './cron';
import { DEAD_LETTER_REASONS } from './reasons';

export const registry = new Registry();
collectDefaultMetrics({ register: registry });

const reg = [registry];
export const metrics = {
  jobs: new Gauge({ name: 'relay_jobs', help: 'Non-terminal jobs by queue and status (API scope, on scrape).', labelNames: ['queue', 'status'], registers: reg }),
  claimAttempts: new Counter({ name: 'relay_claim_attempts_total', help: 'Claim attempts (a slot was reserved and a token taken).', labelNames: ['queue'], registers: reg }),
  claims: new Counter({ name: 'relay_claims_total', help: 'Successful claims.', labelNames: ['queue'], registers: reg }),
  jobDuration: new Histogram({
    name: 'relay_job_duration_seconds',
    help: 'Attempt duration (database clock) by outcome.',
    labelNames: ['queue', 'type', 'outcome'],
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300],
    registers: reg,
  }),
  retries: new Counter({ name: 'relay_retries_total', help: 'Attempts that ended in a scheduled retry.', labelNames: ['queue'], registers: reg }),
  deadLetter: new Counter({ name: 'relay_dead_letter_total', help: 'Jobs moved to the dead letter queue.', labelNames: ['queue', 'reason'], registers: reg }),
  reapErrors: new Counter({ name: 'relay_reap_errors_total', help: 'Errors in a maintenance step or for one job inside it (the step continues).', labelNames: ['step'], registers: reg }),
  leasesReaped: new Counter({ name: 'relay_leases_reaped_total', help: 'Expired leases reaped.', registers: reg }),
  leaseRenewalErrors: new Counter({ name: 'relay_lease_renewal_errors_total', help: 'Lease renewal problems by kind.', labelNames: ['kind'], registers: reg }),
  releases: new Counter({ name: 'relay_release_total', help: 'Attempts released back to the queue (shutdown).', registers: reg }),
  slotDrift: new Gauge({ name: 'relay_slot_drift', help: 'queues.running_count minus actual running jobs (API scope, on scrape).', labelNames: ['queue'], registers: reg }),
  templateErrors: new Counter({ name: 'relay_template_errors_total', help: 'Cron templates that failed to materialize.', registers: reg }),
  templateStuck: new Gauge({ name: 'relay_template_stuck', help: 'Active templates overdue by more than two intervals (API scope, on scrape).', registers: reg }),
  workers: new Gauge({ name: 'relay_workers', help: 'Workers by status (API scope, on scrape).', labelNames: ['status'], registers: reg }),
};

const LABEL_MAX = 64;
/** Charset-limited, length-capped label value, so user-influenced text cannot blow up series. */
export function safeLabel(v: unknown): string {
  const s = String(v ?? '').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, LABEL_MAX);
  return s || 'unknown';
}

const DEAD_REASONS: ReadonlySet<string> = new Set(DEAD_LETTER_REASONS);
export function deadLetterReason(reason: unknown): string {
  return typeof reason === 'string' && DEAD_REASONS.has(reason) ? reason : 'other';
}

/** Job `type` is limited to types with a registered handler (a code-defined, bounded set); else 'other'. */
export function typeLabel(t: unknown): string {
  return typeof t === 'string' && getHandler(t) ? safeLabel(t) : 'other';
}

/* ---------------------------- scrape-time gauges ---------------------------- */

const MAX_TIME_MS = 2000;
const MAX_SERIES = 5000;
const JOB_STATUSES = ['queued', 'scheduled', 'retrying', 'running', 'dead_letter'];
const WORKER_STATUSES = ['online', 'draining', 'offline'];

type Collector = { name: string; run: (db: Db) => Promise<void> };

const collectors: Collector[] = [
  {
    name: 'relay_jobs',
    async run(db) {
      // Covered by the { queue_id, status } index; terminal statuses (completed, cancelled) are
      // excluded so the cost follows the backlog, not the history.
      const rows = await db
        .collection('jobs')
        .aggregate([{ $match: { status: { $in: JOB_STATUSES } } }, { $group: { _id: { q: '$queue_id', s: '$status' }, n: { $sum: 1 } } }, { $limit: MAX_SERIES }], { maxTimeMS: MAX_TIME_MS })
        .toArray();
      metrics.jobs.reset();
      for (const r of rows) metrics.jobs.set({ queue: safeLabel(r._id.q), status: safeLabel(r._id.s) }, r.n);
    },
  },
  {
    name: 'relay_slot_drift',
    async run(db) {
      const [queues, running] = await Promise.all([
        db.collection('queues').find({}, { projection: { id: 1, running_count: 1 }, maxTimeMS: MAX_TIME_MS }).limit(MAX_SERIES).toArray(),
        db
          .collection('jobs')
          .aggregate([{ $match: { status: 'running' } }, { $group: { _id: '$queue_id', n: { $sum: 1 } } }, { $limit: MAX_SERIES }], { maxTimeMS: MAX_TIME_MS })
          .toArray(),
      ]);
      const actual = new Map<string, number>(running.map((r) => [r._id as string, r.n as number]));
      metrics.slotDrift.reset();
      for (const q of queues) metrics.slotDrift.set({ queue: safeLabel(q.id) }, (q.running_count ?? 0) - (actual.get(q.id) ?? 0));
    },
  },
  {
    name: 'relay_template_stuck',
    async run(db) {
      // The index { is_active, next_run_at } narrows to overdue templates; the exact test needs
      // the cron interval, which only JS can compute. Bounded by the limit.
      const now = Date.now();
      const overdue = await db
        .collection('scheduled_jobs')
        .find({ is_active: true, next_run_at: { $lt: new Date(now - 1000) } }, { projection: { cron_expression: 1, timezone: 1, next_run_at: 1 }, maxTimeMS: MAX_TIME_MS })
        .sort({ next_run_at: 1 })
        .limit(1000)
        .toArray();
      let stuck = 0;
      for (const t of overdue) {
        try {
          const x = t.next_run_at as Date;
          const t1 = nextTick(t.cron_expression, t.timezone || 'UTC', x);
          const t2 = nextTick(t.cron_expression, t.timezone || 'UTC', t1);
          if (x.getTime() < now - 2 * (t2.getTime() - t1.getTime())) stuck++;
        } catch {
          stuck++; // cannot compute a next tick: the scheduler cannot advance it either
        }
      }
      metrics.templateStuck.set(stuck);
    },
  },
  {
    name: 'relay_workers',
    async run(db) {
      const rows = await db
        .collection('workers')
        .aggregate([{ $match: { status: { $in: WORKER_STATUSES } } }, { $group: { _id: '$status', n: { $sum: 1 } } }], { maxTimeMS: MAX_TIME_MS })
        .toArray();
      metrics.workers.reset();
      for (const r of rows) metrics.workers.set({ status: safeLabel(r._id) }, r.n);
    },
  },
];

const gaugeOf: Record<string, Gauge<string>> = {
  relay_jobs: metrics.jobs,
  relay_slot_drift: metrics.slotDrift,
  relay_template_stuck: metrics.templateStuck,
  relay_workers: metrics.workers,
};

let refreshing: Promise<void> | undefined;

/** Recomputes the scrape-time gauges. Concurrent scrapes share one run. Never rejects. */
export function refreshScrapeGauges(db: Db): Promise<void> {
  refreshing ??= (async () => {
    await Promise.all(
      collectors.map(async (c) => {
        try {
          await c.run(db);
        } catch (err) {
          gaugeOf[c.name].reset(); // omit rather than report a stale or partial value
          console.error(JSON.stringify({ level: 'error', event: 'metrics_collector_failed', collector: c.name, error: String((err as Error)?.message ?? err).slice(0, 200) }));
        }
      })
    );
  })().finally(() => {
    refreshing = undefined;
  });
  return refreshing;
}

const SCRAPE_GAUGE_NAMES = new Set(Object.keys(gaugeOf));

/** Drops the HELP/TYPE/sample lines of the API-only gauges, whatever the process layout. */
export function withoutScrapeGauges(text: string): string {
  return text
    .split('\n')
    .filter((line) => {
      const m = /^(?:# (?:HELP|TYPE) )?([A-Za-z_:][A-Za-z0-9_:]*)/.exec(line);
      return !(m && SCRAPE_GAUGE_NAMES.has(m[1]));
    })
    .join('\n');
}

/* --------------------------------- handler --------------------------------- */

const digest = (s: string) => createHash('sha256').update(s).digest();

export function isLoopback(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.startsWith('::ffff:') ? addr.slice(7) : addr;
  return a === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a);
}

/** Pure access decision. X-Forwarded-For is deliberately never read. */
export function authorizeMetrics(req: Pick<IncomingMessage, 'headers' | 'socket'>, token: string): 'ok' | 'unauthorized' | 'forbidden' {
  if (token) {
    const m = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''));
    return m && timingSafeEqual(digest(m[1]), digest(token)) ? 'ok' : 'unauthorized';
  }
  return isLoopback(req.socket?.remoteAddress) ? 'ok' : 'forbidden';
}

export interface MetricsHandlerOpts {
  token?: string;
  getDb?: () => Db;
}

/** Works for Express and plain http servers alike (it only needs statusCode/setHeader/end). */
export function metricsHandler(scope: 'api' | 'worker', opts: MetricsHandlerOpts = {}) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const verdict = authorizeMetrics(req, opts.token ?? config.metricsToken);
    if (verdict !== 'ok') {
      res.statusCode = verdict === 'unauthorized' ? 401 : 403;
      if (verdict === 'unauthorized') res.setHeader('WWW-Authenticate', 'Bearer');
      res.setHeader('Content-Type', 'text/plain');
      res.end(verdict === 'unauthorized' ? 'unauthorized' : 'forbidden');
      return;
    }
    try {
      if (scope === 'api') await refreshScrapeGauges((opts.getDb ?? getDb)());
    } catch (err) {
      console.error(JSON.stringify({ level: 'error', event: 'metrics_refresh_failed', error: String((err as Error)?.message ?? err).slice(0, 200) }));
    }
    try {
      let body = await registry.metrics();
      if (scope === 'worker') body = withoutScrapeGauges(body);
      res.statusCode = 200;
      res.setHeader('Content-Type', registry.contentType);
      res.end(body);
    } catch {
      res.statusCode = 500;
      res.end('metrics unavailable');
    }
  };
}
