/**
 * Chaos test: kill -9 workers while jobs flow, then check the delivery guarantees (G7, R1).
 *
 *   cd scripts && npm ci && npm run chaos -- --jobs 2000 --workers 3 --kill-every 5s
 *
 * Needs: MongoDB (replica set), the API running against it, and server/dist built (`npm run build`
 * in server/). Env: API_URL (default http://localhost:4000), MONGODB_URI, MONGODB_DB,
 * JWT_SECRET and RELAY_ENCRYPTION_KEY (passed on to the workers; must match the API's),
 * METRICS_TOKEN (if the API has one; otherwise /metrics must be reachable from loopback).
 * It registers its own user (or logs in when CHAOS_EMAIL/CHAOS_PASSWORD already exist).
 * Flags: --jobs N, --workers N, --kill-every 5s, --latency 20-120 (receiver delay, ms),
 * --settle-seconds 240 (how long live workers may take to repair slots before the running_count
 * and drift checks), --allow-no-reaps (skip the check that the reaper recovered at least one killed attempt).
 * Exits non-zero if any assertion fails.
 */
import { fork, ChildProcess } from 'child_process';
import path from 'path';
import type { AddressInfo } from 'net';
import { MongoClient } from 'mongodb';
import { createEchoServer } from './echo-receiver/receiver';
import { KillScheduler, completedWithoutAck, countDuplicates, formatSummary, evaluate, parseDuration, parseSlotDrift, Summary } from './chaosLib';

const TERMINAL = ['completed', 'dead_letter', 'cancelled', 'failed'];
const MAX_RUN_MS = 20 * 60_000; // p95 was 374 s with a kill every 5 s; 10 min was too tight

