# Runbooks

Procedures for the things that go wrong or need care. Commands assume the Docker Compose setup from the README; replace `docker compose exec api node dist/migrate.js` with `npm run migrate` (in `server/`) when running from source.

## Deployment model

One install serves one organization. Registration creates a user and their own organization, and there is no route for inviting a second user into an existing organization. `ALLOW_REGISTRATION` decides who can register:

- `true` (the default) lets anyone register only while the install has no users. The first person to reach a fresh install becomes its owner, and after that registration answers `403 Registration is closed`. Set this and register right after the first start, before the port is reachable by anyone else.
- `false` closes registration entirely. Use it if you create the first user some other way.
- `always` keeps registration open. Each new registrant gets a separate organization of their own, with their own projects, queues and jobs that other organizations cannot read. But workers are shared by the whole install, and anyone who registers is the owner of their own organization, so every registrant can open the Workers page and see all workers. Do not use `always` on an install exposed to people you do not trust.

The registration check counts users and then inserts, with no lock. Two first registrations in the same millisecond could both succeed.

Several teams in one company are meant to share one organization (one login, several projects) or run separate installs.

## Upgrade from v1 to v2

v2 changes the data format. The API and workers refuse to start on a database that has not been migrated (the API exits at startup, and `/ready` answers 503).

1. Back up. `mongodump --uri "$MONGODB_URI" --db job_scheduler --out backup-$(date +%F)`. The migration is not reversible.
2. Stop every v1 worker and API process. A v1 worker running during the migration can still write jobs without leases.
3. Get the new code and set the two new required secrets in `.env`: `JWT_SECRET` (at least 32 bytes) and `RELAY_ENCRYPTION_KEY` (32 bytes, base64). Generate both with `openssl rand -base64 32` and back up the encryption key.
4. Start the new version. With Compose, `docker compose up -d --build` runs the one-shot `migrate` service first, and the API and workers wait for it. From source, run `npm run migrate` yourself first.

What the migration does (it is safe to run again):

- Nulls duplicate idempotency keys (keeping the oldest job) so the unique index can be built.
- Builds all indexes, including the ones v1 never had because its init script failed on an invalid filter.
- Adds `fence`, `release_count`, `timeout_ms` and a retry-policy snapshot to existing jobs, and `running_count`, `rate_limit` and `default_timeout_seconds` to queues.
- Moves jobs in `claimed` back to `queued`. Jobs in `running` get an expired lease, so the reaper retries them within seconds.
- Generates an encrypted signing secret for each project that has none. This needs `RELAY_ENCRYPTION_KEY`; without it the migration skips this step and logs a warning, and `http` jobs for those projects would be dead-lettered as `no_signing_secret`. Run it again with the key set. The secret itself is not shown anywhere after the migration. Open Settings and use **Rotate** to get one you can put in your receiver.
- Discards v1 API keys. v1 keys were stored as plain text and never used for authentication. After the migration every project has no key, and you have to create a new one in Settings (shown once).
- Writes the current schema version (5).

After the upgrade:

- The `http_request` job type still works but is deprecated: it is unsigned, does not send a body and retries any non-2xx response. Move to `http`.
- 301, 302 and 303 redirects are no longer followed by any job type that delivers HTTP; use 307 or 308.
- Targets on private addresses are refused. Add their hostnames to `RELAY_ALLOWED_HOSTS` or set `RELAY_ALLOW_PRIVATE_TARGETS=true`.

### After any later upgrade

Run the migration again. Compose does it for you on `up`. From source, run `npm run migrate` after pulling. A new version can add indexes, and the API and workers refuse to start until they exist. For example, schema v3 added the unique `{key_hash, window}` index the `/v1` rate limiter depends on, and a later build added `{queue_id, status}` on jobs (used by the metrics gauges) and a `queue_id` index on slot reservations. Schema v5 added the `sessions` indexes; everyone signs in again once after that upgrade. Schema v4 added `id` indexes (unique on slot reservations) and the job-list indexes `{queue_id, created_at}` and `{queue_id, status, created_at}`. Building an index on a large `jobs` collection takes time; do it in a quiet period.

## Known limits

These are understood trade-offs of this release, not bugs. Each has a workaround.

