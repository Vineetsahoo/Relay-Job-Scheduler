<div align="center">
  <img src="docs/images/logo.svg" alt="Relay logo" width="96" height="96">
  <h1>Relay</h1>
  <p><strong>Jobs that never get lost.</strong><br>A self-hosted scheduler for HTTP jobs and cron. Kill a worker mid-job and the job still arrives.</p>
  <p>
    <img alt="Node.js 22" src="https://img.shields.io/badge/Node.js-22-0B0B0D">
    <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-server_and_client-0B0B0D">
    <img alt="React 19" src="https://img.shields.io/badge/React-19-0B0B0D">
    <img alt="MongoDB 6 or newer" src="https://img.shields.io/badge/MongoDB-6.0+-0B0B0D">
    <a href="https://github.com/Vineetsahoo/Relay-Job-Scheduler/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Vineetsahoo/Relay-Job-Scheduler/actions/workflows/ci.yml/badge.svg"></a>
    <a href="LICENSE.md"><img alt="MIT licence" src="https://img.shields.io/badge/licence-MIT-7D39EB"></a>
  </p>
  <p>
    <a href="#quickstart">Quickstart</a> |
    <a href="#features">Features</a> |
    <a href="#verify-a-delivery">Verify a delivery</a> |
    <a href="#settings">Settings</a> |
    <a href="docs/api.md">API</a> |
    <a href="CONTRIBUTING.md">Contributing</a>
  </p>
</div>

![The home page: "Jobs that never get lost" above three cartoon workers racing jobs to an endpoint. One has just been killed and its job is waiting for the lease to run out.](docs/images/landing.webp)

## Why Relay

Background jobs break at the worst moment: a worker crashes halfway, an endpoint goes down, two servers fire the same cron. Relay is built around those moments.

- You POST a job. Relay stores it, then delivers it to your URL with a signed request.
- If a worker dies, its lease runs out and another worker takes the job over.
- If your endpoint is down, Relay retries with backoff. Jobs that use every attempt wait in dead letters with their last error.

MongoDB is the only thing it needs besides itself.

## The proof

One CI run created 2,000 jobs and killed a worker with `kill -9` every five seconds until the queue was empty.

| Jobs completed | Workers killed | Jobs lost | Delivered more than once |
|---|---|---|---|
| 2,000 of 2,000 | 147 | 0 | 13 |

Those 13 repeats are the honest part. Delivery is at least once, so your receiver must dedupe on `Relay-Job-Id`. The full results, and what is not tested, are in [docs/delivery-guarantees.md](docs/delivery-guarantees.md).

## Screenshots

| Kill the worker, keep the job | Every dot is a job from the test run |
|---|---|
| ![The word KILL -9 falling apart above a dead worker and a dropped baton with its lease counting down](docs/images/kill.webp) | ![A field of 2,000 dots turning green as jobs are delivered](docs/images/chaos.webp) |
| **Your scroll speed is the traffic** | **The crew looks away from your password** |
| ![Coloured dots piling up in a tank and leaving through a narrow pipe at five a second](docs/images/spike.webp) | ![The sign-in page, with three workers closing their eyes while a password is typed](docs/images/sign-in.webp) |
| **Dashboard** | **Workers** |
| ![Dashboard with job counts, a 24 hour chart and queue slots](docs/images/dashboard.webp) | ![Worker cards with status, load and recent activity](docs/images/workers.webp) |

<p align="center">
  <img src="docs/images/phone-home.webp" alt="Home page on a phone" width="30%">
  <img src="docs/images/phone-dashboard.webp" alt="Dashboard on a phone" width="30%">
  <img src="docs/images/phone-sign-in.webp" alt="Sign-in page on a phone" width="30%">
</p>

## Quickstart

You need Docker with Compose v2.

```bash
git clone https://github.com/Vineetsahoo/Relay-Job-Scheduler.git
cd Relay-Job-Scheduler
cp .env.example .env
sed -i "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -base64 32)|; s|^RELAY_ENCRYPTION_KEY=.*|RELAY_ENCRYPTION_KEY=$(openssl rand -base64 32)|" .env
docker compose up -d --build
```

This starts MongoDB, a one-shot `migrate` service, the API, two workers and the website with its dashboard. Then:

1. Open <http://localhost:5173/sign-up> and create your account. The first account sets up the install, and sign-up closes behind it.
2. Create a project. Its signing secret is shown once, so copy it.
3. In **Settings**, create an API key. It is also shown once.
4. In **Queues**, create a queue called `demo`.