function arg(name: string, def: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const env = (n: string, def?: string): string => {
  const v = process.env[n] ?? def;
  if (v === undefined) throw new Error(`${n} is required`);
  return v;
};

const JOBS = Number(arg('jobs', '2000'));
if (!Number.isInteger(JOBS) || JOBS < 1) {
  console.error('--jobs must be an integer >= 1');
  process.exit(2);
}
const KILL_EVERY_GIVEN = process.argv.includes('--kill-every');
const ALLOW_NO_REAPS = process.argv.includes('--allow-no-reaps');
// Time the live workers get to repair leaked slots after the last job is terminal: the reaper runs
// every 10 s, a provisional reservation of a dead worker is repaired after 60 s (reservation) and
// 30 s (heartbeat), and a counter/document divergence after the 120 s reconcile window (plus a
// reaper pass or two). 240 s covers all of them.
const SETTLE_MS = Number(arg('settle-seconds', '240')) * 1000;
const [LAT_MIN, LAT_MAX] = arg('latency', '20-120').split('-').map(Number);
const WORKERS = Number(arg('workers', '3'));
const KILL_EVERY_MS = parseDuration(arg('kill-every', '5s'));
const API = env('API_URL', 'http://localhost:4000').replace(/\/$/, '');
const MONGODB_URI = env('MONGODB_URI', 'mongodb://localhost:27017/?replicaSet=rs0&directConnection=true');
const MONGODB_DB = env('MONGODB_DB', 'job_scheduler');
const WORKER_JS = path.resolve(__dirname, '../server/dist/worker.js');

async function http(method: string, p: string, token?: string, body?: unknown): Promise<any> {
  const res = await fetch(`${API}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) throw Object.assign(new Error(`${method} ${p} -> ${res.status} ${text.slice(0, 200)}`), { status: res.status });
  return json;
}

async function setup(runId: string) {
  const email = process.env.CHAOS_EMAIL ?? 'chaos@example.com';
  const password = process.env.CHAOS_PASSWORD ?? 'chaos-test-password';
  let token: string;
  let orgId: string;
  try {
    const r = await http('POST', '/api/auth/register', undefined, { name: 'Chaos', email, password, organization_name: 'Chaos Org' });
    token = r.token;
    orgId = r.organization.id;
  } catch (err: any) {
    if (err.status !== 409 && err.status !== 403) throw err;
    token = (await http('POST', '/api/auth/login', undefined, { email, password })).token;
    const orgs = await http('GET', '/api/organizations', token);
    orgId = (orgs.data ?? orgs)[0].id;
  }
  const project = await http('POST', '/api/projects', token, { organization_id: orgId, name: `chaos-${runId}` });
  const { key } = await http('POST', `/api/projects/${project.id}/api-key`, token, {});
  const queueName = `chaos-${runId}`;
  const queue = await http('POST', '/api/queues', token, {
    project_id: project.id,
    name: queueName,
    concurrency_limit: 10,
    retry_policy: { strategy: 'fixed', base_delay_seconds: 1, max_delay_seconds: 1, max_attempts: 8 },
  });
  return { project, key: key as string, queueName, queueId: queue.id as string, secret: project.signing_secret as string };
}

async function main() {
  const runId = Date.now().toString(36);
  const t0 = Date.now();
  const mongo = await new MongoClient(MONGODB_URI).connect();
  const db = mongo.db(MONGODB_DB);

  const s = await setup(runId);

  // Local receiver; workers reach it on 127.0.0.1, which RELAY_ALLOW_PRIVATE_TARGETS allows.
  const accepted = new Map<string, number>();
  const attempts = new Map<string, number>();
  const receiver = createEchoServer({
    secret: s.secret,
    failRate: 0.1,
    latencyMs: [LAT_MIN, LAT_MAX ?? LAT_MIN],
    onDelivery: (d) => {
      attempts.set(d.job_id, (attempts.get(d.job_id) ?? 0) + 1);
      if (d.status === 200) accepted.set(d.job_id, (accepted.get(d.job_id) ?? 0) + 1);
    },
  });
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
  const receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;

  // Workers
  const slots: Array<ChildProcess | null> = [];
  let killed = 0;
  const workerEnv = {
    ...process.env,
    MONGODB_URI,
    MONGODB_DB,
    JWT_SECRET: env('JWT_SECRET'),
    RELAY_ENCRYPTION_KEY: env('RELAY_ENCRYPTION_KEY'),
    RELAY_ALLOW_PRIVATE_TARGETS: 'true',
    WORKER_METRICS_PORT: '0',
    POLL_INTERVAL_MS: '200',
    NODE_ENV: 'production',
  };
  const spawn = (i: number) => {
    const child = fork(WORKER_JS, [], { env: { ...workerEnv, WORKER_NAME: `chaos-${runId}-${i}-${Date.now()}` }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    child.on('exit', () => {
      if (slots[i] === child) slots[i] = null;
    });
    slots[i] = child;
  };
  for (let i = 0; i < WORKERS; i++) spawn(i);

  // Create the jobs through /v1, in batches of up to 1000.
  const ids: string[] = [];
  for (let off = 0; off < JOBS; off += 500) {
    const n = Math.min(500, JOBS - off);
    const jobs = Array.from({ length: n }, (_, k) => ({
      type: 'http',
      payload: { url: receiverUrl, method: 'POST', body: { n: off + k } },
      idempotency_key: `${runId}-${off + k}`,
    }));
    const r = await http('POST', `/v1/queues/${s.queueName}/jobs/batch`, s.key, { jobs });
    for (const j of r.jobs) ids.push(j.id);
  }
  console.log(`created ${ids.length} jobs in queue ${s.queueName}; ${WORKERS} workers, kill every ${KILL_EVERY_MS} ms`);

  // Kill loop until everything is terminal or 10 minutes pass.
  const scheduler = new KillScheduler(KILL_EVERY_MS, Date.now());
  const startedAt = Date.now();
  let timedOut = false;
  let nonTerminal = ids.length;
  while (true) {
    nonTerminal = await db.collection('jobs').countDocuments({ id: { $in: ids }, status: { $nin: TERMINAL } });
    if (nonTerminal === 0) break;
    if (Date.now() - startedAt > MAX_RUN_MS) {
      timedOut = true;
      break;
    }
    const live = slots.map((c, i) => (c ? i : -1)).filter((i) => i >= 0);
    const pick = scheduler.tick(Date.now(), live.length);
    if (pick !== null) {
      const i = live[pick];
      slots[i]!.kill('SIGKILL');
      slots[i] = null;
      killed++;
      spawn(i);
      console.log(`killed worker slot ${i} (#${killed}); ${nonTerminal} jobs not terminal`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  // Settle: the workers keep running (their reaper repairs slots) but nothing is killed any more.
  // Wait until every queue is at running_count 0 and the drift metric reads 0, up to SETTLE_MS.
  const scrapeDrift = async (retries: number): Promise<number | null> => {
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const res = await fetch(`${API}/metrics`, { headers: process.env.METRICS_TOKEN ? { Authorization: `Bearer ${process.env.METRICS_TOKEN}` } : {} });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const v = parseSlotDrift(await res.text());
        if (v === null) throw new Error('relay_slot_drift not in the scrape');
        return v;
      } catch (err) {
        console.error(`metrics scrape ${attempt}/${retries} failed: ${(err as Error).message}`);
        if (attempt < retries) await new Promise((r) => setTimeout(r, 1000));
      }
    }
    return null;
  };
  const settleStart = Date.now();
  let slotDrift: number | null = null;
  let queues: any[] = [];
  while (true) {
    queues = await db.collection('queues').find({ id: s.queueId }).toArray();
    slotDrift = await scrapeDrift(1);
    const clean = queues.every((q) => (q.running_count ?? 0) === 0) && slotDrift === 0;
    if (clean || Date.now() - settleStart >= SETTLE_MS) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  const settleMs = Date.now() - settleStart;
  if (slotDrift === null) slotDrift = await scrapeDrift(5);
  console.log(`settled in ${(settleMs / 1000).toFixed(1)} s (window ${SETTLE_MS / 1000} s)`);
  for (const c of slots) c?.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 1000));

  // Collect the evidence.
  const docs = await db.collection('jobs').find({ id: { $in: ids } }, { projection: { id: 1, status: 1, created_at: 1, completed_at: 1, attempt_count: 1 } }).toArray();
  const byId = new Map(docs.map((d) => [d.id as string, d]));
  const lost = ids.filter((id) => !byId.has(id)).length;
  const completed = docs.filter((d) => d.status === 'completed');
  const execs = await db.collection('job_executions').aggregate([
    { $match: { job_id: { $in: ids } } },
    { $group: { _id: null, lost: { $sum: { $cond: [{ $eq: ['$status', 'lost'] }, 1, 0] } } } },
  ]).toArray();
  const retriedJobs = docs.filter((d) => ((d as any).attempt_count ?? 0) > 1).length;
  const summary: Summary = {
    requestedJobs: JOBS,
    total: ids.length,
    completed: completed.length,
    deadLettered: docs.filter((d) => d.status === 'dead_letter').length,
    lost,
    nonTerminal: docs.filter((d) => !TERMINAL.includes(d.status as string)).length,
    workersKilled: killed,
    duplicateDeliveries: countDuplicates(accepted),
    totalAttempts: [...attempts.values()].reduce((a, b) => a + b, 0),
    latenciesMs: completed.filter((d) => d.completed_at && d.created_at).map((d) => +new Date(d.completed_at) - +new Date(d.created_at)),
    runningCountViolations: queues.filter((q) => (q.running_count ?? 0) !== 0).length,
    slotDrift: slotDrift ?? 0,
    slotDriftMissing: slotDrift === null,
    completedWithoutAck: completedWithoutAck(completed.map((d) => d.id as string), accepted),
    killIntervalMs: KILL_EVERY_GIVEN ? KILL_EVERY_MS : 0,
    lostExecutions: (execs[0]?.lost as number | undefined) ?? 0,
    retriedJobs,
    allowNoReaps: ALLOW_NO_REAPS,
    elapsedMs: Date.now() - t0,
    settleMs,
    timedOut,
  };
  console.log('\n' + formatSummary(summary));
  console.log(`workers killed: ${killed}`);

  receiver.close();
  await mongo.close();
  for (const c of slots) c?.kill('SIGKILL');
  process.exit(evaluate(summary).every((a) => a.ok) ? 0 : 1);
}

main().catch((err) => {
  console.error('chaos run failed:', err);
  process.exit(2);
});
