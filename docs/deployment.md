# Deployment

This guide takes Relay from a clean Linux VM to a public HTTPS address. It is written for the Docker Compose setup in this repository: MongoDB, a one-shot migration, the API, two workers and an nginx container that serves the dashboard and proxies `/api`, `/v1` and `/health`.

A word on what has been tested. The compose file, the smoke test and the chaos test run in CI. The Caddy setup, Atlas and the PaaS notes below follow from reading the code and configuration; they have not been run end to end on a real server, and the guide says where that matters.

## 1. A single VM with Docker Compose and Caddy

You need a VM (1 vCPU and 2 GB of memory is enough to start), a domain name, Docker with Compose v2, and ports 80 and 443 open to the internet. Port 22 for SSH is up to you. Do not open 5173 or any other port.

### Point DNS at the VM

Create an `A` (and `AAAA` if you use IPv6) record, for example `relay.example.com`, with the VM's public address. Caddy can only get a certificate once this resolves.

### Get the code and generate secrets

```bash
git clone https://github.com/Vineetsahoo/relay-job-scheduler.git
cd relay-job-scheduler
cp .env.example .env
sed -i "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -base64 32)|; s|^RELAY_ENCRYPTION_KEY=.*|RELAY_ENCRYPTION_KEY=$(openssl rand -base64 32)|" .env
chmod 600 .env
```

`JWT_SECRET` signs dashboard sessions. `RELAY_ENCRYPTION_KEY` encrypts every project's signing secret and the header values of jobs. **Copy `.env` (or at least the encryption key) to a password manager or other safe place now.** If you lose the key, all stored signing secrets and job headers become unreadable and cannot be recovered; see the rotation notes in [runbooks.md](runbooks.md). Keep the key apart from your database backups.

Open `.env` and set at least:

```
DASHBOARD_ORIGIN=https://relay.example.com
TRUSTED_PROXY_CIDR=172.16.0.0/12
METRICS_TOKEN=<openssl rand -hex 24>
```

`DASHBOARD_ORIGIN` is only used for CORS and is not needed for the bundled dashboard, which calls its own origin; setting it does no harm. `METRICS_TOKEN` and `TRUSTED_PROXY_CIDR` are explained below.

### Keep the dashboard port off the internet

Compose publishes the dashboard container as `0.0.0.0:5173`. Docker writes its own firewall rules that bypass `ufw`, so a firewall rule alone does not hide it. Bind it to loopback with an override file. Compose loads `docker-compose.override.yml` automatically. The `!override` tag needs Compose 2.24 or newer.

```yaml
# docker-compose.override.yml
services:
  client:
    ports: !override
      - "127.0.0.1:5173:8080"
```

(`docker compose config` shows the port as `host_ip: 127.0.0.1` with this file.) If you change `CLIENT_PORT` in `.env`, change it here too.

### Start Relay

```bash
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:5173/health
```

The first start builds the images, waits for MongoDB to become primary, runs the migration, then starts the API, workers and dashboard.

### Caddy

Install Caddy on the host from your distribution or from caddyserver.com, then use this `/etc/caddy/Caddyfile`:

```
relay.example.com {
	encode zstd gzip
	reverse_proxy 127.0.0.1:5173
}
```

Reload it with `sudo systemctl reload caddy`. Caddy gets and renews a Let's Encrypt certificate on its own, redirects HTTP to HTTPS, and sends `X-Forwarded-For` to the upstream. Optional, once you are sure everything works over HTTPS, add inside the site block: `header Strict-Transport-Security "max-age=31536000"`.

Caddy sets no limit on request bodies, so the limits you see come from nginx (2 MB on `/api`, 6 MB on `/v1`) and from the API itself.

### Real client IPs and the login rate limit

Login and registration are limited per client IP (10 a minute). The API takes the IP from `X-Forwarded-For`, and it trusts exactly one proxy hop (`TRUST_PROXY=1`, the compose default), which is the bundled nginx. nginx in turn only believes the `X-Forwarded-For` it receives from addresses listed in `TRUSTED_PROXY_CIDR`, and its default of `127.0.0.1/32` trusts nothing that can reach the container.

