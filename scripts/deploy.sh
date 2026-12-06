#!/bin/bash
# Deploy Project Ops to the host this script is run on.
# Reads infrastructure/docker/.env for ${DOMAIN}, ${API_DOMAIN}, etc.
set -euo pipefail

cd "$(dirname "$0")/.."
PROJECT_DIR=$(pwd)

if [ ! -f "$PROJECT_DIR/infrastructure/docker/.env" ]; then
  echo "ERROR: $PROJECT_DIR/infrastructure/docker/.env is missing." >&2
  echo "Copy .env.example and fill in real values before deploying." >&2
  exit 1
fi

# Load compose configuration from the local deployment file.
set -a
. "$PROJECT_DIR/infrastructure/docker/.env"
set +a

echo "=== Project Ops Deployment ==="
echo ""

echo "1. Building + starting all containers..."
cd "$PROJECT_DIR/infrastructure/docker"
docker compose up -d --build

echo ""
echo "2. Waiting for backend to become healthy..."
healthy=false
for i in {1..30}; do
  status=$(docker inspect -f '{{.State.Health.Status}}' project-ops-backend 2>/dev/null || echo missing)
  if [ "$status" = "healthy" ]; then healthy=true; break; fi
  sleep 2
done
if [ "$healthy" != true ]; then
  {
    echo "ERROR: backend did not become live (container health status: $status)."
    echo "Inspect its state: cd \"$PROJECT_DIR/infrastructure/docker\" && docker compose ps project-ops-backend"
    echo "Read its logs: cd \"$PROJECT_DIR/infrastructure/docker\" && docker compose logs project-ops-backend"
  } >&2
  exit 1
fi

echo "Waiting for database readiness..."
ready=false
ready_body=$(mktemp "${TMPDIR:-/tmp}/project-ops-readiness.XXXXXX")
trap 'rm -f "$ready_body"' EXIT
last_status=000
for i in {1..30}; do
  : > "$ready_body"
  # --fail-with-body keeps the fixed readiness reason on a 503 while retaining
  # curl's non-zero exit status.
  if last_status=$(curl -sS --fail-with-body --max-time 3 -o "$ready_body" -w '%{http_code}' http://127.0.0.1:3201/api/v1/health/ready); then
    ready=true
    break
  fi
  sleep 2
done
if [ "$ready" != true ]; then
  [[ "$last_status" =~ ^[0-9]{3}$ ]] || last_status=000
  last_reason=$(tr '\n' ' ' < "$ready_body" | sed -nE 's/.*"database"[[:space:]]*:[[:space:]]*\{[^}]*"message"[[:space:]]*:[[:space:]]*"([^"]*)".*/\1/p')
  case "$last_reason" in
    probe_timeout|probe_busy|query_failed) ;;
    *) last_reason=unavailable ;;
  esac
  {
    echo "ERROR: backend is still running and NOT ready."
    echo "Last readiness answer: HTTP $last_status; reason=$last_reason."
    echo "Read its logs: cd \"$PROJECT_DIR/infrastructure/docker\" && docker compose logs project-ops-backend"
    echo "Previous image rollback command unavailable: deploy.sh does not record the previous image."
  } >&2
  exit 1
fi
docker compose ps

echo ""
# PO-155-G2: refuse `prisma db push` on deploy. db push infers the diff from
# the live schema and is not a migration — on a ring with an existing schema it
# can silently drop/recreate columns and tables. Rings must apply committed
# migrations only: `prisma migrate deploy` (see backend/prisma/migrations/README.md).
# This step IS the migration step for a ring deploy: the backend container runs
# node dist/main.js and does NOT run migrations on boot. Rings are baselined
# (see backend/prisma/migrations/README.md); a ring without _prisma_migrations
# history must be baselined first.
echo "3. Verifying Prisma migrations (migrate deploy) ..."
docker exec project-ops-backend npx prisma migrate deploy

echo ""
echo "=== Deployment Complete ==="