Want to look before you install? Every install has a sample dashboard at `/demo`. It runs on made-up jobs in your browser and needs no account.

### Send a job

```bash
export RELAY_KEY=rk_live_...        # the key from Settings

curl -sS -X POST http://localhost:5173/v1/queues/demo/jobs \
  -H "Authorization: Bearer $RELAY_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-4471" \
  -d '{
    "type": "http",
    "payload": {
      "url": "https://example.com/hooks/relay",
      "method": "POST",
      "body": { "hello": "relay" }
    }
  }'
```

The answer is `201` with the job and its `id`. Check on it with:

```bash
curl -sS http://localhost:5173/v1/jobs/<id> -H "Authorization: Bearer $RELAY_KEY"
```

Sending the same `Idempotency-Key` again returns the job you already have, with `"deduplicated": true`.

<details>
<summary><strong>No endpoint to test with? Use the bundled receiver</strong></summary>

Relay does not deliver to private addresses unless you allow them. Add two lines to `.env`:

```
RELAY_SIGNING_SECRET=<the signing secret from step 2>
RELAY_ALLOWED_HOSTS=echo-receiver
```

```bash
docker compose up -d                              # restarts api and workers with the new setting
docker compose --profile demo up -d echo-receiver
```

Then use `http://echo-receiver:8080/hook` as the job's `url`. Always give the service name after `--profile demo`: with the flag alone, Compose ignores `COMPOSE_PROFILES` from `.env` and leaves out MongoDB.

`scripts/smoke.sh` runs these steps and checks that the job completes. CI runs it on every push.

</details>

## Features

| Area | What you get |
|---|---|
| **Delivery** | One-off, delayed and scheduled jobs. Fixed, linear or exponential retries with jitter, and `Retry-After` support |
| **Crash recovery** | Leases, fencing numbers and a reaper. A dead worker's job is retried and its late writes are refused |
| **Cron** | Time zones, and one run per due time however many workers you have |
| **Queues** | Priority, concurrency limit and rate limit for each queue |
| **Dead letters** | Failed jobs kept with their last error, to retry or discard |
| **Security** | Signed requests, an SSRF guard, secrets encrypted at rest, API keys stored as hashes |
| **Accounts** | Sign-in with an HttpOnly cookie, password change, a list of signed-in devices and remote sign-out |
| **Operations** | Prometheus metrics, `/health` and `/ready`, and written runbooks |

### Not built yet