With Caddy on the host, nginx sees Caddy's connection as coming from the Docker network's gateway address, which is in a private range such as `172.18.0.1`. So set `TRUSTED_PROXY_CIDR` to a range covering it. `172.16.0.0/12` covers Docker's default networks. For a tighter value, find the gateway with `docker network inspect <project>_default` and use that address as `/32`. Then run `docker compose up -d` so the client container restarts with the new value.

If you skip this, nginx ignores Caddy's header and every visitor looks like the same IP. The login limit then applies to everyone at once, which an attacker can use to lock others out for a minute at a time. Check that it works by looking at a login in the API logs (`docker compose logs api`) from your own address, or by confirming that two different networks do not share a limit. This part has not been tested on a live VM; verify it.

### Cookies, CORS and tokens

The dashboard session is a cookie, `relay_session`: `HttpOnly`, `SameSite=Lax`, limited to `/api`, and valid for 7 days. It is marked `Secure` when the visitor used HTTPS. The API learns that from `X-Forwarded-Proto`, which Caddy sets and nginx passes on. After signing in over HTTPS, check in the browser's developer tools that the cookie says `Secure`.

A session also has a record in MongoDB, so signing out, changing the password or using **Sign out other devices** ends it on the server. Writes that use the cookie need an `X-Relay-Client` header, which protects against cross-site requests.

In this setup the browser, the dashboard and the API share one origin, so CORS never comes into play. nginx sends a Content Security Policy and the usual hardening headers for the dashboard; helmet does the same for API responses. `/v1` has no CORS at all, on purpose: it is for servers.

### First user, then close registration