- **Poll cost grows with the number of queues.** Every worker polls every queue each `POLL_INTERVAL_MS`, so thousands of queues (rather than hundreds) raise the idle load on MongoDB. Raise `POLL_INTERVAL_MS` or consolidate queues.
- **No automatic retention.** Completed jobs, executions, logs, heartbeats and dead-letter entries are kept forever. Clean up by hand now and then, for example:
  ```js
  const cutoff = new Date(Date.now() - 30 * 86400e3);
  db.jobs.deleteMany({ status: { $in: ['completed', 'cancelled'] }, completed_at: { $lt: cutoff } });
  db.job_logs.deleteMany({ created_at: { $lt: cutoff } });
  db.job_executions.deleteMany({ finished_at: { $lt: cutoff } });
  db.worker_heartbeats.deleteMany({ created_at: { $lt: cutoff } });
  ```
  Delete the executions and logs of the jobs you delete, or they stay behind as orphans (the job's `id` is their `job_id`).
- **The cron materializer handles up to 100 due templates per 15-second pass per worker.** Far more templates than that falling due in the same minute are caught up over the next passes (late, never lost, never twice).
- **Orphan executions are not swept.** If a worker dies after the execution row is written but before the job is updated, the execution stays `running` until the reaper closes it as `lost` with the job. An execution without any job row stays as it is.
- **The shutdown deadline is per stop, not absolute.** A worker stops waiting for jobs after 30 s, then aborts them; a stuck database call during shutdown can delay the exit up to the 40 s compose grace period, after which Docker kills the process and the reaper recovers its jobs.
- **nginx does not rate limit.** The `/v1` per-key limit and the login limits are in the API; add `limit_req` in front if you expect abuse from unauthenticated clients.
- **CI tests MongoDB 6.0 and 7.0, not 8.0.** 8.0 is expected to work; run the integration suite against it before relying on it.

## Slot drift

Each queue has `running_count`, the number of concurrency slots in use, and one reservation document for each. The two writes are separate, so a worker killed between them leaves the counter wrong. `relay_slot_drift{queue}` is `running_count` minus the number of jobs actually running, measured when Prometheus scrapes the API.

What you see: a queue that never reaches its concurrency limit even though few jobs run (drift above 0), or one that runs more than its limit for a while (drift below 0).

What fixes it, with nothing for you to do:

- The reaper (every 10 s, on every worker) frees reservations whose job is no longer running, and old reservations with no job that belong to a worker with no heartbeat for 30 s (reservations are given 60 s first).
- A reconcile pass compares the counter with the number of reservation documents. When the same mismatch has been seen continuously for 120 seconds, one worker corrects the counter. It logs `slot_counter_reconciled` with the queue and the delta.

Small, short-lived drift of plus or minus 1 is normal: the gauge reads the counter and the jobs in two steps, and a worker is always between the two writes for a millisecond.

When to worry: drift that stays non-zero for more than about five minutes while workers are healthy, or any `slot_counter_reconciled` warnings that keep appearing without worker kills. That means something is leaking slots repeatedly. Check, in order: are workers restarting (`docker compose ps`, `docker compose logs worker`)? Is the clock-independent part healthy, that is, do workers show recent heartbeats on the Workers page? Is MongoDB timing out writes (driver socket timeout is 30 s)? If every worker is down, nothing repairs anything; start workers and give them two to four minutes.

Manual fix as a last resort, with workers stopped: set `running_count` to the number of documents in `queue_slot_reservations` for that queue.

```js
// mongosh
const q = "<queue id>";
db.queues.updateOne({ id: q }, { $set: { running_count: db.queue_slot_reservations.countDocuments({ queue_id: q }) } });
```

## A poison job that crashes workers

Symptom: workers restart in a loop, or workers disappear from the Workers page, and the same job id shows up in the logs just before each crash. In Compose, `docker compose ps` shows worker restarts and `docker compose logs worker` shows the last job.

Why it is contained: a crashed worker stops renewing its lease. After the lease runs out (the job timeout plus 30 s) the reaper ends the attempt as `lost`, and a lost attempt counts as a failed attempt. The job is retried under its retry policy and moves to the dead letter queue once `max_attempts` is used up, so a job that kills its worker every time cannot do it forever. With the default 5 attempts it can still take down five workers' worth of work, and each retry waits for the lease first.

What to do:

1. Find the job. On the job's detail page the attempts show as `lost`. Through the API, `GET /v1/jobs/<id>` shows `attempt_count` climbing and `error: "lease expired (worker lost)"`.
2. Stop the damage. Cancel the job (`POST /v1/jobs/<id>/cancel` or the dashboard), or pause its queue. A running job in a paused queue finishes or is reaped as usual; nothing new is claimed.
3. Find the cause in the worker logs before the exit (memory, an unhandled error in a handler you added).
4. Fix, deploy, and retry the job from the dashboard (dead letter page) or create it again.

To make recovery faster for risky jobs, give them a short `timeout_seconds` and a small `retry.max_attempts`.

## Rotating secrets

### API key

Settings, **Rotate key** (or `POST /api/projects/:id/api-key`). The old key stops working immediately. Update your callers first if you cannot tolerate a gap, then rotate. There is only ever one key per project. Revoke removes it.

### Webhook signing secret

Settings, **Rotate** (or `POST /api/projects/:id/signing-secret/rotate`). The response shows the new secret once. For 24 hours Relay signs every delivery with both the new and the previous secret (two `v1=` entries in `Relay-Signature`). Put the new secret in your receiver within that day and a receiver that accepts any entry sees no failures. Only one previous secret is kept: rotating twice inside 24 hours drops the first old secret, so rotate once and wait.

### A forgotten password

Relay sends no email. On the server, run:

```bash
docker compose run --rm api dist/resetPassword.js you@example.com
```

From source it is `npm run reset-password -- you@example.com` in `server/`. It prints a new password once and ends every session of that account.

### JWT_SECRET

Change it in `.env` and restart the API (`docker compose up -d`). Every dashboard session becomes invalid and users sign in again. Nothing is lost: it is used only to sign session tokens. It is also the quickest way to sign everyone out at once. The new value must be at least 32 bytes.

### RELAY_ENCRYPTION_KEY

Do not rotate this casually. The key encrypts two kinds of data at rest: each project's signing secret, and the header values of `http` jobs (in `payload.headers_enc`, including copies in the dead letter queue and in cron templates). Relay has no tooling to re-encrypt stored data under a new key. If you change the key:

- Signing secrets can no longer be decrypted. Every `http` delivery for every project dead-letters as `invalid_signing_secret` until each project has a new secret. One rotation is not enough: the rotate route does not need the old key, but it moves the unreadable old secret into the 24-hour "previous secret" slot, and delivery fails while that slot holds something it cannot decrypt. Rotate twice (Settings, **Rotate**, then **Rotate** again). The second rotation replaces the unreadable one with the first new secret. Then update the receiver with the second secret (the first is still accepted for 24 hours).
- Stored headers on existing jobs and templates can no longer be read, so those deliveries dead-letter as `invalid_headers`. Pending and future cron-created jobs from existing templates are affected too. You have to delete and recreate those jobs and templates.
- The `migrate` service and the API refuse a key that is not 32 bytes of base64.

So the safe practice is to keep the key and back it up with the database backups (kept separately from them, since together they reveal everything). If it leaks, the plan is: set a new key, rotate every project's signing secret, recreate the schedules and pending jobs that carry headers, and treat the old key and everything encrypted under it as exposed.

### METRICS_TOKEN

Change it in `.env`, restart the API and workers, and update the scrape configuration.

## Metrics and alerts

Metrics are listed in [api.md](api.md#metrics). Scrape the API and every worker. Starting points for alerts (tune the numbers to your load):

| Alert | Expression idea | Why |
|---|---|---|
| Workers down | `relay_workers{status="online"} == 0` for 2 minutes, or a worker `/health` failing | Nothing is executing jobs. |
| Jobs not draining | `relay_jobs{status="queued"}` high and growing, with `rate(relay_claims_total[5m]) == 0` | Workers are up but not claiming (paused queue, concurrency limit, a slot leak). |
| Dead letters | `increase(relay_dead_letter_total[15m]) > 0`, per `reason` | Jobs are failing for good. `ssrf_blocked`, `invalid_signing_secret` and `no_signing_secret` need an operator, not a retry. |
| Reaper activity | `increase(relay_leases_reaped_total[10m]) > 0` more than occasionally | Workers are being killed or stalling. Occasional reaps after a deploy are normal. |
| Slot drift | `abs(relay_slot_drift) > 1` for 5 minutes | See the slot drift runbook. |
| Stuck cron | `relay_template_stuck > 0` for 10 minutes | A template is overdue by more than two scheduler intervals. |
| Template errors | `increase(relay_template_errors_total[1h]) > 0` | A template has a broken expression or zone and is being skipped. |
| Lease renewal trouble | `rate(relay_lease_renewal_errors_total[5m]) > 0` | `kind=transient` points at slow MongoDB, `kind=fenced` at workers that lost jobs. |
| API not ready | `GET /ready` not 200 | MongoDB unreachable or the schema is behind this build (run the migration). |

`/health` only checks that MongoDB answers a ping; use `/ready` for readiness.
