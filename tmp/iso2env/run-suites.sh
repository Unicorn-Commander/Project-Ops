#!/usr/bin/env bash
# Run the six ISO-2 suites against the local throwaway Postgres.
set -uo pipefail
cd backend
export DATABASE_URL="postgresql://postgres:REMOVED@127.0.0.1:15432/project_ops?schema=public"
export PROJECT_OPS_APP_DATABASE_URL="postgresql://project_ops_app:REMOVED@127.0.0.1:15432/project_ops?schema=public"
export INVITATION_ADMIN_DATABASE_URL="$DATABASE_URL"
export INVITATION_APP_DATABASE_URL="$PROJECT_OPS_APP_DATABASE_URL"
node --experimental-vm-modules ./node_modules/jest/bin/jest.js --config tests/jest-integration.json \
  --runInBand --runTestsByPath \
  tests/integration/iso2/iso2-billing.integration.test.ts \
  tests/integration/iso2/iso2-timesheets.integration.test.ts \
  tests/integration/iso2/iso2-time-entries.integration.test.ts \
  tests/integration/iso2/iso2-billing-rates.integration.test.ts \
  tests/integration/iso2/iso2-orgs-automations.integration.test.ts \
  tests/integration/iso2/iso2-custom-fields.integration.test.ts
rc=$?
echo "JEST_EXIT=$rc"
exit $rc
