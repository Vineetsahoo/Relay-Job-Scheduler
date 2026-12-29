# Architecture

## Overview

Relay has three independently-runnable components that all talk to a single
MongoDB database — there is no message broker and no separate lock service.
MongoDB itself provides atomicity (single-document `findOneAndUpdate` calls
with pipeline updates) and durability, which keeps the system simple to reason
about while still being safe under concurrent workers. There are no
multi-document transactions anywhere.

```mermaid
flowchart TB
    subgraph clients["Clients"]
        dash["Dashboard (React)"]
        api_client["API clients / scripts"]
    end

    subgraph api_tier["API Server (Express)"]
        auth["Auth routes<br/>(register/login, sessions)"]
        crud["Project / Queue / Job routes<br/>(validation, pagination, RBAC-lite)"]
        dashboard_routes["Dashboard routes<br/>(summary, throughput, recent)"]
        v1["/v1 public API<br/>(API key, rate limit, batch, schedules)"]
    end

    subgraph worker_tier["Worker Processes (N instances)"]
        direction TB
        poller["Poll loop<br/>(every POLL_INTERVAL_MS)"]
        claimer["Slot + fenced claim<br/>(counter, then findOneAndUpdate with a lease)"]
        executor["Concurrent executor<br/>(bounded by WORKER_CONCURRENCY)"]
        heartbeat["Heartbeat loop"]
        scheduler["Cron scheduler loop<br/>(every 15 s)"]
        reaper["Reaper loop<br/>(every 10 s)"]
    end

    db[("MongoDB<br/>single source of truth")]

    dash -->|REST + polling| api_tier
    api_client -->|"REST (API key)"| api_tier
    api_tier -->|reads/writes| db

    poller --> claimer --> db
    claimer --> executor
    executor -->|status, results, logs| db
    heartbeat -->|last_heartbeat_at| db
    scheduler -->|next_run_at, new job rows| db
    reaper -->|expired leases, slot repair| db
    db -.->|polled by| poller
```

## Component responsibilities

**API server** (`server/src/index.ts` + `routes/`)
Stateless Express app. Handles auth (cookie sessions), project/queue/job CRUD,
validation (Zod), pagination, and read-only dashboard aggregation queries.
Any number of instances can run behind a load balancer — it holds no
in-memory state, so horizontal scaling is a non-issue.

**Worker service** (`server/src/worker.ts`, with the logic in `server/src/core/`)
A separate process from the API server, deliberately — job execution
throughput needs to scale independently of API traffic, and a slow job
should never be able to block an API request. `worker.ts` only wires things
up; the `RelayWorker` class in `core/runner.ts` runs four loops on their own
timers:
- **poll loop** — reserves a queue slot, takes a rate-limit token if the queue
  has one, claims a job with a lease and executes it, bounded by
  `WORKER_CONCURRENCY`
- **heartbeat loop** — reports liveness to the `workers` collection
- **scheduler loop** (15 s) — turns due cron templates into real job documents
- **reaper loop** (10 s) — ends attempts whose lease expired, repairs leaked
  queue slots and reconciles the slot counters

Each running attempt also has a lease-renewal timer and a timeout timer, both
cleared when it ends. Every worker runs the scheduler and the reaper; the
fenced and idempotent writes make that safe. Each worker also serves `/health`
and `/metrics` on `WORKER_METRICS_PORT`.

**Public API** (`server/src/api/v1/`)
Mounted by the same API process under `/v1`. Authenticated with a project API
key, rate limited per key, and scoped to that key's project. It shares the job
creation path (`core/jobRequest.ts`) with the dashboard API.

**Dashboard** (`client/`)
A React SPA that talks to the dashboard API (`/api`). It polls (every 3–10s
depending on the page) rather than using WebSockets or Server-Sent Events —
see `design-decisions.md`. In the compose setup nginx serves it and proxies
`/api`, `/v1` and `/health` to the API, so the browser sees a single origin.

**Database**
MongoDB is the only stateful component. It is simultaneously the job
queue, the lock manager (atomic single-document updates), the results store,
and the audit log. See `er-diagram.md`. `server/src/migrate.ts` (`npm run
migrate`) builds the indexes and upgrades older data; the API and workers
refuse to start until the database is at the schema version they need
(currently 3).

## Job lifecycle

```mermaid
stateDiagram-v2
    [*] --> scheduled: run_at in the future
    [*] --> queued: run_at <= now
    scheduled --> running: claimed once run_at has passed
    queued --> running: claimed (fence + 1, lease set)
    retrying --> running: claimed once run_at (backoff) has passed
    running --> completed: handler resolves
    running --> retrying: attempt fails or lease expires, attempts remain
    running --> dead_letter: non-retryable failure or attempts exhausted
    running --> queued: released at shutdown (no attempt used)
    queued --> cancelled: user cancels
    scheduled --> cancelled: user cancels
    retrying --> cancelled: user cancels
    running --> cancelled: user cancels (best effort)
    dead_letter --> queued: user manually retries
    cancelled --> queued: user manually retries
    completed --> [*]
    dead_letter --> [*]
    cancelled --> [*]
```

The claim is a single update, so a job goes straight from `queued`,
`scheduled` or `retrying` to `running`. The `claimed` status still exists in
the schema, and the v1 to v2 migration moves any job found in it back to
`queued`, but v2 workers do not use it. `failed` is likewise kept as a status
value that a worker never leaves a job in: a failed attempt becomes `retrying`
or `dead_letter` immediately.

## Concurrency & reliability mechanisms

| Concern | Mechanism |
|---|---|
| No two workers claim the same job | One `findOneAndUpdate` with a pipeline update picks a due job, sets `running`, increments `fence` and sets the lease. MongoDB's document-level atomicity lets one writer win per document. |
| A worker crashes mid-job | The lease (`timeout + 30 s`) stops being renewed. Any worker's reaper ends the attempt as lost and the job is retried. See "Leases, fencing and the reaper" in design-decisions.md. |
| A slow or paused worker comes back after being reaped | Every write that ends an attempt is filtered on `{ id, fence, status: 'running' }`. A stale fence matches nothing, so the late write is dropped. |
| Queue-level concurrency limits are respected | A conditional increment of `queues.running_count` (only while below `concurrency_limit`) takes a slot before the claim; a reservation document backs each slot; releases are delete-then-decrement. A reconcile pass repairs counter drift after crashes. |
| Queue-level rate limits | A token bucket on the queue document, refilled and taken in one atomic pipeline update. A token is refunded on every path where no job ran. |
| Cron fires once per tick | Insert the job with a deterministic idempotency key, then advance `next_run_at` with a filter on the old value. |
| Retries don't hammer a failing dependency | Fixed/linear/exponential backoff with ±20% jitter on the last two, clamped to `max_delay_seconds`, honoring `Retry-After`. The policy is snapshotted on the job at creation. |
| Permanent failures don't get lost | Moved to `dead_letter_entries` with the final error, a reason, and the payload as stored (headers still encrypted). |
| Clock skew between machines | Lease, `run_at`, retry, rate-limit and reaper comparisons run on the database clock (`$$NOW`). |
| Graceful shutdown | `SIGTERM`/`SIGINT` stops polling and the scheduler, waits up to 30 s for in-flight jobs, then aborts and releases the rest and marks the worker `offline`. |
| Idempotency | Optional `idempotency_key` per queue behind a unique index: a repeated create returns the existing job (`200`, `deduplicated: true`), including under concurrent requests. |
| Unsafe targets | Every outbound request passes the SSRF guard; see design-decisions.md. |
