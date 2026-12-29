# Delivery guarantees

Relay delivers each `http` job at least once. It does not promise exactly once, and no HTTP scheduler can: if the receiver does the work and the connection drops before Relay sees the `2xx`, Relay has to try again.

How a job survives a crash:

- A worker claims a job in one atomic update that also bumps the job's `fence` number and sets a lease. The lease lasts the job timeout plus 30 seconds (the timeout defaults to 300 s, maximum 900 s). The worker renews it every `min((timeout + 30 s) / 3, 5 s)`.
- Every write that ends an attempt (complete, fail, release, lost) is filtered on the job's id, its `fence` and `status: running`. A worker that was slow, paused or partitioned holds an old fence, so its late write matches nothing and is dropped.
- Every worker runs a reaper every 10 seconds. A running job whose lease has passed, judged on the database clock, is ended as a lost attempt and retried under the normal retry policy. A lost attempt counts toward `max_attempts`.

What a duplicate looks like: the receiver sees two requests with the same `Relay-Job-Id` and different `Relay-Attempt` values. That happens when an attempt reached the receiver but the worker died, or was fenced out, before it recorded the result. Relay sends no separate idempotency header on delivery. **Your receiver must dedupe on `Relay-Job-Id`.** (The `Idempotency-Key` on job creation only prevents creating the same job twice.)

Headers on every delivery: `Relay-Job-Id`, `Relay-Attempt` (starts at 1), `Relay-Queue` (URL-encoded queue name), `Relay-Timestamp`, `Relay-Signature`. `Content-Type: application/json` is added when there is a body.

How the receiver's answer is read:

| Response | Result |
|---|---|
| 2xx | Completed. The first 4096 bytes of the body are stored. |
| 429, 503 | Retried. A `Retry-After` header sets the delay (capped by the queue's `max_delay_seconds`). |
| other 5xx, network error, timeout | Retried by the retry policy. |
| other 4xx | Not retried. The job goes to the dead letter queue. |
| any non-2xx with `Relay-No-Retry: true` | Not retried. |
| 307, 308 | Followed, up to 3 redirects. Each target goes through the SSRF check. User headers are dropped on a cross-origin redirect. |
| 301, 302, 303 | Not followed. These turn a POST into a GET, so the event would never arrive. Dead-lettered as `unsupported_redirect`. |

The request body is capped at 262144 bytes of UTF-8. Retries are fixed, linear or exponential, with plus or minus 20% jitter on the last two.

## What is verified

Statements about reliability are only worth something if they are tested, so here is what is and is not.

- CI runs the typecheck, lint, unit tests and integration tests against real MongoDB 6.0 and 7.0 (a replica set). The integration tests drive claim, lease, reaper, slots, cron and delivery directly against the database.
- CI builds the compose stack and runs `scripts/smoke.sh`: register, project, API key, queue, signed job to the echo receiver, status `completed`.
- A chaos workflow, started by hand from the Actions tab, runs `scripts/chaos.ts`. It starts the API and three workers, creates 2000 jobs against a receiver with random latency, and `kill -9`s a worker every 5 seconds (replacing it each time). Afterwards it asserts the guarantees below. It is manual because a run takes up to 40 minutes.

Result of CI run 52228778530 on the final commit (2000 jobs, 147 `kill -9`s of workers, one every 5 seconds). All 8 assertions passed.

| Measure | Result |
|---|---|
| Jobs completed | 2000 |
| Jobs dead-lettered | 0 |
| Jobs lost | 0 |
| Jobs completed without a 2xx at the receiver | 0 |
| Executions recovered by the reaper after a kill | 14 |
| Jobs with more than one attempt | 197 |
| Duplicate deliveries (acknowledged more than once) | 13 |
| `running_count` and slot drift at the end | 0 (no settling needed) |
| Create-to-complete latency | p50 33.1 s, p95 409.7 s |
| Total run time | 748 s |

The latency is high because a worker dies every 5 seconds, and a killed worker's attempt is only retried once its lease runs out. The lease is the job timeout plus 30 s counted from the last renewal, so with the default 300 s timeout that is up to about 5.5 minutes. The 13 duplicates are expected under at-least-once delivery; they are the reason the receiver has to dedupe. An earlier run (118 kills) caught a rare leak of the queue slot counter, which the reconcile pass now repairs; see [design-decisions.md](design-decisions.md).

What is not verified: there is no test on MongoDB older than 6.0, no multi-node cluster failover test, and the dashboard's screens have no automated browser tests; unit tests cover the race simulation, the sample API, chart buckets and the sign-in redirect.
