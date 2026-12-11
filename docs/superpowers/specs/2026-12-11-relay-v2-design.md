# Relay v2: a self-hosted HTTP job and cron scheduler you can trust

Date: 2026-12-11
Status: Draft, reviewed by a builder check, waiting for owner approval

## 1. Intent and why

Relay began as an early-days project: a MongoDB-backed job scheduler with a
REST API, separate worker processes and a React dashboard. The owner wants
to improve it, not replace it. That means two things:

1. **Make it reliable.** Fix the correctness bugs in the current code and add
   the reliability machinery a real scheduler needs. Prove each fix with a
   test, so the claim of reliability is backed by evidence.
2. **Make it real.** Today the only way to give Relay work is to edit
   `server/src/jobs/handlers.ts` inside Relay itself, so it can only run
   demos. v2 lets any application, in any language, use Relay for real work.

**New positioning:** *Relay is a self-hosted, open-source HTTP job and cron
scheduler that needs nothing but MongoDB.* You tell it "POST this payload to
my URL, now, later or on a cron schedule." Relay delivers it with a signed
request, retries with backoff, enforces timeouts and rate limits,
dead-letters failures, and shows all of it in the dashboard.

Why this framing: the hosted HTTP-push services (QStash, Google Cloud Tasks,
Vercel Cron) differ a lot on retries and dead-letter support, and Vercel
Cron does not retry at all. Inngest and Trigger.dev require you to adopt
their SDK. A small, readable scheduler you host yourself, with clearly
stated and tested delivery guarantees, fills a real gap. It also builds
directly on what Relay already does well.

## 2. Goals, non-goals and anti-goals

### Goals
- G1. Every bug in section 4 is fixed and has a regression test that runs
  against a real MongoDB.
- G2. Delivery is **at-least-once**, and the README states this guarantee
  honestly. A crashed worker's jobs are recovered automatically. A worker
  that comes back cannot overwrite the result of a job that was reassigned
  (fencing).
- G3. A new `http` job type is the main way to use Relay. It supports
  signed requests, honours `Retry-After`, treats 4xx responses as
  non-retryable, and has a per-job timeout that actually cancels the request.
- G4. Applications authenticate with a project API key, not a dashboard
  JWT. One `curl` command is enough to schedule a job.
- G5. Cron templates fire exactly once per tick, however many workers run.
- G6. `docker compose up` brings up Mongo, the API, two workers and the
  dashboard. There is a 5-minute quickstart.
- G7. A chaos test script shows the guarantees under worker crashes
  (`kill -9`), and the README reports its results.

### Non-goals (v2)
- Arbitrary user-code execution or sandboxing. The existing decision stands.
- Multi-step workflows or durable functions in the Inngest or Temporal style.
- Replacing MongoDB, or adding Redis, Kafka or another broker.
- A worker SDK where customers run handlers in their own process
  ("Option B"). It is deferred, but the lease and claim design below must
  not rule it out.
- Billing, a hosted multi-tenant SaaS, or SSO.

### Anti-goals: v2 fails if any of these happen, even if the features work
- The core logic becomes hard to read. The original project's best quality
  is that "claim, retry, DLQ and shutdown can be read top to bottom." v2
  keeps that: the reliability logic lives in small, named modules with doc
  comments, and none of it is buried in a framework.
- A guarantee is claimed without a test behind it.
- Relay can be used for SSRF against the host's internal network by default.
- The demo experience (seed data, `fail_randomly`, dashboard) regresses.

## 3. Constraints
- MongoDB 6.0+ (standalone or replica set) and Atlas. CI tests on
  `mongo:6` and `mongo:7`. Partial indexes use only `$type`, `$exists: true`
  and comparison operators.
- The stack stays as it is: Node 18+ (use Node 20 in Docker), TypeScript,
  Express, the MongoDB driver v6, React and Vite. MongoDB is the only
  infrastructure dependency.
- Existing collections and field names stay (snake_case documents with a
  string `id` UUID). Changes are additive, with a one-off migration script
  for indexes and backfills.
- The existing REST endpoints keep working for the dashboard (JWT auth).
- This is a solo portfolio project, so changes must stay reviewable in
  small PR-sized steps.
