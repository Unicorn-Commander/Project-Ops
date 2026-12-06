#!/usr/bin/env bash
set -euo pipefail
repo_root=$(cd "$(dirname "$0")/.." && pwd)
test ! -e "$repo_root/infrastructure/scripts/healthcheck.sh"
echo 'legacy healthcheck absent'