- Exactly-once delivery. No HTTP scheduler can promise it.
- Inviting other people into your organization, and password reset by email. See [accounts](#accounts) for the reset command.
- Removing old job history by itself. The [runbook](docs/runbooks.md) shows how to clear it.

## Verify a delivery

Every request carries `Relay-Timestamp` and `Relay-Signature: v1=<hex>`. The hex is `HMAC-SHA256(secret, "<timestamp>.<raw body>")` with your project's signing secret. For 24 hours after a rotation the header holds two entries joined by a comma. Accept either.

Check the raw bytes you received, not a re-serialized copy of the JSON.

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

The unit tests run both snippets against signatures made by the server.

## Accounts

`ALLOW_REGISTRATION` decides who can sign up: `true` (the default) lets the first person in and then closes, `always` keeps it open, `false` closes it.

Relay sends no email, so a forgotten password is reset on the server. This prints a new password once and signs that account out everywhere:

```bash
docker compose run --rm api dist/resetPassword.js you@example.com
```

## Settings

Only two are required. Compose will not start without them.

<details>
<summary><strong>All settings</strong></summary>

| Variable | Default | Required | What it does |
|---|---|---|---|
| `JWT_SECRET` | none | yes | Signs dashboard session tokens. At least 32 bytes. |
| `RELAY_ENCRYPTION_KEY` | none | yes | Base64 of exactly 32 bytes. Encrypts signing secrets and job header values at rest (AES-256-GCM). Back it up: without it those values cannot be read. |
| `MONGODB_URI` | `mongodb://localhost:27017` (compose: `mongodb://mongo:27017/?replicaSet=rs0`) | no | MongoDB connection string. MongoDB 6.0 or newer. |
| `MONGODB_DB` | `job_scheduler` | no | Database name. |
| `PORT` | `4000` | no | API listen port. |
| `ALLOW_REGISTRATION` | `true` | no | `true`: open only while no user exists. `false`: closed. `always`: always open. |
| `RELAY_ALLOWED_HOSTS` | empty | no | Comma-separated hostnames exempt from the private-address block. Exact match, case-insensitive, no ports. |
| `RELAY_ALLOW_PRIVATE_TARGETS` | `false` | no | `true` lets jobs reach private addresses. Link-local and cloud metadata addresses stay blocked. |
| `DASHBOARD_ORIGIN` | `http://localhost:5173` | no | The one other origin that may call `/api` with a session. The bundled setup does not need it. |
| `TRUST_PROXY` | `false` (compose: `1`) | no | Whether to believe `X-Forwarded-For`: `false`, `true`, or the number of proxy hops. Decides the client IP used by login rate limits, and whether the session cookie is marked `Secure`. |
| `METRICS_TOKEN` | empty | no | When set, `/metrics` needs `Authorization: Bearer <token>`. When empty, `/metrics` answers loopback peers only. |
| `WORKER_METRICS_PORT` | `9464` | no | Port of each worker's `/metrics` and `/health`. |
| `V1_RATE_LIMIT_PER_SEC` | `50` | no | Requests per second per API key on `/v1`. Integer, at least 1. |
| `WORKER_NAME` | `worker-<hostname>-<pid>` | no | Name shown on the Workers page. |
| `WORKER_CONCURRENCY` | `5` | no | Jobs one worker runs at once. |
| `POLL_INTERVAL_MS` | `2000` | no | How often a worker polls for jobs. |
| `HEARTBEAT_INTERVAL_MS` | `5000` | no | How often a worker reports it is alive. |

Compose-only variables, also in `.env.example`: `CLIENT_PORT` (host port of the dashboard, default 5173), `TRUSTED_PROXY_CIDR` (see [docs/deployment.md](docs/deployment.md)), `WORKER_REPLICAS` (default 2), `COMPOSE_PROFILES` (`bundled-mongo`), and for the demo receiver `RELAY_SIGNING_SECRET` and `FAIL_RATE`.

Compose also reads `CLIENT_PORT` (default 5173), `TRUSTED_PROXY_CIDR` (see [docs/deployment.md](docs/deployment.md)), `WORKER_REPLICAS` (default 2), `COMPOSE_PROFILES` (`bundled-mongo`), and for the demo receiver `RELAY_SIGNING_SECRET` and `FAIL_RATE`.

</details>

## How it fits together

```mermaid
flowchart LR
  B[Browser] -->|website and dashboard| N[nginx]
  S[Your services] -->|"/v1, API key"| N
  N -->|"/api and /v1"| A[API: Express]
  A --> M[(MongoDB)]
  W[Workers: claim, renew, reap] --> M
  W -->|signed request| E[Your endpoint]
```

| Part | Tools |
|---|---|
| Website and dashboard | React 19, TypeScript, Vite, GSAP, Lenis, two components from React Bits |
| Server | Node.js, Express, Zod |
| Database | MongoDB |
| Tests | Jest, Vitest, a chaos test, on real MongoDB 6 and 7 in CI |

## Run it from source

You need Node.js 22 and MongoDB 6.0 or newer.

```bash
# API on http://localhost:4000
cd server
cp .env.example .env         # set JWT_SECRET and RELAY_ENCRYPTION_KEY
npm ci
npm run migrate
npm run dev
npm run worker               # in a second terminal
```

```bash
# Website on http://localhost:5173
cd client
cp .env.example .env
npm ci
npm run dev
```

`npm run seed` in `server/` fills an empty database with sample projects and a login, `admin@demo.com` with `demo1234`. The password is public, so never seed a server that others can reach.

[CONTRIBUTING.md](CONTRIBUTING.md) covers tests and how to send a change.

## Documentation

| Read this | For |
|---|---|
| [docs/api.md](docs/api.md) | The `/v1` API and the dashboard API |
| [docs/deployment.md](docs/deployment.md) | A server with HTTPS, backups, a checklist |
| [docs/delivery-guarantees.md](docs/delivery-guarantees.md) | What happens to a job when things fail, and what is tested |
| [docs/architecture.md](docs/architecture.md) | The parts and the life of a job |
| [docs/design-decisions.md](docs/design-decisions.md) | Why it is built this way |
| [docs/website.md](docs/website.md) | The website's design, its scenes and how to change them |
| [docs/runbooks.md](docs/runbooks.md) | Upgrades, stuck jobs, secret rotation, alerts |
| [docs/er-diagram.md](docs/er-diagram.md) | The data model |
| [CHANGELOG.md](CHANGELOG.md) | What changed |

## Licence

[MIT](LICENSE.md). Two animation components in `client/src/vendor/react-bits` come from React Bits under its own licence, which is kept beside them.