- The repo is currently read-only from this working session. Work is
  committed locally and handed to the owner, who pushes it.

## 4. Bugs found in the current code (to be fixed with tests)

| # | Bug | Where | Effect |
|---|-----|-------|--------|
| B1 | Jobs created with a future `run_at` or `delay_seconds` get status `scheduled`, but the worker only claims `queued` or `retrying`, and nothing ever promotes `scheduled` | `routes/jobs.ts:59`, `worker.ts:85` | Delayed jobs never run |
| B2 | Every worker runs `runScheduler()`. Two workers can read the same due template and both insert a job | `worker.ts:304` | Cron jobs run twice |
| B3 | Per-queue concurrency is a `countDocuments` followed by separate claims, so it is not atomic | `worker.ts:123-140` | `concurrency_limit` can be exceeded |
| B4 | No lease or reaper. A hard-crashed worker's `claimed` or `running` jobs stay stuck forever | `worker.ts` (documented in design-decisions) | Lost jobs |
| B5 | The timeout uses `Promise.race`. The handler keeps running after the timeout, and its timer is never cleared | `worker.ts:209-218` | Zombie work; the timer keeps the event loop alive |
| B6 | Idempotency is check-then-insert. Two concurrent requests both pass the check, and the second hits the unique index and returns 500 | `routes/jobs.ts:99-113` | 500 instead of the deduplicated job |
| B7 | A job's `max_attempts` is stored but ignored. The worker re-reads the queue's policy at failure time | `worker.ts:251` | Per-job override is impossible; changing the policy mid-flight surprises users |
| B8 | Cron jobs are inserted with `priority: 0` and `max_attempts: 5` hard-coded, ignoring the queue's policy | `worker.ts:328-332` | Inconsistent behaviour |
| B9 | `JWT_SECRET` silently falls back to `'dev-secret-change-me'`. Project `api_key` is generated with `Math.random` and never used for auth | `middleware/auth.ts:4`, `routes/projects.ts:80` | Insecure default; API keys are decorative |
| B10 | Every heartbeat inserts a row into `worker_heartbeats` and nothing ever expires them | `worker.ts:62` | Unbounded collection growth |
| B12 | `init-mongo.js` uses `$ne` in `partialFilterExpression`, which MongoDB rejects. mongosh stops at the first error, so the claim, idempotency, batch and throughput indexes after it were probably never created | `db/init-mongo.js:42-51` | Slow claims; the idempotency uniqueness that B6's fix relies on is missing |
| B11 | If graceful shutdown hits its 30s deadline, the worker exits and leaves running jobs `running` | `worker.ts:373-385` | Same as B4 |

## 5. Approaches considered

1. **Harden in place on MongoDB, then add HTTP jobs (chosen).** Keep the
   current layout. Fix the bugs with leases and fencing tokens, a
   Mongo-based leader lock for cron, and an atomic per-queue slot counter.
   Add `http` as the main job type.
   *Trade-off:* throughput is limited to Mongo polling, roughly hundreds of
   jobs per second, which is fine for the target user. It reuses
   everything and keeps the owner's own engineering visible.
2. **Move to PostgreSQL with `FOR UPDATE SKIP LOCKED`.** This is the
   cleanest queue primitive, and the original schema was Postgres. It was
   rejected because it throws away the working Mongo code, data model, seed
   script and dashboard queries, and the result would be a rewrite rather
   than an improvement.
3. **Put BullMQ or Redis under the API.** This is faster and push-based.
   It was rejected because it adds a second piece of infrastructure and
   hands the interesting reliability logic to a library, which works
   against the goal of showing the owner's own engineering.

