# API Reference

Relay has two HTTP APIs on the same server:

- `/api/*` is the dashboard API. It uses the session that `/api/auth/login` starts and is meant for the dashboard and for people. [Jump to `/v1`](#v1-api) for the one meant for your own services.
- `/v1/*` is the public API. It uses a project API key and is meant for servers.

Base URL: `http://localhost:4000` when running from source. With Docker Compose both APIs are served on the dashboard's port, `http://localhost:5173`, because nginx proxies `/api`, `/v1` and `/health` to the API container.

Dashboard API endpoints, except `/api/auth/*`, require:
```
Authorization: Bearer <jwt-token>
```
Tokens are HS256 JWTs that expire after 7 days. `/api` accepts JSON bodies up to 1 MB and every response carries `Cache-Control: no-store`.

Probes (no authentication): `GET /health` answers 200 when MongoDB answers a ping, 503 otherwise. `GET /ready` answers 200 only when MongoDB is reachable and the schema is at the version this build needs. `GET /metrics` is covered under [Metrics](#metrics).

All error responses look like:
```json
{ "error": "Human-readable message" }
```
or, for validation errors:
```json
{ "error": "Validation failed", "details": [{ "path": "email", "message": "Invalid email" }] }
```
Request bodies must be plain JSON: a `Content-Encoding: gzip` or `deflate` request is refused with `415 { "error": "Content-Encoding not supported" }`. Validation `details` list at most 20 problems.

---

## Auth

### `POST /api/auth/register`
Creates a user **and** their first organization in one call. Whether it is allowed depends on `ALLOW_REGISTRATION`: with the default `true` it works only while the install has no users (a closed install answers `403 {"error":"Registration is closed"}`), `false` always refuses, `always` always allows. A duplicate email is `409`. Login and registration are limited to 10 requests per minute per client IP, and login also to 10 per minute per email; over that is `429` with `Retry-After`.

```json
// request
{ "name": "Ada Lovelace", "email": "ada@example.com", "password": "hunter2222", "organization_name": "Analytical Engines Ltd" }

// response 201
{ "user": {...}, "organization": {...}, "token": "eyJ..." }
```

The email is stored in lower case. A password is 8 characters to 72 bytes long and may not be the email.

### `POST /api/auth/login`
```json
{ "email": "ada@example.com", "password": "hunter2222" }
// -> { "user": {...}, "token": "eyJ..." }
```

### Sessions

Register and login both start a 7-day session. A browser gets it as the `relay_session` cookie (`HttpOnly`, `SameSite=Lax`), and should ignore `token`. A script can send `token` as `Authorization: Bearer <token>` instead. Both name the same record on the server, so ending the session ends both.

A request that changes something and uses the cookie must send an `X-Relay-Client` header with any value. Without it the answer is `403`. Bearer requests do not need it.

| Method | Path | Description |
|---|---|---|
| GET | `/api/auth/config` | No sign-in needed. `{ "registration": "open" }` or `"closed"` |
| GET | `/api/auth/me` | `{ "user": {...} }`, or `401` when the session is over |
| POST | `/api/auth/logout` | Ends this session. `204` |
| GET | `/api/auth/sessions` | Where the account is signed in: `id`, `user_agent`, `created_at`, `expires_at`, `current` |
| POST | `/api/auth/logout-others` | Ends every other session. `{ "ended": 2 }` |
| POST | `/api/auth/password` | Body `{ current_password, new_password }`. Ends every other session. A wrong current password is `403`. Limited to 10 a minute |

---

## Organizations & Projects

| Method | Path | Description |
|---|---|---|
| GET | `/api/organizations` | Organizations the current user belongs to |
| POST | `/api/projects` | Create a project. Body: `{ organization_id, name }`. The response includes `signing_secret`, the one time the plaintext is returned. |
| GET | `/api/projects?organization_id=` | List projects in an org |
| GET | `/api/projects/:id` | Project detail. Shows `api_key_prefix` (first 12 characters of the key, or `null`) and `signing_secret_set`, never the key or the secret. |
| POST | `/api/projects/:id/api-key` | Owner or admin. Creates a key, replacing any previous one. `201 { "key": "rk_live_...", "prefix": "rk_live_xxxx" }`. The key is shown once; only its SHA-256 is stored. |
| DELETE | `/api/projects/:id/api-key` | Owner or admin. Revokes the key. `204`. |
| POST | `/api/projects/:id/signing-secret/rotate` | Owner or admin. `200 { "secret": "whsec_..." }`, shown once. The previous secret keeps signing alongside the new one for 24 hours. |

A project created by the API has no key until you create one. The older `api_key` field no longer exists: v1 keys were discarded by the 2.0 migration.

---

## Queues

| Method | Path | Description |
|---|---|---|
| POST | `/api/queues` | Create a queue, optionally with an inline retry policy, a rate limit and a default timeout |
| GET | `/api/queues?project_id=` | List queues with live job-count stats |
| GET | `/api/queues/:id` | Queue detail + stats grouped by status |
| PATCH | `/api/queues/:id` | Update config, or pause/resume (`is_paused`) |
| DELETE | `/api/queues/:id` | Delete the queue document. `204`. Its jobs and cron templates are not deleted. |

**Create queue example:**
```json
POST /api/queues
{
  "project_id": "uuid",
  "name": "emails",
  "priority": 10,
  "concurrency_limit": 5,
  "rate_limit": { "max": 100, "per_seconds": 60 },
  "default_timeout_seconds": 300,
  "retry_policy": {
    "strategy": "exponential",
    "base_delay_seconds": 30,
    "max_delay_seconds": 3600,
    "max_attempts": 5
  }
}
```

`concurrency_limit` is 1 to 100 and `priority` is -100 to 100. `rate_limit` is `{ max, per_seconds }` (integers, `max` 1 to 10000, `per_seconds` 1 to 3600) or `null` for no limit. It caps how many jobs may start per window, on top of `concurrency_limit`. `default_timeout_seconds` is 1 to 900 and defaults to 300. Both can be changed with `PATCH`.

**Pause a queue:**
```json
PATCH /api/queues/:id
{ "is_paused": true }
```

---

## Jobs

| Method | Path | Description |
|---|---|---|
| POST | `/api/jobs` | Create a single job (immediate / delayed / scheduled) |
| POST | `/api/jobs/batch` | Create many jobs sharing one `batch_id` |
| POST | `/api/jobs/recurring` | Create a cron-based recurring job template |
| GET | `/api/jobs/recurring?queue_id=` | List recurring templates for a queue |
| PATCH | `/api/jobs/recurring/:id` | Pause/resume a recurring template (`is_active`) |
| GET | `/api/jobs?queue_id=&status=&page=&limit=` | List jobs, filtered + paginated |
| GET | `/api/jobs/:id` | Job detail, including executions and logs |
| POST | `/api/jobs/:id/retry` | Manually requeue a failed / dead-lettered / cancelled job |
| POST | `/api/jobs/:id/cancel` | Cancel a scheduled, queued, retrying or running job (running cancel is best-effort: the HTTP request may already have been delivered). `409` if the job is already finished or changing state. |

**Immediate job:**
```json
POST /api/jobs
{ "queue_id": "uuid", "type": "log_message", "payload": { "message": "hi" } }
```

**Delayed job** (run in 5 minutes):
```json
POST /api/jobs
{ "queue_id": "uuid", "type": "log_message", "payload": {}, "delay_seconds": 300 }
```

**Scheduled job** (run at an absolute time):
```json
POST /api/jobs
{ "queue_id": "uuid", "type": "log_message", "payload": {}, "run_at": "2026-08-01T09:00:00Z" }
```

**Idempotent job creation** — if a job with the same `idempotency_key` already
exists on this queue, the existing job is returned instead of creating a
duplicate:
```json
POST /api/jobs
{ "queue_id": "uuid", "type": "send_receipt", "payload": {...}, "idempotency_key": "order-4471" }
```

**Batch:**
```json
POST /api/jobs/batch
{
  "queue_id": "uuid",
  "jobs": [
    { "type": "resize_image", "payload": { "url": "..." } },
    { "type": "resize_image", "payload": { "url": "..." } }
  ]
}
```

**Recurring (cron) job template:**
```json
POST /api/jobs/recurring
{
  "queue_id": "uuid",
  "name": "nightly-report",
  "cron_expression": "0 2 * * *",
  "job_type": "generate_report",
  "payload": { "report": "daily-summary" }
}
```
The worker's scheduler loop checks every 15 seconds for templates whose
`next_run_at` has passed, materializes a real `jobs` row, and advances
`next_run_at` to the next cron occurrence.

**List with filtering + pagination:**
```
GET /api/jobs?queue_id=uuid&status=failed&page=2&limit=20
```
```json
{
  "data": [...],
  "pagination": { "page": 2, "limit": 20, "total": 143, "total_pages": 8 }
}
```

---

## Workers

| Method | Path | Description |
|---|---|---|
| GET | `/api/workers` | All registered workers, with an `is_stale` flag (no heartbeat in 15s). Workers are install-wide, so these routes need the owner or admin role in at least one organization; a plain member gets 403. |
| GET | `/api/workers/:id/heartbeats` | Last 50 heartbeats for a worker (for a sparkline) |

---

## Dead Letter Queue

| Method | Path | Description |
|---|---|---|
| GET | `/api/dead-letter?queue_id=&page=&limit=` | Permanently-failed jobs for a queue, newest first. `limit` defaults to 50 (maximum 200); the response carries `pagination` |

To retry one, call `POST /api/jobs/:original_job_id/retry` — the dashboard's
"Retry" button on this page does exactly that.

---

## Dashboard aggregation

| Method | Path | Description |
|---|---|---|
| GET | `/api/dashboard/summary?project_id=` | Job counts by status, queue count, active worker count |
| GET | `/api/dashboard/throughput?project_id=&hours=24` | Completed/failed counts bucketed by hour |
| GET | `/api/dashboard/recent?project_id=` | The 8 newest jobs across the project's queues, with `queue_name` and without payloads |

---

## Available job `type`s (worker handler registry)

These are the handlers registered in `server/src/jobs/handlers.ts`. Add
your own by adding a function to that file's `handlers` object — the `type`
string on a job is looked up there at execution time.

| type | payload | behavior |
|---|---|---|
| `log_message` | `{ message }` | Writes a log line. Good smoke test. |
| `sleep` | `{ ms }` | Waits `ms` (default 1000), then completes. |
| `http` | `{ url, method?, headers?, body?, timeout_seconds? }` | The delivery job type: a signed outbound request. See [`http` jobs](#http-jobs). |
| `http_request` | `{ url, method? }` | **Deprecated.** The v1 demo handler. It still runs behind the SSRF guard, but it is unsigned, sends no body, and retries every non-2xx response. Use `http`. |
| `fail_randomly` | `{ fail_rate }` | Fails with probability `fail_rate` (default 0.7). Useful for demoing retries and the DLQ. |


---

## Metrics

`GET /metrics` on the API and on each worker (`WORKER_METRICS_PORT`, default 9464) returns Prometheus text. With `METRICS_TOKEN` set it needs `Authorization: Bearer <token>` (401 otherwise). With the token empty it answers only connections that come from a loopback address, and `403` for the rest. `X-Forwarded-For` is never consulted. The bundled nginx does not proxy `/metrics`.

| Metric | Where | Meaning |
|---|---|---|
| `relay_jobs{queue,status}` | API | Non-terminal jobs by queue id and status, computed at scrape time |
| `relay_slot_drift{queue}` | API | `queues.running_count` minus the number of jobs actually running |
| `relay_template_stuck` | API | Active cron templates overdue by more than two scheduler intervals |
| `relay_workers{status}` | API | Workers by status (`online`, `draining`, `offline`) |
| `relay_claim_attempts_total`, `relay_claims_total` | worker | Claim attempts and successful claims |
| `relay_job_duration_seconds{queue,type,outcome}` | worker | Attempt duration histogram |
| `relay_retries_total`, `relay_dead_letter_total{reason}` | worker | Retries scheduled, jobs moved to the dead letter queue |
| `relay_leases_reaped_total` | worker | Expired leases the reaper ended |
| `relay_lease_renewal_errors_total{kind}` | worker | Lease renewal problems |
| `relay_release_total` | worker | Attempts released back to the queue at shutdown |
| `relay_template_errors_total` | worker | Cron templates that failed to materialize |

The `queue` label is the queue id, not its name.

---

# `/v1` API

The public API for your own services. Everything here is under `/v1`, needs a project API key, and is scoped to that key's project.

## Authentication

```
Authorization: Bearer rk_live_...
```

Create the key in the dashboard (Settings, **Create key**) or with `POST /api/projects/:id/api-key`. A key belongs to one project and is shown once. Rotating it invalidates the old one at once. A missing, malformed, unknown or revoked key all give the same response:

```json
// 401
{ "error": "Invalid API key" }
```

A queue is addressed by its name inside the key's project. An id that belongs to another project gets `404 { "error": "Not found" }`, the same as one that does not exist, never 403. CORS is not enabled on `/v1`: call it from a server, not a browser. Responses carry `Cache-Control: no-store`.

## Errors

Every error has the same shape.

```json
{ "error": "Human-readable message" }
```

Validation errors add the failing fields:

```json
// 400
{ "error": "Validation failed", "details": [{ "path": "jobs.2.type", "message": "Required" }] }
```

| Status | When |
|---|---|
| 400 | Validation failed, invalid JSON, `run_at` together with `delay_seconds`, `Idempotency-Key` on a batch, or a PATCH with no fields |
| 401 | Missing or invalid API key |
| 404 | Queue not found in this project (`Queue "name" not found in this project`), or an id that is not in this project (`Not found`) |
| 409 | Cancel of a job that cannot be cancelled in its current status, or that is changing state (retry) |
| 413 | Body over the route's limit (`Request body too large`), or an `http` payload body over 262144 bytes (`payload.body exceeds 262144 bytes`) |
| 429 | Rate limit exceeded (`Rate limit exceeded`), with `Retry-After: 1` |
| 500 | Unexpected error (`Internal server error`) |

## Limits

| Limit | Value |
|---|---|
| Body of a single job, schedule or patch | 300 KB |
| Body of a batch | 5 MB, at most 1000 jobs |
| `payload.body` of an `http` job | 262144 bytes, measured on the UTF-8 of the JSON-encoded body (quotes included), not in characters |
| Rate limit | `V1_RATE_LIMIT_PER_SEC` requests per second per API key, default 50. A fixed one-second window shared by all API instances. Rejected requests get `429` and `Retry-After: 1`. |
| `timeout_seconds` | 1 to 900; the default is the queue's `default_timeout_seconds` (300 unless changed) |
| `delay_seconds` | 0 to 31,536,000 (365 days) |
| `idempotency_key` | up to 255 characters |

The key is checked, and the rate limit applied, before the body is read, so an unauthenticated caller cannot make the server buffer a large body.

## Creating a job

`POST /v1/queues/:queueName/jobs`

| Field | Type | Notes |
|---|---|---|
| `type` | string | Required. `http` for delivery. |
| `payload` | object | Default `{}`. For `http` see [`http` jobs](#http-jobs). |
| `priority` | integer | Default 0. Higher runs first within a queue. |
| `run_at` | ISO 8601 string | Run at this time. Not together with `delay_seconds`. |
| `delay_seconds` | integer | Run this many seconds from now. |
| `idempotency_key` | string | See below. |
| `retry` | object | Overrides the queue's retry policy for this job: `{ strategy: "fixed" \| "linear" \| "exponential", base_delay_seconds, max_delay_seconds, max_attempts }`. `max_attempts` is 1 to 100, delays up to 30 days. |
| `timeout_seconds` | number | 1 to 900. |

```bash
curl -sS -X POST http://localhost:5173/v1/queues/emails/jobs \
  -H "Authorization: Bearer $RELAY_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "type": "http",
    "payload": {
      "url": "https://example.com/hooks/relay",
      "method": "POST",
      "headers": { "Authorization": "Bearer receiver-token" },
      "body": { "order_id": 4471 }
    },
    "delay_seconds": 30,
    "retry": { "strategy": "exponential", "base_delay_seconds": 10, "max_delay_seconds": 600, "max_attempts": 6 }
  }'
```

```json
// 201
{
  "id": "5b0c3d1e-6f1a-4c0e-9a57-0d9f1e7f2a11",
  "queue_id": "c2f7...",
  "type": "http",
  "payload": {
    "url": "https://example.com/hooks/relay",
    "method": "POST",
    "body": { "order_id": 4471 },
    "headers": { "Authorization": "••••" }
  },
  "priority": 0,
  "status": "scheduled",
  "run_at": "2026-12-24T10:00:30.000Z",
  "attempt_count": 0,
  "max_attempts": 6,
  "retry": { "strategy": "exponential", "base_delay_seconds": 10, "max_delay_seconds": 600, "max_attempts": 6 },
  "timeout_ms": 300000,
  "fence": 0,
  "created_at": "2026-12-24T10:00:00.000Z"
}
```

The job also carries lease and bookkeeping fields (`claimed_by`, `lease_owner`, `lease_expires_at`, `release_count`, `last_http_status`, `result`, `error`, and so on); they are `null` until a worker touches the job. Header values whose names look sensitive (`authorization`, token, key, secret, cookie) are masked in every response, and the stored headers are encrypted.

Status is `queued` when the job is due now, `scheduled` when `run_at` is in the future. The other statuses are `claimed`, `running`, `retrying`, `completed`, `failed`, `dead_letter` and `cancelled`.

### Idempotency

Send an `idempotency_key` in the body, or the same value in an `Idempotency-Key` header. If both are present they must be equal or the request is a 400. The key is unique per queue. If a job with that key already exists, nothing new is created and you get `200` with the existing job and `"deduplicated": true`. Two concurrent requests with the same key also converge on one job. The header works on the single-job endpoint only; on the batch endpoint it is a 400 and you set `idempotency_key` on each job.

This deduplicates creation. It does not make delivery exactly-once; see the README on delivery guarantees.

## Creating a batch

`POST /v1/queues/:queueName/jobs/batch`

```json
// request
{
  "jobs": [
    { "type": "http", "payload": { "url": "https://example.com/a", "body": { "n": 1 } }, "idempotency_key": "a-1" },
    { "type": "http", "payload": { "url": "https://example.com/b", "body": { "n": 2 } } }
  ]
}
```

Each item takes the same fields as a single job. All items are validated before anything is inserted: one bad item rejects the request and creates nothing. The jobs share a `batch_id`.

```json
// 201 (200 if every job was a duplicate)
{
  "batch_id": "9f3c...",
  "count": 2,
  "jobs": [
    { "id": "...", "status": "queued", "idempotency_key": "a-1", "deduplicated": false },
    { "id": "...", "status": "queued", "deduplicated": false }
  ]
}
```

Each entry in `jobs` is a full job like the single-job response, plus `deduplicated`. An item whose `idempotency_key` already exists returns the existing job with `"deduplicated": true`.

## Getting a job

`GET /v1/jobs/:id` returns the job as above. Poll it until `status` is `completed`, `dead_letter` or `cancelled`. `result` holds `{ status, body, truncated }` of the receiver's last response for a completed `http` job (the body is cut at 4096 bytes), and `error` holds the last failure message.

## Cancelling a job

`POST /v1/jobs/:id/cancel` has no body and returns the updated job with `200`. It works on `scheduled`, `queued` and `retrying` jobs, and best-effort on `running` ones: the request may already have reached the receiver. A job in any other status, or one that is changing state right now, is a `409`.

## Schedules (cron templates)

A schedule creates a job on every cron tick. Each tick is created exactly once even with many workers.

`POST /v1/schedules`

```json
// request
{
  "queue": "reports",
  "name": "nightly-report",
  "cron": "0 2 * * *",
  "timezone": "Europe/Berlin",
  "type": "http",
  "payload": { "url": "https://example.com/hooks/report", "method": "POST" },
  "priority": 0,
  "retry": { "strategy": "fixed", "base_delay_seconds": 60, "max_delay_seconds": 60, "max_attempts": 3 }
}
```

`queue`, `name`, `cron` and `type` are required; `timezone` defaults to `UTC`. The cron expression and time zone are validated when you create or change a schedule: an invalid expression, an unknown zone, or one that never fires (`0 0 30 2 *`) is a 400.

```json
// 201
{
  "id": "3a8e...",
  "queue_id": "c2f7...",
  "queue": "reports",
  "name": "nightly-report",
  "cron": "0 2 * * *",
  "timezone": "Europe/Berlin",
  "type": "http",
  "payload": { "url": "https://example.com/hooks/report", "method": "POST" },
  "priority": 0,
  "retry": { "strategy": "fixed", "base_delay_seconds": 60, "max_delay_seconds": 60, "max_attempts": 3 },
  "is_active": true,
  "last_run_at": null,
  "next_run_at": "2026-12-25T01:00:00.000Z",
  "created_at": "2026-12-24T10:00:00.000Z"
}
```

| Method | Path | Notes |
|---|---|---|
| POST | `/v1/schedules` | Create. `201`. |
| GET | `/v1/schedules` | `200 { "data": [...] }`, newest first, at most 1000, for all queues of the project. There is no single-schedule GET. |
| PATCH | `/v1/schedules/:id` | Any of `name`, `cron`, `timezone`, `type`, `payload`, `priority`, `retry`, `is_active`. Changing `cron` or `timezone` recomputes `next_run_at`. `queue` and `queue_id` are rejected with 400: a schedule never moves between queues, so delete it and create a new one. An empty patch is a 400. |
| DELETE | `/v1/schedules/:id` | `204`. |

A schedule that has fallen behind (workers were down) produces at most one catch-up job, then continues from the next tick after now.

## `http` jobs

`type: "http"` payload:

| Field | Notes |
|---|---|
| `url` | Required. `http` or `https`, up to 2048 characters. A URL with a username or password is refused at delivery (`ssrf_blocked`). |
| `method` | `GET`, `POST`, `PUT`, `PATCH` or `DELETE`. Default `POST`. |
| `headers` | Object of strings. Names must be valid header tokens; at most 50 headers, values up to 8 KB, no control characters. `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Upgrade`, `TE`, `Proxy-*` and `Relay-*` are rejected. Stored encrypted. |
| `body` | Any JSON value. Sent as JSON. `GET` and `DELETE` send no body. |
| `timeout_seconds` | 1 to 900. |

Relay adds `Relay-Job-Id`, `Relay-Attempt`, `Relay-Queue`, `Relay-Timestamp` and `Relay-Signature` to every request; these always win over user headers. How to verify the signature and how responses are interpreted (retries, redirects, `Relay-No-Retry`) is in the README. Targets that resolve to private, loopback, link-local or metadata addresses fail with reason `ssrf_blocked` unless allowed by `RELAY_ALLOWED_HOSTS` or `RELAY_ALLOW_PRIVATE_TARGETS`.

Dead letter reasons: `attempts_exhausted`, `non_retryable`, `non_retryable_status`, `timeout`, `ssrf_blocked`, `invalid_payload`, `invalid_headers`, `invalid_request`, `invalid_signing_secret`, `no_signing_secret`, `too_many_redirects`, `unsupported_redirect`.