With the default `ALLOW_REGISTRATION=true`, registration is open only while the install has no users. Open `https://relay.example.com`, register, and it closes itself. To make that explicit and survive a wiped database, set `ALLOW_REGISTRATION=false` in `.env` afterwards and run `docker compose up -d` (this recreates the API; workers are recreated too because the variable is shared). Details and what `always` means are in [runbooks.md](runbooks.md#deployment-model).

Do the registration immediately after the first start. Until then anyone who finds the address can claim the install.

Then in the dashboard: **+ New project** (copy the signing secret, it is shown once), Settings, **Create key** (also shown once), and create a queue.

### Webhook targets and the SSRF guard

By default Relay refuses to deliver to private, loopback and link-local addresses, to `localhost`, and to cloud metadata addresses, and it checks every redirect. Public targets just work. If a target lives on your own network, name it:

```
RELAY_ALLOWED_HOSTS=hooks.internal.example.com,billing-service
```

These are exact host names, without ports. `RELAY_ALLOW_PRIVATE_TARGETS=true` opens all private ranges at once (link-local and metadata stay blocked); prefer the allowlist. Both settings are read at startup by the API and the workers.

### Metrics and Prometheus

`/metrics` is not proxied by nginx and the API and worker ports are not published, so Prometheus has to run on the same Docker network. With `METRICS_TOKEN` set, both the API (`api:4000`) and every worker (`worker:9464`) require `Authorization: Bearer <token>`. Without a token they answer only loopback connections, which a Prometheus container is not.

A quick manual check:

```bash
docker compose exec api node -e "fetch('http://127.0.0.1:4000/metrics', {headers:{authorization:'Bearer '+process.env.METRICS_TOKEN}}).then(r=>r.text()).then(t=>console.log(t.split('\n').filter(l=>l.startsWith('relay_')).slice(0,20).join('\n')))"
```

A sketch of a Prometheus service to add to `docker-compose.override.yml` (untested; adapt as needed):

```yaml
services:
  prometheus:
    image: prom/prometheus:v2.55.1
    restart: unless-stopped
    volumes:
      - ./prometheus.yml:/etc/prometheus/prometheus.yml:ro
      - ./metrics-token:/etc/prometheus/metrics-token:ro
      - prometheus-data:/prometheus
volumes:
  prometheus-data:
```

```yaml
# prometheus.yml
scrape_configs:
  - job_name: relay-api
    authorization: { credentials_file: /etc/prometheus/metrics-token }
    static_configs: [{ targets: ["api:4000"] }]
  - job_name: relay-worker
    authorization: { credentials_file: /etc/prometheus/metrics-token }
    dns_sd_configs: [{ names: ["worker"], type: A, port: 9464 }]
```

`metrics-token` is a file holding only the token. The `worker` name resolves to every worker replica. Alert ideas are in [runbooks.md](runbooks.md#metrics-and-alerts). Do not publish `/metrics` through Caddy. If you ever do reverse-proxy to the API from the same host, remember that loopback-only access then lets the proxy itself in; always set `METRICS_TOKEN` in production.

## 2. An external MongoDB (for example Atlas)

Relay needs MongoDB 6.0 or newer. Use an external one when you want managed backups and failover.

1. Create the cluster and a database user with read and write access to the Relay database (`job_scheduler` unless you set `MONGODB_DB`).
2. Allow the VM's public IP in the cluster's network access list (Atlas: Network Access, IP Access List). With a dynamic IP or many hosts, you will keep hitting this; a fixed address or a private link is easier.
3. Take the connection string (for Atlas, `mongodb+srv://...`) and put it in `.env`, with the bundled MongoDB turned off:

```
# COMPOSE_PROFILES=bundled-mongo      <- delete or comment out this line
MONGODB_URI=mongodb+srv://relay:<password>@cluster0.example.mongodb.net/?retryWrites=true&w=majority
MONGODB_DB=job_scheduler
```

URL-encode special characters in the password. Without the `bundled-mongo` profile the `mongo` service does not start, and the other services' dependency on it is optional (`required: false`), so they start anyway. `MONGODB_URI` set to an empty value falls back to the bundled address, so make sure it has content.

Notes:

- **Replica set:** the code uses no multi-document transactions, change streams or anything else that needs one. The bundled MongoDB runs as a one-node replica set, CI tests on replica sets, and Atlas clusters are replica sets anyway. A standalone `mongod` should also work, but it is not a tested configuration.
- **Features used:** aggregation-pipeline updates and `$$NOW`, `$dateAdd` and `$dateTrunc`, which is why 6.0 is the floor. Atlas's shared tiers have not been checked against these; if you hit an unsupported-command error, use a dedicated tier.
- **Timeouts:** the driver gives up on server selection and connect after 10 s and on a socket after 30 s.
- **Backups** become the provider's job; still take a `mongodump` before upgrades.
- Latency matters: workers make several small writes per job. Put the VM in the same region as the cluster.
- The bundled MongoDB has no authentication and is reachable only on the compose network. If you keep it, that is acceptable on a single VM where nothing else shares the network. For anything more, use an authenticated one.

## 3. Backups and upgrades

### Backups

For the bundled MongoDB:

```bash
docker compose exec -T mongo mongodump --archive --gzip --db job_scheduler > relay-$(date +%F).archive.gz
```

Restore into an empty database (with the API and workers stopped) using `mongorestore --archive --gzip --drop` from the same container, piping the file in. For an external MongoDB, run `mongodump --uri "$MONGODB_URI" --db job_scheduler --archive --gzip` from anywhere that can reach it.

Run it from cron at least daily and copy the archives off the machine. Back up `.env` separately, especially `RELAY_ENCRYPTION_KEY`, and test a restore once. The `mongo-data` Docker volume holds the data, but a volume is not a backup.

### Upgrades

```bash
git pull
docker compose up -d --build
docker compose logs migrate     # shows the migration report
```

The `migrate` service runs first, on every `up`, and the API and workers wait for it to finish. The migration is safe to repeat and builds any new indexes. Workers have a 40-second stop grace period, so a restart lets running jobs finish; anything still running after 30 seconds is released and retried without using an attempt. Take a `mongodump` before a major version. Upgrading from v1 has extra steps: see [runbooks.md](runbooks.md#upgrade-from-v1-to-v2).

Scaling workers: set `WORKER_REPLICAS` and `WORKER_CONCURRENCY` in `.env` and run `docker compose up -d`.

## 4. Production checklist

- [ ] DNS resolves and `https://relay.example.com/health` returns `{"status":"ok"...}`.
- [ ] `JWT_SECRET` and `RELAY_ENCRYPTION_KEY` were generated with `openssl rand -base64 32`, and the encryption key is backed up somewhere other than the server.
- [ ] `.env` has mode 600 and is not committed.
- [ ] The dashboard port is bound to `127.0.0.1` (check with `ss -ltn`), and only 80 and 443 are reachable from outside.
- [ ] First user registered, then `ALLOW_REGISTRATION=false`.
- [ ] `TRUSTED_PROXY_CIDR` set to cover the proxy in front of nginx, `TRUST_PROXY` left at 1.
- [ ] `METRICS_TOKEN` set, and Prometheus scraping the API and workers.
- [ ] Alerts for workers down, dead letters, slot drift and `/ready`.
- [ ] `RELAY_ALLOW_PRIVATE_TARGETS` is `false`; internal targets are listed in `RELAY_ALLOWED_HOSTS`.
- [ ] The signing secret is in every receiver, and the receivers verify the signature and dedupe on `Relay-Job-Id`.
- [ ] Nightly `mongodump` copied off the machine, and a restore tested.
- [ ] You know the unattended upgrade path: `git pull`, `docker compose up -d --build`.
- [ ] At least two workers running (`WORKER_REPLICAS`), so one restart does not stop delivery.

## 5. Platform services (Render, Railway, Fly.io)

Relay is a few ordinary processes plus MongoDB, so it fits these platforms. I have not deployed it to any of them and the details of their dashboards change, so this lists what you need, not click paths.

- **MongoDB:** do not assume the platform offers a managed MongoDB 6.0+. The simple route is Atlas (or another hosted MongoDB) with the platform's outbound addresses allowed in its access list. Running MongoDB yourself on the platform needs a persistent volume and is more work than it looks.
- **One web service for the API:** build from `server/` with the Dockerfile. The image's default command is `dist/index.js`. Expose port 4000 (or set `PORT`). Health check path: `/health` (liveness) or `/ready`.
- **One or more worker services:** the same image with the command `dist/worker.js`. They need no public port; give them the same environment variables. Run at least two. The worker's health endpoint is `/health` on `WORKER_METRICS_PORT` (9464) if the platform wants one.
- **A migration step that runs before each deploy:** the same image with command `dist/migrate.js` (a pre-deploy command, release command or one-off job, whichever the platform calls it). It must succeed before the API and workers start; they refuse to start on an unmigrated database.
- **The dashboard:** either use the `client/` Dockerfile (nginx, port 8080; it proxies `/api`, `/v1` and `/health` to a host named `api` on port 4000, so on a platform without that host name you have to edit `client/nginx.conf.template`), or build the dashboard as static files with `VITE_API_URL=https://api.example.com npm run build` and host them anywhere. In the static case the browser calls the API directly, so set the API's `DASHBOARD_ORIGIN` to the dashboard's exact origin, and the API must be reachable over HTTPS.
- **Environment:** `JWT_SECRET`, `RELAY_ENCRYPTION_KEY`, `MONGODB_URI`, `MONGODB_DB`, `METRICS_TOKEN`, `ALLOW_REGISTRATION` on every service; the same encryption key on the API and the workers or deliveries fail.
- **`TRUST_PROXY`:** set it to the number of proxies between the internet and the API (often 1). Too low and every client shares one IP for the login limit. Too high lets clients pick their own IP.
- **Read-only root filesystem and non-root user** are used in compose; most platforms do not need you to repeat them.

Because the login rate limiter keeps its counters in each API process's memory, several API replicas each enforce their own limit. The `/v1` limit is shared through MongoDB.
