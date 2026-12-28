# Design Decisions

Relay started as a deliberately basic scheduler: every piece of
reliability-critical logic (claiming, retries, DLQ, graceful shutdown) in one
file you could read top to bottom. Version 2 keeps that goal but moves the
logic out of the old 400-line `worker.ts` into small modules under
`server/src/core/`, each starting with a comment that states the one invariant
it protects. Below are the trade-offs behind the current design.

## MongoDB as the only infrastructure dependency

**Decision:** No Redis, no RabbitMQ/Kafka, no separate lock/coordination
service — just MongoDB, used both as the system of record and as the queue
itself, via `findOneAndUpdate` atomic status transitions.

**Why:** MongoDB's document-level locking makes `findOneAndUpdate` genuinely
atomic. When two workers race to claim the same job, the first writer to
flip `status: 'queued' → 'claimed'` wins and gets the document back; the
second writer's query finds no matching document (because `status` is no
longer `queued`) and returns null. This is a real, production-grade
concurrency primitive — exactly the approach used by MongoDB-backed queue
libraries like Agenda and Mongoose-Queue.

**Trade-off:** A PostgreSQL `SELECT ... FOR UPDATE SKIP LOCKED` or a
dedicated message broker would give higher throughput at very high job
volumes and push-based delivery (no polling latency). For this project's
scope, the 2-second poll interval's latency is a completely acceptable cost
for not running a second piece of infrastructure. If throughput became the
bottleneck, the poll loop is the one piece of the worker you'd swap out
first — everything downstream of "here is a claimed job" stays the same.

## Worker and API server are separate processes, single codebase

**Decision:** `src/index.ts` (API) and `src/worker.ts` (worker) are two
entrypoints in the same TypeScript project, sharing the retry/handler logic,
rather than either being merged into one process or split into separate
repos/packages.

**Why:** Job execution needs to scale independently of API request volume —
a burst of slow jobs shouldn't be able to starve API responsiveness, and
vice versa. Separate processes (potentially separate machines) solve that.
Sharing a codebase avoids the overhead of a second `package.json`/CI
pipeline/versioning scheme for what is, at this scope, a small amount of
shared logic.

**Trade-off:** At much larger scale you'd likely want the worker split into
its own deployable package with its own dependency tree (it doesn't need
`express` or `cors`, for instance), so the two can be released and scaled
completely independently. Not worth the ceremony here.

## Leases, fencing and the reaper

**Decision:** A running job holds a lease. A worker that stops renewing it
loses the job to a reaper, and a counter called the fence keeps a late worker
from overwriting what happened in the meantime.

**How it works** (`core/claim.ts`, `core/lease.ts`, `core/attempt.ts`,
`core/reaper.ts`):

- Claiming is one `findOneAndUpdate` with a pipeline update. It picks a due job
  (`queued`, `scheduled` or `retrying`), sets `status: running`, adds 1 to
  `fence`, and sets `lease_expires_at` to the database's `$$NOW` plus the job
  timeout plus 30 seconds.
- While the attempt runs, the worker renews the lease every
  `min((timeout + 30 s) / 3, 5 s)`. The renewal is filtered on
  `{ id, fence, status: 'running' }`. If it matches nothing, the job was reaped,
  cancelled or claimed again, and the worker aborts the handler through its
  `AbortSignal` and writes nothing. If the renewal throws (Mongo is slow for a
  moment), that is treated as transient and retried on the next tick. Only a
  real "no match" answer stops the work.
- Every way an attempt can end (completed, failed, released at shutdown, lost) is
  one update filtered on the same `{ id, fence, status: 'running' }`. Only the
  writer whose update matched does the follow-up: closing the execution row,
  releasing the queue slot, writing the dead letter entry. A worker that was
  paused for a minute and wakes up holding fence 3 on a job that is now at
  fence 4 matches nothing and changes nothing.
- Every worker runs a reaper every 10 seconds. It finds `running` jobs whose
  lease has passed and ends each attempt as `lost`, which is a retryable
  failure under the job's own retry policy. Two reapers racing on the same job
  are sorted out by the same fenced update.
- Every time comparison involving a lease or `run_at` uses the database clock
  (`$$NOW` inside the query). A worker's own clock is never compared with a
  lease, so a worker with a skewed clock cannot steal or hoard jobs.
- On SIGTERM a worker stops claiming and waits up to 30 seconds for running
  jobs. Whatever is left is aborted and released back to the queue without using
  up an attempt. A job released three times counts the next release as a failure,
  so a job that keeps outliving shutdowns cannot loop forever. Compose gives the
  worker a 40 second `stop_grace_period` so Docker does not SIGKILL it first.

**Why the earlier approach was dropped:** the first version left crashed jobs
stuck and relied on an operator to retry them, because a naive watchdog is the
classic way to create double execution: a slow worker looks identical to a dead
one. The lease plus the fence is what makes it safe to act on that suspicion.
The reaper may be wrong about a worker being dead, and when it is, the worker's
late write is rejected.

