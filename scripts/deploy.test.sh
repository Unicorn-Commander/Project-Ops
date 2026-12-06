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
if [ "$PROBE_RESULT" = 503 ]; then exit 22; fi
EOF
cat > "$scratch/bin/sleep" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$scratch/bin/"*

export PATH="$scratch/bin:$PATH" PROBE_CALLS="$scratch/calls"
PROBE_RESULT=503 "$scratch/scripts/deploy.sh" > "$scratch/failure-output" 2>&1 && {
  echo '503 readiness unexpectedly passed deploy' >&2
  exit 1
}
grep -q '/api/v1/health/ready' "$PROBE_CALLS"
! grep -q 'Deployment Complete' "$scratch/failure-output"

: > "$PROBE_CALLS"
PROBE_RESULT=200 "$scratch/scripts/deploy.sh" > "$scratch/success-output" 2>&1
grep -q '/api/v1/health/ready' "$PROBE_CALLS"
grep -q 'Deployment Complete' "$scratch/success-output"
! grep -q 'example.com' "$scratch/success-output"
echo 'deploy readiness gate tests passed'