**Decision:** Approach 1. The owner delegated the "how" ("do what you feel
is right"), so the pick is the designer's call, made for the reasons above.

For the "real work" model, the choice was between **A (Relay calls your
URL)** and **B (your app runs workers through an SDK)**. **A** was chosen:
it works with any language, needs nothing installed, and is the fastest
path to real use. B is deferred.

## 6. Design

### 6.1 Job lifecycle (revised)

```
            create (run_at > now)            create (run_at <= now)
                 │                                   │
                 ▼                                   ▼
            [scheduled] ──(run_at reached)──►    [queued] ◄────────────┐
                                                     │ claim (lease)    │ retry_at reached
                                                     ▼                  │
              cancel ◄── any non-terminal ──    [running] ──fail──► [retrying]
                                                  │    │                │ attempts exhausted
                                       succeed ◄──┘    └─lease expired──┘   ▼
                                          ▼             (reaper requeues) [dead_letter]
                                     [completed]
```

- **Cancel:** allowed from `scheduled`, `queued`, `retrying` and `running`.
  Cancelling a `running` job is a fenced transition to `cancelled` made by
  the API. Because the API made that transition, it also decrements
  `running_count`. The worker's next lease renewal (every `lease_ms / 3`,
  capped at 5s) fails its fenced update, so the worker aborts the handler
  and releases nothing. The HTTP request may already have been delivered.
  The docs say cancel is best-effort for jobs that are running.
- `scheduled` stays as a status, because it is visible and useful in the
  UI. Fix for B1: the **claim query itself** treats a `scheduled` job whose
  `run_at <= now` as claimable (`status ∈ {queued, scheduled, retrying}`
  and `run_at <= now`), and the claim index is extended to match. There is
  no separate promoter process, and so no extra moving part.
- The separate `claimed` step goes away. The claim moves the job directly
  to `running` with a lease. The `claimed` status stays in the type list so
  old data still renders, but new code never writes it. The migration moves
  existing `claimed` jobs to `queued`.

### 6.2 Leases and fencing (B4, B11)

Each claim atomically sets:
- `lease_owner` (worker id)
- `lease_expires_at = now + lease_ms`, where `lease_ms` is the job's
  effective timeout plus a 30s grace period. The effective timeout is
  **snapshotted onto the job at creation** as `timeout_ms`. The claim uses
  an aggregation-pipeline update (`$add: ['$$NOW', '$timeout_ms', 30000]`)
  so the lease is set in the same atomic step.
- `fence`, which is incremented by `$inc` on every claim

All later writes for that attempt (completion, failure, retry scheduling,
DLQ move and lease renewal) are conditional updates filtered on
`{ id, fence: <my fence>, status: 'running' }`. If `matchedCount === 0`, the
worker has been superseded: it logs this, discards its result and does
nothing else. This guarantees that a slow worker that comes back can never
overwrite a reassigned job.

- **Lease renewal:** while a job runs, the worker extends
  `lease_expires_at` every `lease_ms / 3`, using the same fenced update.
- **Reaper:** runs in every worker every 10s. It finds
  `{ status: 'running', lease_expires_at: { $lt: now } }` (limit 100) and
  then, for each job, makes a **fenced** conditional update
  (`{ id, fence, status: 'running' }`). That update moves the job to
  `retrying` with `run_at = now` and counts the lost attempt as failed, with
  `error: 'lease expired (worker lost)'`. If attempts are exhausted, it
  dead-letters the job instead and writes `dead_letter_entries`. Only the
  reaper whose fenced update matched does the follow-up work: it closes the
  execution row and decrements the queue's `running_count`. This makes the
  reaper safe to run in every worker without a leader.
- **Execution record:** a `job_executions` row left `running` by a dead
  worker is closed by the reaper with `status: 'lost'`.
- **Shutdown deadline (B11):** when the deadline passes, the worker aborts
  its in-flight handlers using `AbortController` (see 6.5) and releases
  their leases (`status: 'queued'`, without using up an attempt) before it
  exits.

**Guarantee stated in the README:** at-least-once delivery. A job can run
more than once if a worker loses its lease mid-run, so receivers should be
idempotent. Every HTTP delivery includes a stable `Relay-Job-Id` and a
`Relay-Attempt` header for that purpose.

### 6.3 Atomic per-queue concurrency (B3)

A new field `queues.running_count` acts as a slot counter.

- **Claim, step 1, reserve a slot:**
  `queues.findOneAndUpdate({ id, is_paused: false, $expr: { $lt: ['$running_count', '$concurrency_limit'] } }, { $inc: { running_count: 1 } })`.
  If nothing matches, skip the queue.