**Trade-offs:**

- Recovery is slow by design. A killed worker's job waits for its lease to run
  out: the timeout plus 30 seconds since the last renewal. With the default
  300 s timeout that is up to about 5.5 minutes. In the chaos run this showed up
  as a p95 create-to-complete time of 374 s with a worker killed every 5 s.
  Shorter `timeout_seconds` on a queue or job means faster recovery.
- The fence protects Relay's own records. It cannot recall an HTTP request that
  already left. If a worker is fenced out while its request is in flight, the
  receiver may see that delivery and then the retry. This is why delivery is
  at-least-once and why receivers must dedupe on `Relay-Job-Id`.
- A handler that ignores its `AbortSignal` cannot be stopped. Its slot is freed
  at timeout, so concurrency can briefly exceed the limit. The built-in handlers
  all honor the signal.

## Why insert-then-advance for cron

**Decision:** A cron template with `next_run_at = T` becomes a job in two steps
(`core/cron.ts`): first insert the job with the idempotency key
`cron:<template id>:<T as ISO time>`, then advance `next_run_at` with an update
filtered on `next_run_at: T`.

**Why:** Every worker runs the scheduler loop, so several of them see the same
due template at once. The unique index on `(queue_id, idempotency_key)` turns
step 1 into "the first insert wins, the others dedupe". The filter on step 2
makes the advance succeed once. The result is one job per tick however many
schedulers race. The old code read the template and inserted without either
guard, so two workers could each insert a job.

The order matters. Advancing first and inserting second would lose a tick if
the process died between the two. Inserting first means a crash leaves the job
created and the template not yet advanced, and the next pass repeats the insert
(a no-op dedupe) and then advances. No transaction is needed.

Other rules that came out of this:

- The next tick is computed before anything is inserted. A template with a
  broken expression or zone is counted in `relay_template_errors_total` and
  skipped, rather than failing the same insert on every pass.
- Cron and timezone are validated when a template is created or changed. An
  expression that never fires (`0 0 30 2 *`) or an unknown zone is a 400.
- A template that fell behind (workers were down) produces one catch-up job, and
  its next tick is the first one strictly after now. It does not replay every
  missed tick.
- When clocks fall back, an expression that pins specific hours fires once, not
  twice. One that matches every hour keeps firing every real hour.

**Known limits:** `*/15 1 * * *`-style expressions (a fixed hour with several
minutes) can still repeat during the repeated hour on a fall-back night. A
template that is permanently broken is retried on every scheduler pass, so many
of them can slow the pass down; the `relay_template_stuck` gauge shows templates
that are overdue.

## Why a slot counter instead of transactions

**Decision:** A queue's concurrency limit is enforced with a counter,
`queues.running_count`, and one reservation document per running job in
`queue_slot_reservations`. There are no multi-document transactions.

**Why:** The first version counted running jobs and then claimed separately, so
two workers could both see "4 of 5" and both claim. The fix needs "check the
limit and take a slot" to be one atomic step. A conditional increment does that
on a single document:

```
updateOne({ id: queue, is_paused: false, $expr: { $lt: [running_count, concurrency_limit] } },
          { $inc: { running_count: 1 } })
```

If it modified a document, the worker owns a slot. It then inserts a
reservation document and, after the claim, attaches the job id to it. Releasing
works the other way round: delete the reservation, and decrement the counter
only if that delete removed a document. The one invariant is that the counter
goes down once per reservation deleted, by whoever deleted it. A double release
deletes nothing and decrements nothing.

Transactions would need a replica set and would still serialize on the queue
document. A counter with a fenced, idempotent release works on a standalone
MongoDB too, and every step can be read on its own.

**The cost:** the counter and the reservation document are two writes, so a
worker killed between them leaves the counter off by one, and nothing points at
the leak. Three repairs close it:

1. The reaper releases reservations whose job is no longer running.
2. It releases provisional reservations (no job attached for 60 s) that belong to
   workers with no heartbeat for 30 s.
3. `reconcileSlotCounters` is the safety net for what the first two cannot see.
   It compares `running_count` with the number of reservation documents. A
   difference is only a suspicion, because a healthy worker looks like that for a
   millisecond. The suspicion is stored in `slot_audits`. Only when the same pair
   of numbers has been seen continuously for 120 seconds does one worker (the
   winner of a `findOneAndDelete` on the audit) correct the counter with a
   compare-and-set. It fixes both directions: a high counter wastes capacity, a
   low one over-admits.

So "exactly once" holds per operation and eventually across crashes, not
instantly. `relay_slot_drift` reports the difference on every scrape. A queue
can sit a minute or two short of capacity after a worker is killed at the wrong
moment. The chaos run ends with every queue at `running_count` 0 and no drift. (An earlier chaos run did catch a rare counter leak of exactly this kind; the reconcile pass exists because of it.)

## SSRF guard

