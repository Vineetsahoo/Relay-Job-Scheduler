#!/usr/bin/env bash
# End-to-end smoke test of the compose stack (CI `docker` job; also runnable locally).
#   1 up   2 wait for /health   3 register, project, API key, queue   4 start the echo receiver with
#   the project's signing secret   5 POST an http job to it   6 poll to `completed` (60 s)   7 down -v
# The signing secret is returned once by POST /api/projects, and the receiver needs it, so the
# receiver (compose profile `demo`) is started only after the project exists. FAIL_RATE=0 makes
# the receiver deterministic: the smoke test checks the wiring, not retry behaviour (chaos does that).
# Set KEEP_UP=1 to leave the stack running. Needs docker compose, curl, jq, openssl.
set -euo pipefail
cd "$(dirname "$0")/.."

# A dedicated project name: `down -v` below can then never touch a real stack's volumes.
export COMPOSE_PROJECT_NAME=relay-smoke
# The demo echo receiver is an internal host; the SSRF guard must be told it is allowed.
export RELAY_ALLOWED_HOSTS=echo-receiver

PORT="${CLIENT_PORT:-5173}"
BASE="http://localhost:${PORT}"
TMP_ENV_CREATED=0

cleanup() {
  rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "::group::compose ps"; docker compose --profile demo ps -a || true; echo "::endgroup::"
    echo "::group::compose logs"; docker compose --profile demo logs --no-color --tail=200 || true; echo "::endgroup::"
    echo "SMOKE TEST FAILED (exit $rc)"
  fi
  if [ "${KEEP_UP:-0}" != "1" ]; then docker compose --profile demo down -v --remove-orphans || true; fi
  if [ "$TMP_ENV_CREATED" = 1 ]; then rm -f .env; fi
  exit "$rc"
}
trap cleanup EXIT

if [ ! -f .env ]; then
  cp .env.example .env
  TMP_ENV_CREATED=1
  sed -i "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -base64 32)|; s|^RELAY_ENCRYPTION_KEY=.*|RELAY_ENCRYPTION_KEY=$(openssl rand -base64 32)|" .env
fi

api() { # api METHOD PATH [TOKEN] [JSON]
  curl -fsS -X "$1" "${BASE}$2" -H "Content-Type: application/json" \
    ${3:+-H "Authorization: Bearer $3"} ${4:+-d "$4"}
}

echo "1. docker compose up"
docker compose up -d --build

echo "2. waiting for ${BASE}/health"
for i in $(seq 1 120); do
  if curl -fsS "${BASE}/health" >/dev/null 2>&1; then break; fi
  if [ "$i" = 120 ]; then echo "api never became healthy"; exit 1; fi
  sleep 1
done

echo "3. register, project, API key, queue"
EMAIL="smoke-$(date +%s)@example.com"
REG=$(api POST /api/auth/register "" "{\"name\":\"Smoke\",\"email\":\"$EMAIL\",\"password\":\"smoke-test-password\",\"organization_name\":\"Smoke Org\"}")
TOKEN=$(jq -er .token <<<"$REG"); ORG=$(jq -er .organization.id <<<"$REG")
PROJ=$(api POST /api/projects "$TOKEN" "{\"organization_id\":\"$ORG\",\"name\":\"smoke\"}")
PROJECT_ID=$(jq -er .id <<<"$PROJ"); SECRET=$(jq -er .signing_secret <<<"$PROJ")
KEY=$(api POST "/api/projects/$PROJECT_ID/api-key" "$TOKEN" '{}' | jq -er .key)
api POST /api/queues "$TOKEN" "{\"project_id\":\"$PROJECT_ID\",\"name\":\"smoke\",\"retry_policy\":{\"strategy\":\"fixed\",\"base_delay_seconds\":1,\"max_delay_seconds\":1,\"max_attempts\":3}}" >/dev/null

echo "4. starting the echo receiver with the project's signing secret"
RELAY_SIGNING_SECRET="$SECRET" FAIL_RATE=0 docker compose --profile demo up -d --build --wait echo-receiver

echo "5. POST an http job"
JOB=$(api POST /v1/queues/smoke/jobs "$KEY" '{"type":"http","payload":{"url":"http://echo-receiver:8080/hook","method":"POST","body":{"hello":"relay"}}}')
JOB_ID=$(jq -er .id <<<"$JOB")

echo "6. polling job $JOB_ID (60 s)"
deadline=$((SECONDS + 60))
while :; do
  STATUS=$(api GET "/v1/jobs/$JOB_ID" "$KEY" | jq -er .status)
  echo "   status=$STATUS"
  [ "$STATUS" = completed ] && break
  if [ "$STATUS" = dead_letter ] || [ "$STATUS" = cancelled ]; then echo "job ended as $STATUS"; exit 1; fi
  if [ "$SECONDS" -ge "$deadline" ]; then echo "timed out waiting for completion"; exit 1; fi
  sleep 2
done
echo "smoke test passed"
