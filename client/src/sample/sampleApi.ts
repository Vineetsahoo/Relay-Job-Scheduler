import { ApiRequestError } from '../api/client';
import { ExecutionStatus, Job, JobExecution, JobLog, JobStatus, Queue, ScheduledJob, Worker } from '../api/types';

/**
 * An in-memory stand-in for the API, behind the sample dashboard at /demo. It has the same projects,
 * queues, job types and errors as the server's seed script (server/src/seed.ts), and it moves: each
 * request first catches up on the time since the last one, so jobs start, finish and fail while you
 * watch. Everything here is made up and nothing is sent anywhere.
 */

type Transport = (method: string, path: string, body?: any) => Promise<any>;
type SampleJob = Job & { executions: JobExecution[]; logs: JobLog[]; ends?: number };

const MIN = 60_000;
const HOUR = 60 * MIN;

type QueueSpec = [name: string, priority: number, concurrency: number, strategy: string, attempts: number, types: string[], paused?: boolean];
const PROJECTS: { name: string; queues: QueueSpec[] }[] = [
  {
    name: 'Production App',
    queues: [
      ['email-notifications', 10, 25, 'exponential', 5, ['send_welcome_email', 'send_invoice', 'send_password_reset', 'send_digest', 'send_campaign']],
      ['image-processing', 6, 6, 'linear', 3, ['resize_thumbnail', 'generate_preview', 'compress_image', 'watermark_image', 'generate_og_image']],
      ['payment-processing', 20, 3, 'exponential', 7, ['charge_card', 'issue_refund', 'payout_vendor', 'reconcile_account', 'verify_payment']],
      ['data-export', 3, 2, 'fixed', 2, ['export_csv', 'export_pdf', 'sync_analytics', 'archive_records', 'build_snapshot'], true],
      ['analytics-events', 1, 15, 'linear', 3, ['track_pageview', 'track_purchase', 'flush_segment', 'build_report', 'update_user_traits']],
      ['webhooks', 8, 10, 'exponential', 5, ['send_webhook']],
      ['infrastructure', 2, 1, 'fixed', 3, ['purge_stale_jobs', 'reindex_search', 'fail_randomly']],
    ],
  },
  {
    name: 'Staging',
    queues: [
      ['email-staging', 5, 5, 'fixed', 3, ['send_welcome_email', 'send_digest']],
      ['media-pipeline', 4, 4, 'linear', 3, ['resize_thumbnail', 'compress_image']],
      ['payments-staging', 8, 2, 'exponential', 5, ['charge_card', 'issue_refund']],
      ['test-chaos', 1, 3, 'fixed', 2, ['fail_randomly', 'send_webhook']],
    ],
  },
];

const ERRORS = [
  'Connection timeout after 30000ms',
  'HTTP 429 Too Many Requests: upstream rate limit exceeded',
  'Stripe API error: card_declined (insufficient_funds)',
  'S3 PutObject failed: AccessDenied, check IAM policy',
  'PDF generation timed out after 60s: document too large',
  'SMTP error 550 5.1.1: The email account does not exist',
  'gRPC UNAVAILABLE: upstream connect error or disconnect/reset before headers',
  'ValidationError: payload.amount must be a positive number, got -42',
];

const WORKERS: [suffix: string, status: Worker['status'], concurrency: number, load: number][] = [
  ['01', 'online', 20, 0.6], ['02', 'online', 20, 0.45], ['03', 'online', 15, 0.7], ['04', 'online', 10, 0.3], ['05', 'draining', 10, 0.1], ['06', 'offline', 20, 0],
];

const notFound = (what: string) => new ApiRequestError(404, `${what} not found`);
const invalid = (path: string, message: string) => new ApiRequestError(400, 'Validation failed', [{ path, message }]);

