#!/usr/bin/env bash
set -euo pipefail

source_script="$(cd "$(dirname "$0")" && pwd)/deploy.sh"
real_curl=$(command -v curl)
scratch=$(mktemp -d "${TMPDIR:-/tmp}/po-deploy-test.XXXXXX")
trap 'if [ -n "${stub_pid:-}" ]; then kill "$stub_pid" 2>/dev/null || true; fi; rm -rf "$scratch"' EXIT
mkdir -p "$scratch/scripts" "$scratch/infrastructure/docker" "$scratch/bin"
cp "$source_script" "$scratch/scripts/deploy.sh"
printf 'DOMAIN=portal.example.com\nAPI_DOMAIN=api.example.com\n' > "$scratch/infrastructure/docker/.env"

cat > "$scratch/bin/docker" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = inspect ]; then echo "${INSPECT_RESULT:-healthy}"; fi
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
  printf '{"status":"error","details":{"database":{"status":"down","message":"query_failed"}}}\n' > "$output_path"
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
INSPECT_RESULT=unhealthy "$scratch/scripts/deploy.sh" > "$scratch/live-stdout" 2> "$scratch/live-stderr"
live_status=$?
set -e
[ "$live_status" -ne 0 ]
grep -q 'container health status: unhealthy' "$scratch/live-stderr"
grep -q 'docker compose ps project-ops-backend' "$scratch/live-stderr"
grep -q 'docker compose logs project-ops-backend' "$scratch/live-stderr"
! grep -q 'Deployment Complete' "$scratch/live-stdout" "$scratch/live-stderr"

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

# Exercise real curl (8.5 on hosts, 7.88.1 in CI) against a loopback response.
# The first 503 must be retried, then a 200 must allow migration and success.
cat > "$scratch/stub.js" <<'EOF'
const http = require('http');
const fs = require('fs');
let count = 0;
const server = http.createServer((_request, response) => {
  count += 1;
  fs.writeFileSync(process.argv[3], String(count));
  response.writeHead(count === 1 ? 503 : 200, { 'Content-Type': 'application/json' });
  response.end(count === 1
    ? '{"status":"error","details":{"database":{"status":"down","message":"query_failed"}}}'
    : '{"status":"ok"}');
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(process.argv[2], String(server.address().port)));
EOF
node "$scratch/stub.js" "$scratch/port" "$scratch/requests" &
stub_pid=$!
for i in {1..100}; do
  [ -s "$scratch/port" ] && break
  /bin/sleep 0.05
done
[ -s "$scratch/port" ]
ln -sf "$real_curl" "$scratch/bin/curl"
# GNU sed -i is available in CI; rewrite only the scratch copy.
sed -i "s#http://127.0.0.1:3201/api/v1/health/ready#http://127.0.0.1:$(cat "$scratch/port")/api/v1/health/ready#" "$scratch/scripts/deploy.sh"
"$scratch/scripts/deploy.sh" > "$scratch/real-curl-output" 2>&1
[ "$(cat "$scratch/requests")" = 2 ]
grep -q 'Deployment Complete' "$scratch/real-curl-output"
echo 'deploy readiness gate tests passed'