- **Claim, step 2, take a job** with the fenced claim in 6.2. If no job is
  available, give the slot back with `$inc: -1`.
- Every exit from `running` (complete, fail, reap, release or cancel)
  decrements the counter. Only the party whose fenced transition out of
  `running` matched does the decrement, so a slot is never released twice
  or not at all.
- **Drift repair:** a worker that crashes between steps 1 and 2 leaks a
  slot. Each slot reservation records `{ worker_id, reserved_at }` in a small
  `queue_slot_reservations` collection, and that record is deleted once the
  claim succeeds or the slot is returned. The reaper deletes reservations
  older than 60s whose worker heartbeat is stale and decrements the counter
  for each one it deletes. There is **no blind count-and-set recompute**,
  because that would race with live claims and break the guarantee.

This uses two single-document atomic operations. It needs no multi-document
transactions and so works on a standalone mongod. That matters because the
README supports local single-node Mongo, where transactions are unavailable.

### 6.4 Exactly-once cron materialization (B2, B8)

For each due template, with `T` being the tick, i.e. the `next_run_at`
value that was read:
1. **Insert first.** Insert the job with the deterministic idempotency key
   `cron:<template_id>:<T ISO>`. If the unique index raises duplicate key
   `11000`, another worker already created it. Treat that as success and
   continue.
2. **Then advance.**
   `scheduled_jobs.updateOne({ id, next_run_at: T }, { $set: { next_run_at: <next>, last_run_at: now } })`.
   If no document matches, another worker already advanced the template.

A crash between steps 1 and 2 leaves the template due. The next pass
retries step 1, which deduplicates, and then advances. Ticks are never lost
and never doubled. This takes the place of a leader lock: it is simpler,
and it is safe with any number of workers.

- Missed ticks while everything was down: run **at most one** catch-up job
  per template, then jump to the next future tick. This is the common
  default and is documented. A per-template `catch_up: 'one' | 'none'`
  field is left to the builder (see 8).
- Cron jobs inherit the queue policy's priority and `max_attempts`, and
  templates may override both (B8).
- Optional `timezone` field on templates, passed to cron-parser (`tz`).
  The default is UTC, as today.

### 6.5 Timeouts that actually stop work (B5)

