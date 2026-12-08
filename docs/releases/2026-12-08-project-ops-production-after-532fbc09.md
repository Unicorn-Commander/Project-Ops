# Project-Ops production kit note: every merge after 532fbc09

Date: 2026-12-08. Production release target: 9f06c581 (dogfood a6a1fce5 held
overnight). Last production release on record: 532fbc09 (2026-11-30).
Source: `git log --first-parent 532fbc09..origin/main` (64 first-parent merges,
PR #181 through #251). File:line references are against origin/main at the time
of writing. Project-Ops migrations are applied by `prisma migrate deploy`,
never by hand.

Gate before release: production needs its own `PO_SESSION_JWT_SECRET` (FENCE-0,
#232). The checklist `docs/notes/2026-11-15-release-checklist.md` describes it
under "Session signing key (FENCE-0, #232)" at line 372 and states the key must
exist BEFORE the release. It does describe the requirement; no edit needed.

## 1. Merged PRs (number, one-line effect)

Ordered by PR number. Effects are read from the merge subject and the diff.

- #181 - @StrictBoolean on tasks, time, comments, views, fields, projects and
  documents DTOs: a non-boolean wire value on a boolean field is a 400, not a
  silent true.
- #182 - triage ingest DTO field caps: POST /triage/ingest body is validated,
  oversized payloads are refused with a 400 before any work.
- #183 - @StrictBoolean on users, contacts, webhooks, email, orgs,
  notifications and quotes DTOs: same strict-boolean rule as #181.
- #184 - CSV formula injection guard, PO-RLS-3 and PO-154-P3 wording; triage
  upstream failures answer a fixed message; adds the internal_approvals RLS
  proof to the integration suite.
- #185 - plan applies on provisioning replay plus PO-VALPIPE-FU-1 boolean DTOs
  (InviteClientDto.sendEmail is now strict).
- #186 - SILENT-A: a failed dashboard or timer fetch shows the error, not an
  empty list.
- #187 - CONFIG-A: env template bucket name fixed (MINIO_BUCKET to
  MINIO_BUCKET_NAME), one boot controls line, and warnings on unrecognized
  values.
- #188 - PO-LOGLEAK-1: presigned URLs and tokens are masked before they reach
  the error tracker.
- #189 - SEC-A: PAT scopes plus workspace binding on REST.
- #190 - LOWRISK-A: error text, silent failures and small fixes.
- #191 - TESTS-A: guard tests and a required dependency.
- #192 - LOWRISK-B: timeouts, dedupe keys and small fixes.
- #193 - SILENT-C: failures that looked like success now report the failure.
- #194 - MONEY-A: double invoice, empty-id invoices, silent mirror and two
  timers fixed.
- #195 - TENANCY-A scoping gaps B93-3, MASS-2, INVTOK-2, EXP-2 and RLS-4.
- #196 - PO-CLIENT-PICK-1 client picker.
- #197 - PO-FENCE-1: a guest no longer sees moved subtasks via MCP.
- #198 - PO-FENCE-2 and PO-FENCE-3: the id prefix lookups are fenced.
- #199 - PO-PICK-FU-F13/F11b: the picked client reaches the first request.
- #200 - PO-PICK-FU-N2+F12: client list once per workspace, WIP honours the
  pick.
- #201 - PO-LR-3: caps, ToolError, a tracing hook and CSV 400 headers.
- #202 - PO-154-P3b: a recurrence instance re-validates its assignee.
- #203 - F92-15: the remaining outbound fetches are time-boxed.
- #204 - PO-KEY-1 (SECURITY): the client-portal invite token is stored hashed.
- #205 - POREM-FU-H: provisioning member ADD takes an optional role.
- #206 - PO-TWICE-F4: workspace create is deduplicated per creator.
- #207 - PO-157-P3s (SECURITY): sign-in limiter uses an atomic claim, IPv6 /64
  and ip:port hops.
- #208 - PO-SCOPE-3: contact and webhook lookups carry the workspace, not RLS
  alone.
- #209 - PO-SCOPE-4: organization lookups carry the workspace, not RLS alone.
- #210 - PO-CONFIG-2: warn once on an unrecognized ENTITLEMENTS_FAIL_OPEN
  value.
- #211 - PO-RELNOTES-1 (docs): release notes for every merge after 532fbc09.
- #212 - PO-TRIAGE-RERANK-FB-1: reranker fallback when the decision model
  fails, calibration tool first.
- #213 - PO-TRIAGE-EVENTS-1: approving a triage proposal emits task.created
  after commit.
- #214 - PO-MCP-SOURCEREF-1: submit_candidate_action_items passes sourceRef
  through.
- #218 - PO-LR-5: five low-risk items.
- #219 - PO-SW-3b: retry a failed recurrence workspace pass once in a new
  transaction.
- #220 - TEST-ONLY PO-TESTGAP-1.
- #221 - PO-MASS-4: audit explicit picks.
- #223 - PO-CDX30-A1: PAT route scopes, unmapped routes denied.
- #225 - PO-CDX30-C3: realization follows the client filter.
- #227 - PO-MASS-4-TG-1 (test-only): audit runInWorkspace path test.
- #229 - #222 T8 closer: billing claim release F1-F5.
- #230 - #224 T8 closer: MCP child rows carry their own workspace.
- #231 - #228 T8 closer: SSO and bootstrap locked-workspace fence.
- #232 - FENCE0-PO: web-app-only member, credential and portal changes plus PAT
  lifetime. This is the PR that makes PO_SESSION_JWT_SECRET required.
- #233 - PO-MIGRATE-FRESH-1: fresh-DB migrate deploy (unblocks the #232 DB
  suites).