export function createSampleApi(options: { now?: () => number; seed?: number } = {}): Transport {
  const now = options.now ?? Date.now;
  let state = options.seed ?? 20261229;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(random() * (hi - lo + 1));
  const pick = <T,>(list: T[]): T => list[Math.floor(random() * list.length)];
  const hex = (n: number) => Array.from({ length: n }, () => int(0, 15).toString(16)).join('');
  const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
  const iso = (t: number) => new Date(t).toISOString();

  const start = now();
  let clock = start;
  let logId = 1;

  const org = { id: uuid(), name: 'Acme Corp', role: 'owner' };
  const projects: any[] = [];
  const queues: Queue[] = [];
  const types = new Map<string, string[]>();
  let jobs: SampleJob[] = [];
  const schedules: ScheduledJob[] = [];
  let dead: { id: string; original_job_id: string; queue_id: string; type: string; payload: any; attempt_count: number; last_error: string; moved_at: string }[] = [];
  const workers = WORKERS.map(([suffix, status, concurrency, load]) => ({
    id: uuid(), name: `production-app-worker-${suffix}`, hostname: `worker-${suffix}.productionapp.internal`, status, concurrency, load,
    started: start - int(12, 72) * HOUR,
    heartbeats: Array.from({ length: 50 }, () => Math.max(0, Math.min(concurrency, Math.round(concurrency * load) + int(-3, 3)))),
  }));
  const alive = workers.filter((w) => w.status === 'online');

  const queueOf = (id: string) => {
    const q = queues.find((x) => x.id === id);
    if (!q) throw notFound('Queue');
    return q;
  };
  const jobOf = (id: string) => {
    const j = jobs.find((x) => x.id === id);
    if (!j) throw notFound('Job');
    return j;
  };

  function payloadFor(type: string): Record<string, any> {
    if (/email|invoice|digest|campaign|reset/.test(type)) return { user_id: uuid(), to: `user${int(1, 9999)}@example.com`, template: 'welcome_v3', locale: pick(['en', 'fr', 'de', 'es']) };
    if (/image|thumbnail|preview/.test(type)) return { file_key: `uploads/${uuid()}.jpg`, width: pick([200, 400, 800]), quality: int(60, 90) };
    if (/card|refund|payout|payment|account/.test(type)) return { order_id: uuid(), amount: int(500, 90000) / 100, currency: pick(['USD', 'EUR', 'INR']) };
    if (type === 'send_webhook') return { event: pick(['job.completed', 'payment.succeeded', 'user.created']), endpoint: `https://hooks.customer${int(1, 99)}.example/relay` };
    if (type === 'fail_randomly') return { fail_rate: pick([0.3, 0.5, 0.8]), message: 'Intentional test failure' };
    return { task_id: uuid(), source: pick(['events', 'sessions', 'orders']) };
  }

  const log = (j: SampleJob, at: number, level: JobLog['level'], message: string) => j.logs.push({ id: logId++, job_id: j.id, level, message, created_at: iso(at) });

  function addJob(q: Queue, type: string, at: number, over: Partial<SampleJob> = {}): SampleJob {
    const j: SampleJob = {
      id: uuid(), queue_id: q.id, type, payload: payloadFor(type), priority: int(0, 10), status: 'queued' as JobStatus, run_at: iso(at),
      attempt_count: 0, max_attempts: q.max_attempts ?? 5, claimed_by: null, started_at: null, completed_at: null, result: null, error: null,
      batch_id: null, created_at: iso(at), executions: [], logs: [], ...over,
    };
    log(j, at, 'info', 'Job created');
    jobs.push(j);
    return j;
  }

  function begin(j: SampleJob, at: number, takes: number) {
    const w = pick(alive);
    j.status = 'running';
    j.attempt_count += 1;
    j.claimed_by = w.id;
    j.started_at = iso(at);
    j.ends = at + takes;
    j.executions.push({ id: uuid(), job_id: j.id, worker_id: w.id, attempt_number: j.attempt_count, fence: j.attempt_count, status: 'running', http_status: null, started_at: iso(at), finished_at: null, duration_ms: null, error: null, result: null });
    log(j, at, 'info', `Attempt ${j.attempt_count} started on ${w.name} with fence ${j.attempt_count}`);
  }

  function finish(j: SampleJob, at: number, failure: string | null) {
    const ex = j.executions[j.executions.length - 1];
    const http = j.type === 'send_webhook' || j.type === 'http';
    Object.assign(ex, { status: (failure ? 'failed' : 'completed') as ExecutionStatus, finished_at: iso(at), duration_ms: at - new Date(ex.started_at).getTime(), error: failure, http_status: http ? (failure ? 503 : 200) : null });
    j.ends = undefined;
    if (!failure) {
      Object.assign(j, { status: 'completed', completed_at: iso(at), error: null, result: http ? { status: 200, body: '{"ok":true}' } : { success: true, duration_ms: ex.duration_ms } });
      log(j, at, 'info', `Completed in ${ex.duration_ms} ms`);
      return;
    }
    j.error = failure;
    log(j, at, 'error', failure);
    if (j.attempt_count < j.max_attempts) {
      const delay = 5000 * 2 ** j.attempt_count;
      Object.assign(j, { status: 'retrying', run_at: iso(at + delay) });
      log(j, at, 'warn', `Retrying in ${delay / 1000} s`);
    } else {
      Object.assign(j, { status: 'dead_letter', completed_at: iso(at) });
      log(j, at, 'error', 'Out of attempts. Moved to dead letters.');
      dead.push({ id: uuid(), original_job_id: j.id, queue_id: j.queue_id, type: j.type, payload: j.payload, attempt_count: j.attempt_count, last_error: failure, moved_at: iso(at) });
    }
  }

  // ── The state of things when the page opens ──
  for (const p of PROJECTS) {
    const project = { id: uuid(), organization_id: org.id, name: p.name, api_key_prefix: `rk_live_${hex(4)}`, signing_secret_set: true, created_at: iso(start - 45 * 24 * HOUR) };
    projects.push(project);
    for (const [name, priority, concurrency_limit, strategy, max_attempts, jobTypes, paused] of p.queues) {
      const q = { id: uuid(), project_id: project.id, name, priority, concurrency_limit, strategy, max_attempts, is_paused: !!paused, rate_limit: name === 'webhooks' ? { max: 5, per_seconds: 1 } : null, default_timeout_seconds: 300 } as Queue;
      queues.push(q);
      types.set(q.id, jobTypes);
      const main = project.name === PROJECTS[0].name;
      for (let i = 0; i < (main ? 46 : 14); i++) {
        // More in the last day than in the six before it, so both chart ranges have a shape.
        const at = start - (random() < 0.62 ? random() * 23.5 * HOUR : (1 + random() * 5.8) * 24 * HOUR) - MIN;
        const j = addJob(q, pick(jobTypes), at);
        begin(j, at + int(100, 4000), 0);
        let end = new Date(j.started_at!).getTime() + int(80, 9000);
        const roll = random();
        const failures = roll < 0.05 ? j.max_attempts : roll < 0.16 ? int(1, j.max_attempts - 1) : 0;
        for (let f = 1; f <= failures; f++) {
          finish(j, end, pick(ERRORS));
          if (f < j.max_attempts) {
            begin(j, end + 5000 * f, 0);
            end = new Date(j.started_at!).getTime() + int(80, 9000);
          }
        }
        if (failures < j.max_attempts) finish(j, end, null);
      }
      for (let i = 0; i < int(2, 5); i++) addJob(q, pick(jobTypes), start - int(2, 50) * 1000);
      for (let i = 0; i < 2; i++) addJob(q, pick(jobTypes), start - int(1, 5) * MIN, { status: 'scheduled', run_at: iso(start + int(5, 240) * MIN) });
      if (!paused) for (let i = 0; i < Math.ceil(concurrency_limit * 0.45); i++) begin(addJob(q, pick(jobTypes), start - int(5, 40) * 1000), start - int(1, 4) * 1000, int(4, 30) * 1000);
    }
    const mine = queues.filter((q) => q.project_id === project.id);
    ([['Nightly digest', 0, '0 8 * * *', 'send_digest', true], ['Vendor payout', 2, '0 10 * * 1', 'payout_vendor', true], ['Weekly CSV export', 3, '0 3 * * 0', 'export_csv', false], ['Hourly analytics', 4, '0 * * * *', 'build_report', true]] as const).forEach(([name, at, cron_expression, job_type, is_active]) => {
      const q = mine[at] ?? mine[0];
      schedules.push({ id: uuid(), queue_id: q.id, name, cron_expression, job_type, payload: {}, is_active, last_run_at: is_active ? iso(start - int(1, 10) * HOUR) : null, next_run_at: iso(start + int(30, 600) * MIN) });
    });
  }

  /** Moves the sample forward to the present, a second at a time. */
  function advance() {
    const target = now();
    if (target - clock > 2 * MIN) clock = target - 2 * MIN; // a tab left alone for hours does not replay them
    while (clock + 1000 <= target) {
      clock += 1000;
      for (const q of queues) {
        const mine = jobs.filter((j) => j.queue_id === q.id);
        for (const j of mine) if (j.status === 'running' && (j.ends ?? 0) <= clock) finish(j, clock, random() < 0.1 ? pick(ERRORS) : null);
        if (q.is_paused) continue;
        let free = q.concurrency_limit - mine.filter((j) => j.status === 'running').length;
        for (const j of mine) {
          if (free <= 0) break;
          if (!['queued', 'scheduled', 'retrying'].includes(j.status) || new Date(j.run_at).getTime() > clock || random() < 0.35) continue;
          begin(j, clock, int(1, 14) * 1000);
          free -= 1;
        }
        if (random() < 0.05 + q.concurrency_limit / 110) addJob(q, pick(types.get(q.id) ?? ['log_message']), clock);
      }
    }
    if (jobs.length > 1400) {
      const old = new Set(jobs.filter((j) => j.status === 'completed').slice(0, jobs.length - 1200));
      jobs = jobs.filter((j) => !old.has(j));
    }
  }

  const publicJob = (j: SampleJob, full = false) => {
    const { executions, logs, ends: _ends, ...rest } = j;
    return structuredClone(full ? { ...rest, executions, logs } : rest);
  };
  const count = (queueId: string, ...s: JobStatus[]) => jobs.reduce((n, j) => n + (j.queue_id === queueId && s.includes(j.status) ? 1 : 0), 0);
  const publicQueue = (q: Queue) => ({
    ...q,
    queued_count: count(q.id, 'queued', 'scheduled', 'retrying'),
    running_count: count(q.id, 'running'),
    completed_count: count(q.id, 'completed'),
    dead_letter_count: dead.filter((d) => d.queue_id === q.id).length,
  });
  const page = <T,>(list: T[], q: URLSearchParams, fallback: number) => {
    const limit = Number(q.get('limit') ?? fallback);
    const at = Math.max(1, Number(q.get('page') ?? 1));
    return { data: list.slice((at - 1) * limit, at * limit), pagination: { page: at, limit, total: list.length, total_pages: Math.max(1, Math.ceil(list.length / limit)) } };
  };
  const newest = (a: { created_at: string }, b: { created_at: string }) => b.created_at.localeCompare(a.created_at);

  function createFrom(q: Queue, b: any, batch: string | null = null) {
    if (!b.type) throw invalid('type', 'Required');
    if (b.type === 'http') {
      let ok = false;
      try { ok = /^https?:$/.test(new URL(b.payload?.url).protocol); } catch { /* reported below */ }
      if (!ok) throw invalid('payload.url', 'Must be an http or https URL');
    }
    const at = clock;
    const runAt = b.run_at ? new Date(b.run_at).getTime() : at + (b.delay_seconds ?? 0) * 1000;
    return addJob(q, b.type, at, { payload: b.payload ?? {}, run_at: iso(runAt), status: runAt > at ? 'scheduled' : 'queued', batch_id: batch });
  }

  function handle(method: string, path: string, q: URLSearchParams, b: any): any {
    const [, , a, id, c] = path.split('/'); // /api/<a>/<id>/<c>
    const at = `${method} ${a}`;
    const mine = () => queues.filter((x) => x.project_id === q.get('project_id'));

    switch (at) {
      case 'GET organizations':
        return { data: [org] };
      case 'GET projects':
        return { data: projects.map((p) => ({ ...p })) };
      case 'POST projects': {
        if (!id) {
          const p = { id: uuid(), organization_id: org.id, name: b.name, api_key_prefix: null, signing_secret_set: true, created_at: iso(clock) };
          projects.unshift(p);
          return { ...p, signing_secret: `whsec_sample_${hex(32)}` };
        }
        const p = projects.find((x) => x.id === id);
        if (!p) throw notFound('Project');
        if (c === 'signing-secret') return { secret: `whsec_sample_${hex(32)}` };
        const key = `rk_live_sample_${hex(24)}`;
        p.api_key_prefix = key.slice(0, 12);
        return { key, prefix: p.api_key_prefix };
      }
      case 'DELETE projects':
        projects.find((x) => x.id === id).api_key_prefix = null;
        return null;

      case 'GET queues':
        return id ? publicQueue(queueOf(id)) : { data: mine().map(publicQueue) };
      case 'POST queues': {
        if (queues.some((x) => x.project_id === b.project_id && x.name === b.name)) throw new ApiRequestError(409, 'A queue with that name already exists');
        const made = { id: uuid(), project_id: b.project_id, name: b.name, priority: b.priority ?? 0, concurrency_limit: b.concurrency_limit ?? 5, is_paused: false, rate_limit: null, default_timeout_seconds: 300, strategy: b.retry_policy?.strategy ?? 'fixed', max_attempts: b.retry_policy?.max_attempts ?? 5 } as Queue;
        queues.push(made);
        return publicQueue(made);
      }
      case 'PATCH queues':
        return { ...Object.assign(queueOf(id), b) };

      case 'GET jobs': {
        if (id === 'recurring') return { data: schedules.filter((s) => s.queue_id === q.get('queue_id')).map((s) => ({ ...s })) };
        if (id) return publicJob(jobOf(id), true);
        const list = jobs.filter((j) => j.queue_id === q.get('queue_id') && (!q.get('status') || j.status === q.get('status'))).sort(newest);
        const out = page(list, q, 20);
        return { ...out, data: out.data.map((j) => publicJob(j)) };
      }
      case 'POST jobs': {
        if (!id) return publicJob(createFrom(queueOf(b.queue_id), b));
        if (id === 'batch') {
          const batch = uuid();
          const rows = b.jobs.map((x: any) => publicJob(createFrom(queueOf(b.queue_id), x, batch)));
          return { batch_id: batch, count: rows.length, jobs: rows };
        }
        if (id === 'recurring') {
          if (String(b.cron_expression).trim().split(/\s+/).length !== 5) throw new ApiRequestError(400, 'Invalid cron expression');
          const s: ScheduledJob = { id: uuid(), queue_id: b.queue_id, name: b.name, cron_expression: b.cron_expression, job_type: b.job_type, payload: b.payload, is_active: true, last_run_at: null, next_run_at: iso(clock + 5 * MIN) };
          schedules.push(s);
          return { ...s };
        }
        const j = jobOf(id);
        if (c === 'cancel') {
          if (!['queued', 'scheduled', 'retrying'].includes(j.status)) throw new ApiRequestError(409, `Cannot cancel a ${j.status} job`);
          j.status = 'cancelled';
          log(j, clock, 'warn', 'Cancelled');
        } else {
          Object.assign(j, { status: 'queued', attempt_count: 0, error: null, completed_at: null, run_at: iso(clock) });
          dead = dead.filter((x) => x.original_job_id !== j.id);
          log(j, clock, 'info', 'Queued again by hand');
        }
        return publicJob(j);
      }
      case 'PATCH jobs': {
        const s = schedules.find((x) => x.id === c);
        if (!s) throw notFound('Schedule');
        return { ...Object.assign(s, b) };
      }

      case 'GET workers': {
        if (c === 'heartbeats') {
          const w = workers.find((x) => x.id === id);
          if (!w) throw notFound('Worker');
          return { data: w.heartbeats.map((n, i) => ({ id: `${id}-${i}`, active_jobs: n, created_at: iso(clock - (50 - i) * 72_000) })) };
        }
        return {
          data: workers.map((w): Worker => {
            const busy = w.status === 'offline' ? 0 : Math.max(0, Math.min(w.concurrency, w.heartbeats[49] + Math.round(Math.sin(clock / 9000 + w.concurrency) * 2)));
            return { id: w.id, name: w.name, hostname: w.hostname, status: w.status, concurrency: w.concurrency, active_job_count: busy, started_at: iso(w.started), last_heartbeat_at: iso(w.status === 'offline' ? start - 5 * HOUR : clock - (w.concurrency % 4) * 1000), is_stale: false };
          }),
        };
      }

      case 'GET dead-letter': {
        const out = page(dead.filter((x) => x.queue_id === q.get('queue_id')).sort((x, y) => y.moved_at.localeCompare(x.moved_at)), q, 50);
        return { ...out, data: out.data.map((x) => ({ ...x, current_job_status: jobs.find((j) => j.id === x.original_job_id)?.status })) };
      }
      case 'DELETE dead-letter':
        dead = id ? dead.filter((x) => x.id !== id) : dead.filter((x) => x.queue_id !== q.get('queue_id'));
        return null;

      case 'GET dashboard': {
        const ids = new Map(mine().map((x) => [x.id, x.name]));
        const list = jobs.filter((j) => ids.has(j.queue_id));
        if (id === 'summary') {
          const by = new Map<string, number>();
          for (const j of list) by.set(j.status, (by.get(j.status) ?? 0) + 1);
          return { jobs_by_status: [...by].map(([status, n]) => ({ status, count: n })), queue_count: ids.size, active_worker_count: alive.length };
        }
        if (id === 'recent') {
          return { data: [...list].sort(newest).slice(0, 8).map((j) => ({ ...publicJob(j), queue_name: ids.get(j.queue_id) })) };
        }
        const since = clock - Number(q.get('hours') ?? 24) * HOUR;
        const buckets = new Map<number, { completed: number; failed: number }>();
        for (const j of list) {
          const t = j.completed_at ? new Date(j.completed_at).getTime() : 0;
          if (t <= since) continue;
          const key = Math.floor(t / HOUR) * HOUR;
          const row = buckets.get(key) ?? { completed: 0, failed: 0 };
          if (j.status === 'completed') row.completed += 1;
          else if (j.status === 'dead_letter') row.failed += 1;
          buckets.set(key, row);
        }
        return { data: [...buckets].sort((x, y) => x[0] - y[0]).map(([t, row]) => ({ bucket: iso(t), ...row })) };
      }
      default:
        throw new ApiRequestError(404, `The sample has no ${method} ${path}`);
    }
  }

  return async (method, path, body) => {
    advance();
    const url = new URL(path, 'http://sample');
    return handle(method, url.pathname, url.searchParams, body);
  };
}