The handler signature gains `signal: AbortSignal` in `JobContext`. The
worker creates an `AbortController` for each attempt and aborts it when the
timeout fires, the lease is lost (a renewal's fenced update matches nothing)
or the worker shuts down. The timer is cleared in `finally`. The `http`
handler passes `signal` to `fetch`, so the request is really cancelled.
`sleep` honours the signal.

**Timeout precedence**, resolved once at creation and stored as
`job.timeout_ms`: the top-level `timeout_seconds` on the create request,
then `payload.timeout_seconds` for `http` jobs (accepted for convenience
and copied to the top level), then `queue.default_timeout_seconds`, then
300s. The maximum is 900s.

### 6.6 The `http` job type (the headline feature)

Payload schema, validated with zod when the job is created:

```jsonc
{
  "url": "https://api.example.com/hooks/send-invoice",   // required
  "method": "POST",                    // GET|POST|PUT|PATCH|DELETE, default POST
  "headers": { "X-Tenant": "acme" },   // optional, string values only
  "body": { "invoice_id": 42 },        // optional, any JSON; sent as application/json
  "timeout_seconds": 30                // optional, overrides queue default, max 900
}
```

Delivery behaviour:
- Headers added by Relay: `Relay-Job-Id`, `Relay-Attempt`, `Relay-Queue`,
  `Relay-Timestamp` (unix seconds) and `Relay-Signature`.
- **Signing:** `Relay-Signature: v1=<hex HMAC-SHA256(signing_secret, "<timestamp>.<raw body>")>`.
  Each project has a `signing_secret`, generated with `crypto.randomBytes`
  and rotatable from Settings. During rotation, the old secret stays valid
  for 24h and both signatures are sent, comma-separated. The receiver docs
  include a 15-line verification snippet in Node and Python.
- **Outcome rules:**
  - `2xx` → completed. The status, the first 4KB of the response body and
    the duration are saved as the result.
  - `429`, `5xx`, network error or timeout → retryable failure.
  - A `Retry-After` header (seconds or HTTP date) on 429 or 503 overrides
    the backoff delay, capped at the policy's `max_delay_seconds`.
  - Other `4xx` → **non-retryable**: the job goes straight to dead-letter
    with reason `non_retryable_status`. The receiver can also force this
    with a `Relay-No-Retry: true` response header.
- **SSRF guard (anti-goal):** the outbound request uses an undici `Agent`
  whose `connect.lookup` resolves the hostname, checks **every** resolved
  address and connects only to a checked address. This pins the IP, so DNS
  rebinding between check and connect is not possible. It refuses loopback, private
  (RFC1918), link-local, CGNAT and metadata addresses (169.254.169.254) and
  non-http(s) schemes. Developers who need localhost can opt out with
  `RELAY_ALLOW_PRIVATE_TARGETS=true`, which docker-compose dev sets. Redirects
  are not followed automatically. Each hop is re-checked, up to 3.
- The response body is stored truncated to 4KB, and the request body is
  capped at 256KB when the job is created.

The other built-in handlers (`sleep`, `log_message`, `fail_randomly`) stay
for demos and tests. The old `http_request` keeps its **current behaviour**
(defaults to GET, no body, all non-2xx retryable, unsigned). It is marked
deprecated in the docs and gains only the SSRF guard and the abort signal,
so existing jobs and templates don't change behaviour silently.

### 6.7 Retries (B7 and an addition)

- The retry policy is **snapshotted onto the job at creation**
  (`job.retry: { strategy, base_delay_seconds, max_delay_seconds, max_attempts }`),
  so changing a queue policy affects only new jobs. Per-job overrides are
  allowed in the create request.
- Add **jitter**: the exponential and linear strategies apply ±20% full
  jitter so that retries don't all land at once. `computeRetryDelaySeconds`
  takes an injectable `random` function so tests stay deterministic.

### 6.8 Application auth: project API keys (G4, B9)

- New header: `Authorization: Bearer rk_live_<32 bytes base62>`. Only a
  SHA-256 hash is stored (`projects.api_key_hash`), plus a visible prefix
  for the UI. The full key is shown once, at creation or rotation.
- **Existing keys are not carried over.** They were generated with
  `Math.random` and were never used for auth. The migration `$unset`s
  `projects.api_key`, drops its unique index and creates a unique **partial**
  index on `api_key_hash` (`{ $type: 'string' }`). Projects start with no
  key until one is generated in Settings. The dashboard's project responses
  stop returning `api_key` and return `api_key_prefix`, or null.
- A new **public API** is mounted at `/v1`. It is scoped to the key's
  project, so callers never pass an org or project id:
  - `POST /v1/queues/:queueName/jobs` creates a job with the same body as
    today plus `run_at`, `delay_seconds`, `idempotency_key`, `retry` and
    `timeout_seconds`. Auto-creating the queue is **not** done: an unknown
    name returns 404 with a clear message.
  - `POST /v1/queues/:queueName/jobs/batch`
  - `GET /v1/jobs/:id` and `POST /v1/jobs/:id/cancel`
  - `POST /v1/schedules`, `GET /v1/schedules`, `PATCH /v1/schedules/:id` and
    `DELETE /v1/schedules/:id` for cron templates
  - The `Idempotency-Key` request header is accepted as an alias of `idempotency_key`.
- The existing `/api/*` dashboard routes keep JWT auth and are unchanged
  except for the bug fixes.
- `JWT_SECRET` is required at startup, and both processes refuse to start
  without it, except under `NODE_ENV=test`.
- A basic fixed-window rate limit on `/v1` per API key, stored in Mongo,
  defaulting to 50 req/s and configurable by an env var.

### 6.9 Idempotent creation (B6)

Insert first. On duplicate-key error `11000`, fetch and return the existing
job with `200` and `deduplicated: true`. This depends on the unique partial
index `{ queue_id: 1, idempotency_key: 1 }`, which today is defined with an
invalid `$ne` filter (B12). The migration drops any existing index with that
key pattern and recreates it with `partialFilterExpression: { idempotency_key: { $type: 'string' } }`.
The `batch_id` index is fixed the same way. Before building the unique
index, the migration also reports any existing duplicates (data written
while the index was missing) and nulls out their keys.

### 6.10 Queue rate limiting (new, small)

An optional `queues.rate_limit: { max: number, per_seconds: number }` field
caps job starts per window, not just concurrency. This protects a fragile
downstream API, which is the most-asked-for feature in HTTP schedulers. It
is implemented with the same reserve-a-slot pattern as 6.3, using a token
bucket stored on the queue document: `tokens` plus `refilled_at`, refilled
inside a single `findOneAndUpdate` with an aggregation-pipeline update.

### 6.11 Observability

- `GET /metrics` returns Prometheus text format: jobs by status per queue,
  claim latency, execution duration histogram, retries, DLQ moves, reaped
  leases and worker count. Workers expose their own `/metrics` on
  `WORKER_METRICS_PORT`, default 9464.
- Structured JSON logs (keep the current style) include `job_id`, `fence`
  and `worker_id`.
- `worker_heartbeats` gets a TTL index of 24h (B10).
- `GET /health` checks the Mongo ping, and a separate `GET /ready` reports
  readiness.

### 6.12 Dashboard changes (minimal; no redesign)
- Settings: API key create and rotate (show once), signing secret rotate,
  and a copyable `curl` example.
- Queue detail: shows the rate limit, timeout default, and `running_count`
  against the limit.
- Job detail: shows each attempt's HTTP status, response snippet, duration
  and fence, and labels lost or reaped attempts.
- Create-job modal: a form for the `http` type (URL, method, headers, body).
- Live updates: replace polling with **Server-Sent Events** for the job
  detail and overview pages only. The API polls Mongo once on behalf of all
  connected clients, or uses change streams when a replica set is available,
  and falls back to polling. Other pages keep polling. *(This is the item to
  cut first if time is short.)*

### 6.13 Packaging and docs
- `docker-compose.yml`: mongo (single-node **replica set**, so change
  streams and transactions are available if needed later), api, worker ×2,
  client (built and served by nginx) and a tiny `echo-receiver` service that
  verifies signatures and randomly returns 500s, for demos.
- Dockerfiles for server (one image, two commands) and client.
- `server/src/migrate.ts`: creates indexes (replaces the reliance on
  `mongosh init-mongo.js`), backfills `running_count`, `fence: 0`, retry
  and timeout snapshots, applies the API key changes (6.8) and the index
  fixes (B12), and moves `claimed` jobs to `queued`. It
  is idempotent.
- README rewritten around the new positioning: a quickstart, a "delivery
  guarantees" section, the signature verification snippet and the chaos
  test results. `db/init-mongo.js` is removed in favour of `npm run migrate`.
  `docs/design-decisions.md` is updated: the "crashed workers
  aren't detected" section becomes "how lease, fencing and reaper work".
- GitHub Actions CI runs typecheck, lint, unit tests and integration tests
  against a `mongo:7` service container.
- The old `before.txt` and `after.txt` stay. The university reports
  (`SOFTWARE_METRICS_REPORT.md` and `FT1_KIWI_TCMS_REPORT.md`) move to
  `docs/reports/`.

### 6.14 Testing strategy
- **Unit tests:** retry math with jitter, signature generation and
  verification, SSRF address classification, `Retry-After` parsing and
  cron next-tick and catch-up logic.
- **Integration tests** (Jest, real Mongo through `mongodb-memory-server`
  in replica-set mode locally and the `mongo:7` service in CI): one
  regression test per bug B1 to B12, written to fail on the current code
  first. Examples:
  - B2: start 5 scheduler loops concurrently against one due template and
    assert exactly 1 job is created.
  - B3: with `concurrency_limit: 2` and 10 claimers racing, assert that
    running never exceeds 2.
  - B4: claim a job, simulate a crash (stop renewing), advance past the
    lease, run the reaper, then let the "zombie" try to complete and assert
    its write is rejected by the fence.
- **HTTP delivery tests:** a local test server checks the signature,
  2xx/4xx/5xx/429 handling, `Retry-After`, timeout abort and the SSRF guard.
- **Chaos script** (`scripts/chaos.ts`): enqueue 2,000 `http` jobs to the
  echo receiver, run 3 workers, `kill -9` a random worker every 5s, then
  assert that every job is completed or dead-lettered, that no job is lost,
  and that the duplicate-delivery count is reported. The output goes in the
  README.

## 7. Delivery order (each step is a reviewable unit)

1. Test harness: integration setup with real Mongo, plus CI.
2. Correctness core: B12 first (indexes via `migrate.ts`), then B1, B3, B4, B5, B6, B7, B10, B11 (leases, fencing,
   reaper, abort, slot counter, idempotency, policy snapshot, TTL), plus
   `migrate.ts`.
3. Exactly-once cron: B2, B8 and timezone.
4. The `http` job type, signing, outcome rules and SSRF guard.
5. Project API keys, the `/v1` public API and the required `JWT_SECRET` (B9).
6. Queue rate limiting.
7. Metrics, health and readiness.
8. Dashboard additions (Settings, the http form, job attempt detail), then SSE.
9. Docker Compose with the echo receiver, the chaos script, the README
   rewrite and the design-decisions update.

## 8. Left to the builder
- Exact module layout under `server/src/` (suggested: `core/claim.ts`,
  `core/lease.ts`, `core/reaper.ts`, `core/cron.ts`, `delivery/http.ts`,
  `delivery/signing.ts`, `delivery/ssrf.ts`, `api/v1/*`), as long as each
  reliability concern is one readable file.
- Prometheus client library choice (`prom-client` is fine).
- Token-bucket math details and the exact lease grace value.
- Whether to add the `catch_up` field on cron templates.
- Choice of SSE implementation details and whether change streams are used
  when available.
- Lint setup for the server. The client already uses oxlint, so reuse it
  if that's convenient.

## 9. Calls made by the designer (owner to check)
- Approach 1 (harden on MongoDB) and Option A (Relay calls your URL) were
  both picked on the owner's delegation.
- Existing project `api_key` values are discarded, not migrated.
- Running jobs can be cancelled, best-effort.
- `http_request` keeps its old behaviour and is deprecated, not aliased.
- At-least-once delivery, not exactly-once, is the stated guarantee.
- SSE live updates are the first item to cut if time runs short.

## 10. Addendum: incident and security review (2026-12-11, after approval)

Two independent reviews were run after the owner approved the design: an
incident-scenario review and a security review. Each item below is now a
requirement, and it overrides any earlier text it conflicts with.

### 10.1 Reliability
- **R1. Slot reservations live as long as the job.** `queue_slot_reservations` is keyed by
  `job_id` (unique), created at reservation time (with a provisional id, then
  re-keyed when the claim succeeds) and deleted only *after* the
  `running_count` decrement. The reaper repairs two cases:
  - reservations whose job is no longer `running`: decrement once and delete
  - reservations from dead workers with no job attached
  A `relay_slot_drift` gauge reports `running_count − actual`. The chaos
  run must end with every queue at `running_count == 0`.
- **R2. Upgrade order.** Stop all v1 workers, run `migrate`, then start the
  v2 workers. `migrate` writes `meta.schema_version = 2`, and v2 workers
  refuse to start without it. `migrate` also backfills `lease_expires_at = now`
  on `running` jobs, so they are reaped straight away.
- **R3. Shutdown versus Docker SIGKILL.** Compose sets `stop_grace_period: 40s`.
  Lease releases at shutdown increment `release_count`. After 3 releases, the
  next release counts as a failed attempt.
- **R4. Large responses.** Response bodies are read as a stream and reading
  stops at 4KB. A test uses a receiver that sends an endless body.
- **R5. Token bucket.** A token is taken only *after* a job is successfully
  claimed, inside the same reserve-then-claim sequence. If the job claim comes
  back empty, the token is returned. Test: with a 10/s limit, an empty queue
  is polled for 10s, then the first 10 jobs start immediately.
- **R6. Lease renewal errors.** A renewal aborts the handler **only** when
  `matchedCount === 0` (the worker has been fenced out). A thrown error is
  treated as transient and logged, and the worker keeps going. Test: pause
  Mongo for 3s during a run.
- **R7. One clock.** Every lease and `run_at` comparison in claim, renewal and
  reaper queries uses the database clock (`$expr` with `$$NOW`), never the
  worker's `new Date()`.
- **R8. Batch idempotency.** Batch creation uses `insertMany({ ordered: false })`.
  `writeErrors` with code 11000 are returned as rows marked `deduplicated`.
- **R9. Cron edge cases.**
  - The cron expression and timezone are validated on create and patch.
  - A template that throws is skipped and counted in `relay_template_errors`.
  - The stuck-template metric fires when `next_run_at < now − 2 ticks`.
  - DST unit tests cover `America/New_York`.
  - Changing `queue_id` is rejected; delete the template and create a new one.
- **R10. Idle polling.** Before reserving a slot, a worker checks cheaply
  that the queue has a runnable job (`findOne`, projecting only `_id`). A
  `relay_claim_attempts_total` / `relay_claims_total` metric pair is added.
- Further metrics: `relay_lease_renewal_errors{kind=fenced|transient}` and
  `relay_release_total`.
- Runbooks go in `docs/runbooks.md`: the upgrade, slot drift, and a poison
  job crashing workers.

### 10.2 Security
- **S1. No secret leaves in a project response.** Every project response
  uses an explicit allowlist of fields. A test asserts that
  `signing_secret`, `api_key_hash` and `api_key` never appear in any `/api`
  response.
- **S2. The SSRF guard stays on in compose.** Docker Compose keeps the guard
  enabled and sets `RELAY_ALLOWED_HOSTS=echo-receiver`. Turning the guard off
  entirely is possible only through `docker-compose.dev.yml`.
- **S3. Complete SSRF guard.** The guard classifies IP-literal hosts before
  connecting, using `ipaddr.js`. It blocks:
  - `0.0.0.0/8`, `::` and `::1`
  - `fc00::/7` and `fe80::/10`
  - IPv4-mapped IPv6 addresses
  - `64:ff9b::/96`
  - multicast and reserved ranges

  The deprecated `http_request` uses the same agent.
- **S4. Role checks on credentials.** Creating, rotating or deleting an API
  key or signing secret requires an org role of `owner` or `admin`.
- **S5. `/v1` tenant scoping.** Every id is resolved through its queue to
  `project_id === key.project_id`, and a mismatch returns **404**. Queue
  names are resolved by `{ project_id, name }`, which has a unique index.
  The schedule PATCH schema does not allow `queue_id`.
- **S6. User headers.** A user may not set `Relay-*`, `Host`,
  `Content-Length`, `Transfer-Encoding`, `Connection`, `Upgrade`, `TE` or
  `Proxy-*`. Header names must be RFC 7230 tokens and values may not contain
  CR or LF; both are checked when the job is created. Relay's own headers are
  merged last.
- **S7. Secrets at rest.**
  - `signing_secret` and `payload.headers` values are encrypted with
    AES-256-GCM, using `RELAY_ENCRYPTION_KEY` (required, 32 bytes).
  - API responses and logs show header values as `"••••"` when the header
    name matches `/auth|token|key|secret|cookie/i`.
  - Dead-letter entries keep the encrypted form.
- **S8. Worker data and registration.**
  - `/api/workers*` is limited to org owners and admins.
  - `ALLOW_REGISTRATION` defaults to `false` once one user exists.
  - The deployment model is documented as one organization per install,
    for multi-team use within a company.
- **S9. Auth details.**
  - `jwt.verify` is called with `{ algorithms: ['HS256'] }`.
  - `JWT_SECRET` must be at least 32 bytes.
  - The receiver snippet uses `timingSafeEqual`, allows at most 5 minutes of
    timestamp difference, and accepts any `v1=` entry.
  - The signature covers the exact bytes sent, with an empty string for
    requests that have no body.
- **S10. HTTP hardening.**
  - `express.json({ limit: '1mb' })` on `/api`. On `/v1`, 300KB for a single
    job and 5MB for a batch.
  - Rate limits on `/api/auth/*`.
  - CORS on `/api` is limited to `DASHBOARD_ORIGIN`.
  - `helmet` is added.
  - `/metrics` requires `METRICS_TOKEN` or binds to an internal interface
    only.
