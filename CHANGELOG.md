# Changelog

## 2.1.0

A new website, a redesigned dashboard, and sign-in rebuilt on server-side sessions.

### Before you upgrade

- **Run `npm run migrate`.** The schema is now version 5, which adds the `sessions` indexes. Docker Compose does it for you.
- **Everyone signs in again once.** Tokens from 2.0 do not name a session and are refused.
- **The dashboard moved from `/` to `/app`.** Old addresses such as `/queues` redirect. `/login` is now `/sign-in`.
- Scripts that use a Bearer token from `/api/auth/login` keep working.

### Added

- The website at `/`, with How it works, Features, Proof, Quickstart and Docs pages. See [docs/website.md](docs/website.md).
- A sample dashboard at `/demo` that runs in the browser with made-up jobs and no account.
- Sessions in an `HttpOnly` cookie, with a list of signed-in devices, sign-out of other devices, and password change in Settings.
- `npm run reset-password` for a forgotten password.
- Endpoints: `/api/auth/config`, `/me`, `/logout`, `/logout-others`, `/sessions`, `/password`, and `/api/dashboard/recent`.
- A command palette in the dashboard (Ctrl K or ⌘ K).
- `CONTRIBUTING.md`, `LICENSE.md` and unit tests for the client.

### Fixed

- The overview showed payroll wording and controls that did nothing. It now shows only real numbers.
- Charts skipped hours in which nothing finished, so the time axis was wrong.
- Paging through a queue's jobs jumped back to page 1 on the next refresh.
- Page errors, such as a member opening Workers, left the screen empty. They now say what went wrong.
- Emails were case-sensitive at sign-in, and passwords longer than bcrypt reads were cut short without a word.

## 2.0.0

Relay is now a self-hosted HTTP job and cron scheduler with tested at-least-once delivery. This release fixes twelve bugs in the first version, adds signed HTTP delivery and a public API, and makes the system survive workers being killed.

### Breaking changes