- #234 - PO-HYG-1: deploy gate on readiness, bounded db probe, integrations
  sign-in and URL hardening.
- #235 - PO-F215-1: redact-error follow-ups ('?' fail-open, one pass, cookie).
- #236 - PO-RLSONLY-1: workspace predicate on 5 read paths.
- #237 - PO-SILENT-2: webhook row and notification email failures are recorded.
- #238 - PO-MCPSCOPE-1: per-call MCP caller plus scope asserts in the read tx.
- #239 - PO-RLSONLY-2A: automation engine and rule/custom-field writes are
  workspace-scoped.
- #240 - PO-RLSONLY-2C1: notifications and audit reads are workspace-scoped.
- #241 - PO-RLSONLY-2C2: task writes, comments, dependencies and create are
  workspace-scoped.
- #242 - PO-RLSONLY-2B: organizations tree, projects, contacts and includes.
- #243 - PO-CI-HANG-1: a hung jest suite names itself and fails fast.
- #244 - PO-MCPSCOPE-FU-1 (test-only): foreign-workspace 404 tests for
  reporting and MCP.
- #245 - PO-RLSONLY-2D: getSubtasks workspace predicate.
- #246 - PO-RLSONLY-2E: getUserTasks and getOverdueTasks workspace predicate.
- #247 - PO-RLSONLY-2F: approvals and triage root predicates, project fences,
  user field select.
- #248 - PO-RLSONLY-3B-2: fences for time tracking, billing, dashboard and home
  summary.
- #249 - PO-RLSONLY-3B-1: to-many and _count fences (tasks, projects,
  contacts).
