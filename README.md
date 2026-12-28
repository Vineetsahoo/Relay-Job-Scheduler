# Relay

Relay is a self-hosted scheduler for HTTP jobs and cron. You POST a job, Relay delivers it to your URL with a signed request, retries failures with backoff, and keeps the history. MongoDB is the only thing it needs besides itself.

It is built with Node.js, TypeScript and Express on the server, MongoDB for storage, and React with Vite for the dashboard.

What you get:

- One-off, delayed and scheduled jobs, plus cron templates with time zones.
- Signed `http` jobs: HMAC signature, retries with jittered backoff, `Retry-After` support, a dead letter queue.
- A public `/v1` API with project API keys, batch creation and idempotency keys.
- Per-queue concurrency limits and per-queue rate limits.
- Leases, fencing and a reaper, so a worker killed with `kill -9` does not lose jobs.
- An SSRF guard on every outbound request, secrets encrypted at rest, Prometheus metrics.

---

## Quickstart (about 5 minutes)

You need Docker with Compose v2. Nothing else is installed on the host.

```bash
git clone https://github.com/Vineetsahoo/relay-job-scheduler.git
cd relay-job-scheduler
cp .env.example .env
```

Put two generated secrets in `.env`. Compose refuses to start without them.

```bash
sed -i "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -base64 32)|; s|^RELAY_ENCRYPTION_KEY=.*|RELAY_ENCRYPTION_KEY=$(openssl rand -base64 32)|" .env
docker compose up -d --build
```

This starts MongoDB (a single-node replica set on the compose network, not published), a one-shot `migrate` service, the API, two workers and the dashboard. The API and workers wait for `migrate` to finish, because both refuse to start on a database that has not been migrated.

Then, in the dashboard at <http://localhost:5173>:

1. Register. The first account also creates your organization. Once a user exists, registration closes (see `ALLOW_REGISTRATION` below).
2. Click **+ New project**. The dialog shows the project's signing secret. It is shown once, so copy it now.
3. Open **Settings** and click **Create key**. The API key (`rk_live_...`) is also shown once.
4. Open **Queues** and create a queue called `demo`.

Relay will not deliver to private addresses unless you allow them. To try it without an outside receiver, start the demo echo receiver that ships in this repo. Add these two lines to `.env`:

```
RELAY_SIGNING_SECRET=<the signing secret from step 2>
RELAY_ALLOWED_HOSTS=echo-receiver
```

```bash
docker compose up -d                              # recreates api and workers with the new setting
docker compose --profile demo up -d echo-receiver
```

(Pass `--profile demo` only together with a service name. Giving `--profile` on the command line makes Compose ignore `COMPOSE_PROFILES` from `.env`, so a bare `docker compose --profile demo up -d` would leave out MongoDB.)

`scripts/smoke.sh` runs exactly these steps from the command line and checks that the job completes. CI runs it on every push.

## Send your first job

```bash
export RELAY_KEY=rk_live_...        # the key from Settings

curl -sS -X POST http://localhost:5173/v1/queues/demo/jobs \
  -H "Authorization: Bearer $RELAY_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-4471" \
  -d '{
    "type": "http",
    "payload": {
      "url": "http://echo-receiver:8080/hook",
      "method": "POST",
      "body": { "hello": "relay" }
    }
  }'
```

The response is `201` with the job, including its `id` and `status` (`queued`). Poll it until it finishes:

```bash
curl -sS http://localhost:5173/v1/jobs/<id> -H "Authorization: Bearer $RELAY_KEY"
```

Sending the same `Idempotency-Key` again returns the existing job with `200` and `"deduplicated": true`. For a real target, put its public URL in `payload.url`. The full route list is in [docs/api.md](docs/api.md).

---

## Delivery guarantees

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

### What is verified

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

The latency is high because a worker dies every 5 seconds, and a killed worker's attempt is only retried once its lease runs out. The lease is the job timeout plus 30 s counted from the last renewal, so with the default 300 s timeout that is up to about 5.5 minutes. The 13 duplicates are expected under at-least-once delivery; they are the reason the receiver has to dedupe. An earlier run (118 kills) caught a rare leak of the queue slot counter, which the reconcile pass now repairs; see [design-decisions.md](docs/design-decisions.md).

What is not verified: there is no test on MongoDB older than 6.0, no multi-node cluster failover test, and the dashboard has no automated tests beyond lint and build.

---

## Verifying signatures

Each delivery carries `Relay-Timestamp` (unix seconds) and `Relay-Signature: v1=<hex>`, where the hex is `HMAC-SHA256(secret, "<timestamp>.<raw body>")`. The secret is the project's signing secret. During the 24 hours after a rotation the header holds two entries joined by a comma, one per active secret, and a receiver should accept any match.

Verify against the raw bytes you received, not a re-serialized copy of the parsed JSON. Reject timestamps more than 300 seconds from your clock, and compare in constant time.

Node:

```js verify-snippet
const crypto = require('crypto');

// rawBody: the exact bytes received (a Buffer). headers: lower-cased header names, as Node gives them.
function verifyRelay(rawBody, headers, secret) {
  const ts = headers['relay-timestamp'];
  const header = headers['relay-signature'] || '';
  if (!/^\d+$/.test(ts || '')) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const expected = crypto.createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(ts + '.'), rawBody]))
    .digest();
  let ok = false;
  for (const entry of header.split(',')) {
    const [version, hex] = entry.trim().split('=');
    if (version !== 'v1' || !/^[0-9a-f]{64}$/i.test(hex || '')) continue;
    if (crypto.timingSafeEqual(Buffer.from(hex, 'hex'), expected)) ok = true;
  }
  return ok;
}
```

Python:

```python verify-snippet
import hashlib
import hmac
import time

def verify_relay(raw_body: bytes, headers: dict, secret: str) -> bool:
    """raw_body: the exact bytes received. headers: a dict with the header names as sent."""
    ts = headers.get("Relay-Timestamp", "")
    if not (ts.isascii() and ts.isdigit()) or abs(time.time() - int(ts)) > 300:
        return False
    signed = ts.encode() + b"." + raw_body
    expected = hmac.new(secret.encode(), signed, hashlib.sha256).hexdigest().encode()
    ok = False
    for entry in headers.get("Relay-Signature", "").split(","):
        version, _, sig = entry.strip().partition("=")
        if version == "v1" and hmac.compare_digest(sig.lower().encode(), expected):
            ok = True
    return ok
```

Both snippets are run by the unit tests in `server/tests/unit/readmeSnippets.test.ts` against signatures made by the server's own signing code. A request with no body is signed as the empty string, so `rawBody` is empty and the check still works.

---

## Configuration

Set these in `.env` for compose, or in `server/.env` when running from source. Compose passes the server variables through to the API, workers and migrate service.

| Variable | Default | Required | What it does |
|---|---|---|---|
| `JWT_SECRET` | none | yes | Signs dashboard session tokens (HS256, 7-day expiry). At least 32 bytes. |
| `RELAY_ENCRYPTION_KEY` | none | yes | Base64 of exactly 32 bytes. Encrypts signing secrets and job header values at rest (AES-256-GCM). Back it up: without it those values cannot be read. |
| `MONGODB_URI` | `mongodb://localhost:27017` (compose: `mongodb://mongo:27017/?replicaSet=rs0`) | no | MongoDB connection string. MongoDB 6.0 or newer. |
| `MONGODB_DB` | `job_scheduler` | no | Database name. |
| `PORT` | `4000` | no | API listen port. |
| `ALLOW_REGISTRATION` | `true` | no | `true`: open only while no user exists. `false`: closed. `always`: always open. |
| `RELAY_ALLOWED_HOSTS` | empty | no | Comma-separated hostnames exempt from the private-address block. Exact match, case-insensitive, no ports. |
| `RELAY_ALLOW_PRIVATE_TARGETS` | `false` | no | `true` lets jobs reach private addresses. Link-local and cloud metadata addresses stay blocked. |
| `DASHBOARD_ORIGIN` | `http://localhost:5173` | no | The one origin allowed by CORS on `/api`. Not used by the bundled single-origin setup. |
| `TRUST_PROXY` | `false` (compose: `1`) | no | Whether to believe `X-Forwarded-For`: `false`, `true`, or the number of proxy hops. Decides the client IP used by login rate limits. |
| `METRICS_TOKEN` | empty | no | When set, `/metrics` needs `Authorization: Bearer <token>`. When empty, `/metrics` answers loopback peers only. |
| `WORKER_METRICS_PORT` | `9464` | no | Port of each worker's `/metrics` and `/health`. |
| `V1_RATE_LIMIT_PER_SEC` | `50` | no | Requests per second per API key on `/v1`. Integer, at least 1. |
| `WORKER_NAME` | `worker-<hostname>-<pid>` | no | Name shown on the Workers page. |
| `WORKER_CONCURRENCY` | `5` | no | Jobs one worker runs at once. |
| `POLL_INTERVAL_MS` | `2000` | no | How often a worker polls for jobs. |
| `HEARTBEAT_INTERVAL_MS` | `5000` | no | How often a worker reports it is alive. |

Compose-only variables, also in `.env.example`: `CLIENT_PORT` (host port of the dashboard, default 5173), `TRUSTED_PROXY_CIDR` (see [docs/deployment.md](docs/deployment.md)), `WORKER_REPLICAS` (default 2), `COMPOSE_PROFILES` (`bundled-mongo`), and for the demo receiver `RELAY_SIGNING_SECRET` and `FAIL_RATE`.

The API and workers exit at startup with a readable message if a required value is missing or malformed.

---

## Running from source

You need Node.js 22 and a MongoDB 6.0+ you can reach (local, Docker, or Atlas).

```bash
cd server
cp .env.example .env         # set JWT_SECRET and RELAY_ENCRYPTION_KEY (openssl rand -base64 32)
npm ci
npm run migrate              # indexes and schema; required before the API or a worker will start
npm run dev                  # API on http://localhost:4000
npm run worker               # in a second terminal; run it again to add workers
```

```bash
cd client
cp .env.example .env         # VITE_API_URL=http://localhost:4000
npm install
npm run dev                  # dashboard on http://localhost:5173
```

The dev server runs on port 5173, which matches the default `DASHBOARD_ORIGIN`. To send jobs to a receiver on your own machine, set `RELAY_ALLOW_PRIVATE_TARGETS=true` in `server/.env`.

Tests, from `server/`:

```bash
npm run typecheck
npm run lint
npm run test:unit
npm run test:integration     # starts an in-memory MongoDB, or uses MONGO_URL if you set it
```

Run `npm run migrate` again after pulling a new version. It is safe to repeat.

---

## Architecture and more

- [docs/architecture.md](docs/architecture.md): components, job lifecycle, reliability mechanisms
- [docs/design-decisions.md](docs/design-decisions.md): why it is built this way
- [docs/api.md](docs/api.md): the dashboard API and the `/v1` API
- [docs/deployment.md](docs/deployment.md): putting it on a server with HTTPS
- [docs/runbooks.md](docs/runbooks.md): upgrades, slot drift, poison jobs, secret rotation, alerts
- [docs/er-diagram.md](docs/er-diagram.md): data model
- [CHANGELOG.md](CHANGELOG.md): what changed in 2.0.0
- [docs/reports/](docs/reports): the course reports this project started from

The dashboard polls the API every few seconds. It does not use live push.