- **Run `npm run migrate` before starting.** The database schema is now version 4. The API and workers exit at startup, and `/ready` answers 503, until the migration has run. Docker Compose runs it as a one-shot `migrate` service. Stop all v1 workers before migrating. See [docs/runbooks.md](docs/runbooks.md#upgrade-from-v1-to-v2).
- **Existing API keys are discarded.** v1 keys were stored in plain text and never checked by anything. After the migration each project has no key; create one in Settings. New keys look like `rk_live_...`, are shown once, and only their SHA-256 is stored.
- **Two new required secrets:** `JWT_SECRET` (at least 32 bytes; there is no default any more) and `RELAY_ENCRYPTION_KEY` (base64, exactly 32 bytes). The processes refuse to start without them.
- **`http_request` is deprecated.** It still runs, behind the SSRF guard, but it is unsigned, sends no body and retries every non-2xx response. Use the new `http` type.
- **Redirects:** 301, 302 and 303 are no longer followed, because they turn a POST into a GET. 307 and 308 are followed, up to 3 hops, with the target checked again each time.
- **Private targets are blocked by default.** Allow specific hosts with `RELAY_ALLOWED_HOSTS`, or everything private with `RELAY_ALLOW_PRIVATE_TARGETS=true` (link-local and metadata addresses stay blocked either way).
- **Queue rate limits:** queues have an optional `rate_limit: { max, per_seconds }` that caps job starts per window. Queues without one behave as before.
- **Compressed request bodies are not accepted:** a request with `Content-Encoding: gzip` (or deflate) gets `415 { "error": "Content-Encoding not supported" }`. Send plain JSON. Responses are unaffected.
- **New limits:** queue `concurrency_limit` is at most 100 and queue `priority` is -100 to 100; cron expressions are at most 128 characters, timezones 64, and a queue may have 100 active schedules; batches are at most 1000 jobs (a 400 before validation). `GET /api/dead-letter` is paginated (`page`, `limit`; default 50, maximum 200) and its response gains `pagination`.
- **Registration closes after the first user** (`ALLOW_REGISTRATION=true` default). `false` closes it, `always` keeps it open.
- `/api/workers` requires the owner or admin role in some organization, and creating, rotating or revoking an API key or signing secret requires owner or admin.
- `GET /api/projects/:id` no longer returns `api_key`; it returns `api_key_prefix` and `signing_secret_set`.
- Request limits: `/api` JSON bodies are capped at 1 MB; an `http` job's body at 262144 bytes.

### Bug fixes

- **B1** Jobs created with a future `run_at` or `delay_seconds` got status `scheduled`, but workers only claimed `queued` or `retrying` jobs, so delayed jobs never ran. The claim now takes `scheduled` jobs once `run_at` has passed.
- **B2** Every worker ran the cron scheduler, and two workers could read the same due template and both insert a job. Cron jobs now run once per tick: the job is inserted with a deterministic idempotency key, then the template is advanced with a filter on its old value.
- **B3** Per-queue concurrency was a count followed by separate claims, so `concurrency_limit` could be exceeded. A conditional counter increment now takes a slot atomically.
- **B4** There was no lease or reaper, so a hard-crashed worker's jobs stayed `claimed` or `running` forever. Jobs now hold a lease, workers renew it, and a reaper on every worker ends expired attempts and retries them.
- **B5** The timeout used `Promise.race`, so the handler kept running after the timeout and its timer was never cleared. Handlers now get an `AbortSignal` that fires on timeout, shutdown or lost lease, and timers are cleared when the attempt ends.
- **B6** Idempotency was check-then-insert, so two concurrent requests could both pass and the second one returned 500 from the unique index. Create now inserts first and returns the existing job (`200`, `deduplicated: true`) on a duplicate key, including for batches.
- **B7** A job's own retry limit was ignored: the worker re-read the queue's policy at failure time. The policy is now copied onto the job when it is created, and a per-job `retry` can override it.
- **B8** Cron jobs were inserted with `priority: 0` and `max_attempts: 5` hard-coded. They now take priority and retry policy from the template or the queue.
- **B9** `JWT_SECRET` silently fell back to a known default, and project API keys came from `Math.random` and were never used for authentication. The secret is now required, tokens are HS256-only, and API keys are random, hashed at rest and used to authenticate `/v1`.
- **B10** Every heartbeat inserted a row that was never deleted. `worker_heartbeats` now has a 24-hour TTL index.
- **B11** When graceful shutdown hit its 30 s deadline the worker exited and left running jobs `running`. Unfinished attempts are now aborted and released back to the queue (without using an attempt), and Compose gives workers a 40 s grace period.
- **B12** `db/init-mongo.js` used `$ne` in a `partialFilterExpression`, which MongoDB rejects, so the claim, idempotency, batch and throughput indexes after it were probably never created. Indexes are now built by `npm run migrate` with valid filters, and the init script is gone.

### New features

- `http` job type: a signed request (`Relay-Signature: v1=<hmac_sha256(secret, "<ts>.<body>")>` with `Relay-Timestamp`), `Relay-Job-Id`, `Relay-Attempt` and `Relay-Queue` headers, response bodies stored up to 4096 bytes, `Retry-After` and `Relay-No-Retry` support.
- Per-project signing secrets, shown once, rotatable with a 24-hour overlap where both secrets sign.
- Public `/v1` API: create, batch (up to 1000 jobs, `{ jobs: [...] }`), get and cancel jobs, and cron schedules (create, list, patch, delete). `Idempotency-Key` header. Per-key rate limit (`V1_RATE_LIMIT_PER_SEC`, default 50).
- Cron schedules with time zones, validated on create and change, one catch-up job after downtime, DST handling.
- Retries with jittered backoff (plus or minus 20% on linear and exponential), job timeouts up to 900 s, queue default timeouts.
- Queue rate limits (token bucket) and pause that lets running jobs finish.
- Leases, fencing tokens, the reaper, slot repair and counter reconciliation; the `relay_slot_drift` gauge.
- Prometheus metrics on the API and each worker, `/health` and `/ready` probes, structured JSON logs.
- Dashboard: API key and signing secret management, an `http` job form, attempts with HTTP status and fence on the job page, queue rate limit and timeout settings. It polls; live push was left out.
- Docker Compose stack (MongoDB replica set, migrate, API, two workers, nginx dashboard), a demo echo receiver, CI (typecheck, lint, unit and integration tests on MongoDB 6.0 and 7.0, a compose smoke test), and a manual chaos workflow.
- Documentation: README rewrite, `/v1` reference, runbooks, a deployment guide, design notes.

### Security

- SSRF guard on every outbound request: address classification with `ipaddr.js`, DNS answers pinned to the address that was checked, every redirect target re-checked.
- Secrets encrypted at rest with AES-256-GCM; API keys stored as SHA-256 only; header values that look sensitive are masked in API responses and logs.
- Explicit response allowlists: no secret or hash can appear in a project, job, queue or dead-letter response.
- User-supplied headers cannot set `Relay-*`, `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Upgrade`, `TE` or `Proxy-*`, and cannot contain control characters. They are dropped on cross-origin redirects.
- `/v1` resolves every id through its queue to the key's project, and a mismatch is a 404.
- Login and registration rate limits, CORS limited to `DASHBOARD_ORIGIN`, `helmet`, request body limits, `/metrics` behind a token or loopback only.
- Containers run read-only, as non-root, with all capabilities dropped.

### Known limits

Documented in [docs/runbooks.md](docs/runbooks.md#known-limits): polling cost grows with the number of queues, no automatic data retention (manual cleanup queries are given), the cron materializer budget of 100 templates per 15 s pass, no sweep of orphan executions, a per-stop (not absolute) shutdown deadline, no nginx rate limit, and CI covering MongoDB 6.0 and 7.0 only.

### Moved

- `SOFTWARE_METRICS_REPORT.md` and `FT1_KIWI_TCMS_REPORT.md` are now in [docs/reports/](docs/reports). `before.txt` and `after.txt` stay where they were.

## 1.0.0

First version: REST API, a polling worker with atomic claim, retries and a dead letter queue, and a React dashboard.