- #250 - DOCS: release checklist records PO_SESSION_JWT_SECRET as required
  (FENCE-0 #232).
- #251 - PO-AUTH-RAW401-1 (release blocker): a refused browser navigation now
  302s to sign-in instead of returning a raw API 401.

## 2. Migrations added under backend/prisma/migrations

One directory added in this range:

- `20260608000000_triage_baseline` (backend/prisma/migrations/20260608000000_triage_baseline/migration.sql):
  recovers the pre-tenancy `triage_proposals` table that was created by db push
  before the migration history was baselined. The whole block runs only when
  `public.triage_proposals` does not already exist, and inside it uses
  `CREATE TABLE IF NOT EXISTS`, a guarded `CREATE TYPE TriageStatus`, and four
  `CREATE INDEX` statements. On an already-baselined database it is a no-op.
  Additive: YES. No DROP, no RENAME, no ALTER TABLE ADD COLUMN NOT NULL without
  a default. No DESTRUCTIVE migration in this range.

## 3. Environment variable names added or removed

Names only, never values.

Added (new to the codebase in this range):

- `PO_SESSION_JWT_SECRET` - dedicated signing key for local web sessions;
  required before release (FENCE-0 #232). Read at
  backend/src/auth/auth.service.ts:191,
  backend/src/auth/strategies/jwt.strategy.ts:73 and
  backend/src/websocket/realtime.gateway.ts:57; wired in
  docker-compose.selfhost.yml:55 and infrastructure/docker/docker-compose.yml:128;
  templated at infrastructure/docker/.env.example:10.
- `CRON_ENABLED` - gates the scheduled jobs module (default ON); set false on
  all but one replica in a multi-replica deploy. Read at
  backend/src/common/workspace/feature-flags.ts:90 and
  backend/src/common/workspace/schedule-module.ts; templated at
  infrastructure/docker/.env.example:44.
- `TRIAGE_RERANK_FALLBACK_MIN_SCORE` - floor score for the reranker fallback.
  Read at backend/src/triage/triage.service.ts:231.
- `INFINITY_CALL_TIMEOUT_MS` - deadline for one Infinity rerank call (default
  30 s). Read at backend/src/triage/triage.service.ts:166.
- `OPS_CENTER_KEY_TIMEOUT_MS` - deadline for the Ops-Center key lookup (default
  30 s). Read at backend/src/triage/org-gateway.client.ts:117.
- `ACCOUNTING_OPS_TIMEOUT_MS` - hard cap on one Accounting-Ops call (default
  60 s). Read at
  backend/src/time-tracking/billing/http-accounting-ops.client.ts:57.

Removed:

- `MINIO_BUCKET` - stale name dropped from backend/.env.example:89; the code
  reads `MINIO_BUCKET_NAME`. Operator step: rename it in env files.

No other env var name was added or removed in this range.

## 4. compose / Dockerfile / nginx files changed

- docker-compose.selfhost.yml (modified): adds `PO_SESSION_JWT_SECRET` and
  makes `PROJECT_OPS_TENANCY_ENABLED` host-overridable (default false).
- infrastructure/docker/docker-compose.yml (modified): passes
  `PO_SESSION_JWT_SECRET` through to the backend.
- infrastructure/docker/.env.example (modified): adds `PO_SESSION_JWT_SECRET`
  and `CRON_ENABLED`.
- backend/src/ci/web-session-compose.spec.ts (added, test only): asserts the
  compose wiring for `PO_SESSION_JWT_SECRET`.

No Dockerfile and no nginx config changed in this range.

## 5. Post-release checks

Run these against production after the release. Use a throwaway test account
and a test PAT; revoke the PAT when done.

1. Old session 403 on a protected change. With a session minted before the
   release (or a raw Keycloak bearer token), attempt a web-app-only change such
   as a member change or a PAT create. Expect 403, because those changes are
   accepted only from a session signed with `PO_SESSION_JWT_SECRET` (#232).
2. Fresh sign-in can create and revoke a test PAT. Sign in fresh, create a test
   PAT and expect 201 (backend/src/auth/pat/pat.controller.ts:40), then revoke
   it and expect 204 (backend/src/auth/pat/pat.controller.ts:86).
3. Liveness. GET /health/live returns 200
   (backend/src/health/health.controller.ts:98).
4. Browser navigation without a session. Open a protected page in a browser
   with no session; the navigation 302s to the sign-in page instead of showing
   a raw API 401 (#251).
