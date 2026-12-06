#!/usr/bin/env bash
set -euo pipefail

source_script="$(cd "$(dirname "$0")" && pwd)/deploy.sh"
scratch=$(mktemp -d "${TMPDIR:-/tmp}/po-deploy-test.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
mkdir -p "$scratch/scripts" "$scratch/infrastructure/docker" "$scratch/bin"
cp "$source_script" "$scratch/scripts/deploy.sh"
printf 'DOMAIN=portal.example.com\nAPI_DOMAIN=api.example.com\n' > "$scratch/infrastructure/docker/.env"

cat > "$scratch/bin/docker" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = inspect ]; then echo healthy; fi
EOF
cat > "$scratch/bin/curl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$PROBE_CALLS"
output_path=/dev/null
while [ "$#" -gt 0 ]; do
  if [ "$1" = -o ]; then
    output_path="$2"
    shift 2
  else
    shift
  fi
done
if [ "$PROBE_RESULT" = 503 ]; then
  printf '{"status":"error","details":{"database":{"status":"down","reason":"query_failed"}}}\n' > "$output_path"
  printf '503'
  exit 22
fi
printf '{"status":"ok"}\n' > "$output_path"
printf '200'
EOF
cat > "$scratch/bin/sleep" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$scratch/bin/"*

export PATH="$scratch/bin:$PATH" PROBE_CALLS="$scratch/calls"
set +e
PROBE_RESULT=503 "$scratch/scripts/deploy.sh" > "$scratch/failure-stdout" 2> "$scratch/failure-stderr"
failure_status=$?
set -e
if [ "$failure_status" -eq 0 ]; then
  echo '503 readiness unexpectedly passed deploy' >&2
  exit 1
fi
grep -q '/api/v1/health/ready' "$PROBE_CALLS"
grep -q 'still running and NOT ready' "$scratch/failure-stderr"
grep -q 'HTTP 503; reason=query_failed' "$scratch/failure-stderr"
grep -q 'docker compose logs project-ops-backend' "$scratch/failure-stderr"
grep -q 'Previous image rollback command unavailable' "$scratch/failure-stderr"
! grep -q 'Deployment Complete' "$scratch/failure-stdout" "$scratch/failure-stderr"

: > "$PROBE_CALLS"
PROBE_RESULT=200 "$scratch/scripts/deploy.sh" > "$scratch/success-output" 2>&1
grep -q '/api/v1/health/ready' "$PROBE_CALLS"
grep -q 'Deployment Complete' "$scratch/success-output"
! grep -q 'example.com' "$scratch/success-output"
echo 'deploy readiness gate tests passed'