**Decision:** Relay makes requests to URLs that users supply, so every outbound
request goes through a guard (`delivery/ssrf.ts`). Private targets are blocked
by default.

**Two layers**, because one is not enough:

- Before any I/O, `assertUrlAllowed` checks the URL: only `http` and `https`, no
  username or password, no `localhost` names, and for an IP-literal host the
  address must be public. The URL parser has already normalized decimal, octal
  and hex spellings of IPv4, so `http://2130706433/` is seen as `127.0.0.1`.
- At connect time, a custom DNS lookup resolves every address for the host,
  rejects the request if any of them is blocked, and hands the socket the first
  address it checked. The address that was validated is the address that is
  dialed, so a DNS rebinding between check and connect cannot swap it. IP
  literals skip the lookup, which is why the first layer exists.

What counts as public is `unicast` only, via `ipaddr.js`. That excludes
loopback, private (`10/8`, `172.16/12`, `192.168/16`), link-local, unique-local
(`fc00::/7`), carrier-grade NAT, multicast, reserved, `0.0.0.0/8`, the cloud
metadata addresses and IPv4-mapped IPv6 forms of all of those. An address it
cannot parse is blocked.

**Redirects** are not left to the HTTP client. Relay follows 307 and 308 itself,
up to 3 hops, and runs the full check on every target before connecting. A public
URL that redirects to `http://169.254.169.254/` fails as `ssrf_blocked` with no
request to the private address. 301, 302 and 303 are not followed at all,
because they turn a POST into a GET and the receiver would never get the event.
User-supplied headers are dropped when a redirect changes origin, so an
`Authorization` header does not follow a redirect to another host.

**Escape hatches:** `RELAY_ALLOWED_HOSTS` exempts named hosts (the compose demo
uses `echo-receiver`). `RELAY_ALLOW_PRIVATE_TARGETS=true` allows private
ranges but keeps link-local and metadata addresses blocked; only an explicit
allowed host unblocks those. A warning is logged when it is on.

**What it does not do:** it does not restrict ports on public hosts, the host
allowlist ignores ports, and a receiver that echoes request headers into its
response body will have them stored in the job's 4 KB response snippet. It
protects Relay's network position, not what you choose to send to a public host.

## Polling instead of WebSockets for the dashboard

**Decision:** The React dashboard re-fetches on a `setInterval` (3-5 seconds
depending on the page) rather than subscribing to a WebSocket or SSE stream.

**Why:** Polling is dramatically simpler to build, debug, and reason about
— no connection lifecycle, no reconnect/backoff logic, no server-side
pub/sub fan-out to design. For a job scheduler where a few seconds of
staleness is completely acceptable (nobody needs sub-second updates on
"is my batch job done yet"), it's the right amount of engineering.

**Trade-off:** Higher constant request volume, and updates are not
instantaneous. The v2 plan included Server-Sent Events for the overview and
job pages, and it was cut to keep the scope on delivery guarantees. The
dashboard still polls. Real-time push would be the natural upgrade if it
needed to feel "live" for fast-moving operational monitoring.

## No arbitrary user code execution

**Decision:** Jobs reference a `type` string that maps to a handler function
registered in the worker's codebase (`src/jobs/handlers.ts`), rather than
accepting arbitrary code/scripts to execute.

**Why:** Executing arbitrary user-submitted code safely requires sandboxing
(containers, gVisor, WASM, etc.) that's a substantial project on its own and
orthogonal to what this assignment is evaluating. The handler-registry
pattern is also how most real job schedulers actually work in practice
(Sidekiq, BullMQ, Celery all work this way) — you deploy your worker fleet
with the handler code baked in, and jobs just carry a type + payload.

## What was deliberately left out (and why)

Per the assignment's own evaluation criteria — engineering quality over
feature count — the following bonus features were intentionally not
implemented, in favor of spending the time budget on making the core
lifecycle, concurrency handling, and documentation solid:

- **Workflow dependencies (DAGs)** — a real feature, but a genuinely separate
  subsystem (dependency graph resolution, partial-failure semantics) that
  would have doubled the scope without deepening the core reliability story.
- **A general-purpose distributed lock service** — claiming, leases and fencing
  are locking for jobs, and that is as far as it goes. (Per-queue rate limits
  and per-key API limits were added in v2.)
- **Queue sharding** — not meaningful at the scale a single-Postgres-instance
  system targets; see the ER diagram doc's performance-considerations
  section for what this would look like if job volume grew far past what a
  single Postgres instance could serve.
- **Full role-based access control** — organizations have `owner` / `admin` /
  `member` roles. Since v2 the credential routes (API key, signing secret) and
  the workers view require owner or admin, but most queue, job and project
  routes still only check *membership*. There is also no way to invite a second
  user into an organization; see the deployment model in `runbooks.md`.
- **AI-generated failure summaries** — genuinely useful, but adds an external
  API dependency (and cost) to a project whose core value is demonstrating
  scheduler mechanics, not LLM integration.
