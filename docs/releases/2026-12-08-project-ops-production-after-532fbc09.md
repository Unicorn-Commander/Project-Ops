# Project-Ops production kit note: every merge after 532fbc09

## Correction (2026-12-08, measured): the production base is 25d5ec8

The production base this note was written against is wrong. The production
kit helper KIT-223-H2 measured on production 12-08 03:4xZ that Project-Ops
production runs release-25d5ec8 (api and ui, released 12-05), not 532fbc09.
The real production range is therefore
`git log --first-parent 25d5ec8..9f06c581`: 32 first-parent merges, PR #213
through #251. PRs #181 through #212 are already live and are marked
"already in production (25d5ec8)" in the list below. The migrations,
env-name and compose sections were rechecked against 25d5ec8..9f06c581 and
corrected. The original 532fbc09-based text is kept below, marked up.

Date: 2026-12-08. Production release target: 9f06c581 (dogfood a6a1fce5 held
overnight). Last production release on record: 532fbc09 (2026-11-30),
superseded: production actually runs 25d5ec8, see the correction above.
Source: `git log --first-parent 532fbc09..origin/main` (64 first-parent
merges, PR #181 through #251); the release-relevant range is
25d5ec8..9f06c581 (32 merges, PR #213 through #251). File:line references
are against origin/main at the time of writing. Project-Ops migrations are
applied by `prisma migrate deploy`, never by hand.

Gate before release: production needs its own `PO_SESSION_JWT_SECRET`
(FENCE-0, #232, inside the 25d5ec8..9f06c581 range, so it ships with this
release). The checklist `docs/notes/2026-11-15-release-checklist.md`
describes it under "Session signing key (FENCE-0, #232)" at line 372 and
states the key must exist BEFORE the release. It does describe the
requirement; no edit needed.

## 1. Merged PRs (number, one-line effect)

Ordered by PR number. Effects are read from the merge subject and the diff.
PRs marked "already in production (25d5ec8)" are live and need no review
for this release; the release ships the unmarked PRs #213 through #251.

- #181 - @StrictBoolean on tasks, time, comments, views, fields, projects and
  documents DTOs: a non-boolean wire value on a boolean field is a 400, not a
  silent true. Already in production (25d5ec8).
- #182 - triage ingest DTO field caps: POST /triage/ingest body is validated,
  oversized payloads are refused with a 400 before any work. Already in
  production (25d5ec8).
- #183 - @StrictBoolean on users, contacts, webhooks, email, orgs,
  notifications and quotes DTOs: same strict-boolean rule as #181. Already in
  production (25d5ec8).
- #184 - CSV formula injection guard, PO-RLS-3 and PO-154-P3 wording; triage
  upstream failures answer a fixed message; adds the internal_approvals RLS
  proof to the integration suite. Already in production (25d5ec8).
- #185 - plan applies on provisioning replay plus PO-VALPIPE-FU-1 boolean DTOs
  (InviteClientDto.sendEmail is now strict). Already in production (25d5ec8).
- #186 - SILENT-A: a failed dashboard or timer fetch shows the error, not an
  empty list. Already in production (25d5ec8).
- #187 - CONFIG-A: env template bucket name fixed (MINIO_BUCKET to
  MINIO_BUCKET_NAME), one boot controls line, and warnings on unrecognized
  values. Already in production (25d5ec8).
- #188 - PO-LOGLEAK-1: presigned URLs and tokens are masked before they reach
  the error tracker. Already in production (25d5ec8).
- #189 - SEC-A: PAT scopes plus workspace binding on REST. Already in
  production (25d5ec8).
- #190 - LOWRISK-A: error text, silent failures and small fixes. Already in
  production (25d5ec8).
- #191 - TESTS-A: guard tests and a required dependency. Already in production
  (25d5ec8).
- #192 - LOWRISK-B: timeouts, dedupe keys and small fixes. Already in
  production (25d5ec8).
- #193 - SILENT-C: failures that looked like success now report the failure.
  Already in production (25d5ec8).
- #194 - MONEY-A: double invoice, empty-id invoices, silent mirror and two
  timers fixed. Already in production (25d5ec8).
- #195 - TENANCY-A scoping gaps B93-3, MASS-2, INVTOK-2, EXP-2 and RLS-4.
  Already in production (25d5ec8).
- #196 - PO-CLIENT-PICK-1 client picker. Already in production (25d5ec8).
- #197 - PO-FENCE-1: a guest no longer sees moved subtasks via MCP. Already in
  production (25d5ec8).
- #198 - PO-FENCE-2 and PO-FENCE-3: the id prefix lookups are fenced. Already
  in production (25d5ec8).
- #199 - PO-PICK-FU-F13/F11b: the picked client reaches the first request.
  Already in production (25d5ec8).
- #200 - PO-PICK-FU-N2+F12: client list once per workspace, WIP honours the
  pick. Already in production (25d5ec8).
- #201 - PO-LR-3: caps, ToolError, a tracing hook and CSV 400 headers. Already
  in production (25d5ec8).
- #202 - PO-154-P3b: a recurrence instance re-validates its assignee. Already
  in production (25d5ec8).
- #203 - F92-15: the remaining outbound fetches are time-boxed. Already in
  production (25d5ec8).
- #204 - PO-KEY-1 (SECURITY): the client-portal invite token is stored hashed.
  Already in production (25d5ec8).
- #205 - POREM-FU-H: provisioning member ADD takes an optional role. Already
  in production (25d5ec8).
- #206 - PO-TWICE-F4: workspace create is deduplicated per creator. Already
  in production (25d5ec8).
- #207 - PO-157-P3s (SECURITY): sign-in limiter uses an atomic claim, IPv6 /64
  and ip:port hops. Already in production (25d5ec8).
- #208 - PO-SCOPE-3: contact and webhook lookups carry the workspace, not RLS
  alone. Already in production (25d5ec8).
- #209 - PO-SCOPE-4: organization lookups carry the workspace, not RLS alone.
  Already in production (25d5ec8).
- #210 - PO-CONFIG-2: warn once on an unrecognized ENTITLEMENTS_FAIL_OPEN
  value. Already in production (25d5ec8).
- #211 - PO-RELNOTES-1 (docs): release notes for every merge after 532fbc09.
  Already in production (25d5ec8).
- #212 - PO-TRIAGE-RERANK-FB-1: reranker fallback when the decision model
  fails, calibration tool first. Already in production (25d5ec8). This merge
  is 25d5ec8, the measured production base.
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

Rechecked against 25d5ec8..9f06c581: one migration directory is added in
this range (it arrived with #233, so it is NOT yet in production):

- `20260608000000_triage_baseline` (backend/prisma/migrations/20260608000000_triage_baseline/migration.sql):
  recovers the pre-tenancy `triage_proposals` table that was created by db push
  before the migration history was baselined. The whole block runs only when
  `public.triage_proposals` does not already exist, and inside it uses
  `CREATE TABLE IF NOT EXISTS`, a guarded `CREATE TYPE TriageStatus`, and four
  `CREATE INDEX` statements. On production, where triage_proposals exists, it
  is a no-op. Additive: YES. No DROP, no RENAME, no ALTER TABLE ADD COLUMN NOT
  NULL without a default. No DESTRUCTIVE migration in this range.

## 3. Environment variable names added or removed

Names only, never values. Rechecked against 25d5ec8..9f06c581.

Added (new in this range, so new to production with this release):

- `PO_SESSION_JWT_SECRET` - dedicated signing key for local web sessions;
  required before release (FENCE-0 #232). Read at
  backend/src/auth/auth.service.ts:191,
  backend/src/auth/strategies/jwt.strategy.ts:73 and
  backend/src/websocket/realtime.gateway.ts:57; wired in
  docker-compose.selfhost.yml:55 and infrastructure/docker/docker-compose.yml:128;
  templated at infrastructure/docker/.env.example:10.

Already in production (25d5ec8), listed here only for completeness, no
operator action needed for this release:

- `CRON_ENABLED` - gates the scheduled jobs module (default ON); set false on
  all but one replica in a multi-replica deploy (added in #192). Read at
  backend/src/common/workspace/feature-flags.ts:90 and
  backend/src/common/workspace/schedule-module.ts; templated at
  infrastructure/docker/.env.example:44.
- `TRIAGE_RERANK_FALLBACK_MIN_SCORE` - floor score for the reranker fallback
  (added in #212). Read at backend/src/triage/triage.service.ts:231.
- `INFINITY_CALL_TIMEOUT_MS` - deadline for one Infinity rerank call (default
  30 s, added in #192). Read at backend/src/triage/triage.service.ts:166.
- `OPS_CENTER_KEY_TIMEOUT_MS` - deadline for the Ops-Center key lookup
  (default 30 s, added in #192). Read at
  backend/src/triage/org-gateway.client.ts:117.
- `ACCOUNTING_OPS_TIMEOUT_MS` - hard cap on one Accounting-Ops call (default
  60 s, added in #194). Read at
  backend/src/time-tracking/billing/http-accounting-ops.client.ts:57.

Removed in this range: nothing. The `MINIO_BUCKET` rename (stale name
dropped from backend/.env.example; the code reads `MINIO_BUCKET_NAME`)
happened in #187 and is already in production (25d5ec8).

No other env var name was added or removed in 25d5ec8..9f06c581.

## 4. compose / Dockerfile / nginx files changed

Rechecked against 25d5ec8..9f06c581: the only compose change in this range
is the `PO_SESSION_JWT_SECRET` wiring.

- docker-compose.selfhost.yml (modified): adds `PO_SESSION_JWT_SECRET`.
- infrastructure/docker/docker-compose.yml (modified): passes
  `PO_SESSION_JWT_SECRET` through to the backend.
- infrastructure/docker/.env.example (modified): adds `PO_SESSION_JWT_SECRET`.
- backend/src/ci/web-session-compose.spec.ts (added, test only): asserts the
  compose wiring for `PO_SESSION_JWT_SECRET`.

Already in production (25d5ec8): the `PROJECT_OPS_TENANCY_ENABLED`
host-overridable default (#195) and the `CRON_ENABLED` template entry
(#192). No Dockerfile and no nginx config changed in this range.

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
