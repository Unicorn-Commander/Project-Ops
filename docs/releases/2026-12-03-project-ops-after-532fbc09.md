# Project-Ops release notes: every merge on main after 532fbc09

Date: 2026-12-03. Source: `git log --first-parent --merges 532fbc09..origin/main`
(29 merges), plus `git show --stat` and reading the changed files of each merge.
Sections are ordered oldest merge first. File:line references are against
origin/main at the time of writing. Project-Ops migrations are applied by
`prisma migrate deploy`, never by hand.

## PR #181 - PO-VALPIPE-FU-2A: @StrictBoolean on tasks, time, comments, views, fields, projects, documents DTOs

Boolean body fields on these REST endpoints now reject non-boolean wire values
(such as the string "not-a-bool") with a 400 instead of silently coercing them
to true. A caller that sent a string where a boolean belongs now gets an error.
Decorator: backend/src/common/validation/strict-boolean.ts:37.
No migration, no new env names, no CI change, no operator step.

## PR #182 - PO-DOS-L4b triage ingest DTO field caps

The `POST /triage/ingest` body is now a validated class DTO, so oversized
payloads are refused with a 400 before any work happens. Caps: 50 items
(backend/src/triage/triage.service.ts:100), 4000 text characters
(backend/src/triage/triage.service.ts:102), 255 characters for the other
strings; DTO: backend/src/triage/dto/ingest-candidates.dto.ts.
No migration, no new env names, no CI change, no operator step.

## PR #183 - PO-VALPIPE-FU-2B: @StrictBoolean on users, contacts, webhooks, email, orgs, notifications, quotes DTOs

Same strict-boolean rule as the earlier sweep, now on these seven modules'
DTOs: a non-boolean wire value on a boolean field is a 400, never a silent
true. Decorator: backend/src/common/validation/strict-boolean.ts:37.
No migration, no new env names, no CI change, no operator step.

## PR #184 - MIGRATION: CSV-PO formula injection + PO-RLS-3 + PO-154-P3 wording

Triage upstream failures now answer the fixed message "Triage model
unavailable" to MCP callers, with the vendor name and HTTP status logged
server-side only (backend/src/triage/triage.service.ts:251). The merged diff
also adds the RLS isolation proof for `internal_approvals` in the integration
suite; the title mentions CSV work but the merged diff carries no CSV code
(UNKNOWN from the diff).
MIGRATION: no new files under prisma/migrations. CI and the RLS runner now
also apply the existing folder `20261109160000_internal_approvals` (additive
only: the RLS, trigger and grants tail below the "-- Custom migration
additions" marker; db push had created the table above it), see
.github/workflows/ci.yml:130,140 and backend/tests/integration/rls/run.sh:42,108.
CI steps: the ci.yml migration loop gained that folder plus the marker-tail
special case (.github/workflows/ci.yml:140).
No new env names read by runtime code, no operator step beyond the CI change.

## PR #185 - PO-PLAN-REPLAY-1 plan applies on provisioning replay + PO-VALPIPE-FU-1 boolean DTOs

`InviteClientDto.sendEmail` is now @StrictBoolean
(backend/src/contacts/dto/invite-client.dto.ts:12), so an invite body must
carry a real boolean or get a 400. The merged diff contains only this DTO and
its spec; the plan-replay part of the title is not in the diff (UNKNOWN).
No migration, no new env names, no CI change, no operator step.

## PR #186 - SILENT-A: dashboard and timer show the error, not an empty list

A failed dashboard or timer fetch now shows an error toast naming the failed
part instead of rendering zero KPIs and empty lists. Marker and toast wiring:
frontend/app/dashboard/page.tsx:123, frontend/components/time-tracking/timer-widget.tsx:28.
No migration, no new env names, no CI change, no operator step.

## PR #187 - CONFIG-A: env template bucket name, boot controls line + unrecognized-value warnings

The backend now logs one `project_ops_controls` JSON line at boot and a WARN
when PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN or TIME_TRACKING_ENABLED carries an
unrecognized value (backend/src/config/boot-controls.ts:127-128, called from
backend/src/main.ts:36). The env template was fixed from the stale
MINIO_BUCKET to MINIO_BUCKET_NAME, the name MinioService actually reads
(backend/.env.example:90).
New env names READ (boot summary; all safe when unset): NODE_ENV
(boot-controls.ts:89, unset means production), PROJECT_OPS_FEDERATION_ACTORS
(:90, empty), MINIO_ACCESS_KEY (:94) and MINIO_SECRET_KEY (:95) (treated as
unset), EMAIL_ENCRYPTION_KEY (:96) (reported not configured),
PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN (:127, resolves false),
TIME_TRACKING_ENABLED (:128, resolves via feature-flags.ts:27, default ON).
No migration, no CI change. Operator step: rename MINIO_BUCKET to
MINIO_BUCKET_NAME in env files.

## PR #188 - PO-LOGLEAK-1: presigned URLs + token to error tracker

Presigned MinIO/S3 signatures (X-Amz-* query values, signature=, sig=) are
now masked before any Sentry event or breadcrumb leaves the browser
(frontend/lib/sentry-scrub.ts:24). Frontend console logging and backend
upstream-failure logs pass errors and URLs through redacting helpers
(frontend/lib/log-safe-error.ts:15 and the redactText call sites).
No migration, no new env names, no CI change, no operator step.

## PR #190 - LOWRISK-A: error text, silent failures, small fixes

Assistant chat failures now return a fixed message with the raw upstream error
logged redacted only (backend/src/assistant/assistant.controller.ts:17), and
the route is gated to STAFF and above so portal CLIENTs cannot spend Brigade
inference (assistant.controller.ts:26). Email send failures now return the
fixed "Email could not be sent" (backend/src/email/email.service.ts:47) and a
failed standalone audit write is a loud counted ERROR
(backend/src/audit/audit.service.ts:12).
Operator step: the deploy script no longer runs `prisma db push`; it runs
`prisma migrate deploy` (scripts/deploy.sh:48) and a ring without
_prisma_migrations history must be baselined first (scripts/deploy.sh:42-46,
backend/prisma/migrations/README.md). No new env names, no CI change.

## PR #191 - TESTS-A: guard tests, required dependency

A static guard test now fails the suite when a workspace-scoped callback uses
the shared Prisma client instead of its scoped `tx`
(backend/src/common/workspace/tenant-scope-guard.spec.ts). ProjectsService is
a REQUIRED MCP dependency and the unlocked P- max+1 project-number fallback is
gone, so a mis-wired server fails DI at boot instead of minting colliding
numbers (backend/src/mcp/mcp.service.ts:140, backend/src/mcp/mcp.tools.ts:346).
No migration, no new env names, no CI change, no operator step.

## PR #189 - SEC-A: PAT scopes + workspace binding on REST

A personal access token with no workspace binding is now refused outright with
401 "This token is not bound to a workspace. Create a new token."
(backend/src/auth/guards/jwt-auth.guard.ts:24,127), and a read-only PAT gets
403 on any mutating REST method (backend/src/auth/guards/pat-scope.guard.ts:16).
/auth/profile of a bound credential lists only its bound workspace
(backend/src/auth/auth.service.ts:307).
Operator step: users of legacy unbound PATs must create new tokens.
No migration, no new env names, no CI change.

## PR #192 - LOWRISK-B: timeouts, dedupe keys, small fixes

Triage upstream calls and the Ops-Center key lookup now carry deadlines, the
draft-invoice preview URL expires in 1 hour instead of 7 days
(backend/src/time-tracking/billing/invoice-pdf.service.ts:31), retried
task.assigned emails dedupe on the task updatedAt occurrence, and the Sentry
scrubber also masks a token= at the start of a string and every span data
value (frontend/lib/sentry-scrub.ts:20).
New env names READ (all safe when unset): CRON_ENABLED
(backend/src/common/workspace/feature-flags.ts:90, default ON; the gate is
backend/src/common/workspace/schedule-module.ts:22), INFINITY_CALL_TIMEOUT_MS
(backend/src/triage/triage.service.ts:163, default 30000),
OPS_CENTER_KEY_TIMEOUT_MS (backend/src/triage/org-gateway.client.ts:117,
default 30000). No migration, no CI change. Operator step: in a multi-replica
deployment set CRON_ENABLED=false on all but one replica so a single replica
owns the crons (infrastructure/docker/.env.example).

## PR #193 - SILENT-C: failures that look like success

A quote-federation step that cannot complete now rolls the whole write back
and answers FEDERATION_STEP_FAILED instead of a done result
(backend/src/quotes/quotes-federation.service.ts:77,234). Audit reads pin the
resolved workspaceId so a caller cannot widen the query
(backend/src/audit/audit.service.ts:135), the recurrence sweep logs one
summary with its failure count (backend/src/tasks/tasks-recurrence.service.ts:84),
and a REVOKED tombstone in the bootstrap workspace suppresses the allow-list
membership seed (backend/src/common/workspace/membership.service.ts:267).
No migration, no new env names, no CI change, no operator step.

## PR #194 - MONEY-A: double invoice, empty-id invoices, silent mirror, two timers

An in-flight Accounting-Ops invoice claim is marked with a `claim:` token in
invoiceRef and is never read as invoiced (backend/src/time-tracking/billing/claim-ref.ts:9),
a 2xx without a usable invoice id is reported as INVALID_RESPONSE instead of
success, and starting a second timer takes a per-user advisory lock for a
clean reject (backend/src/time-tracking/timer.service.ts:104). New ADMIN
endpoints list and resolve claims stuck over 15 minutes
(backend/src/time-tracking/billing/billing.controller.ts:76,83).
New env name READ: ACCOUNTING_OPS_TIMEOUT_MS
(http-accounting-ops.client.ts:57, default 60000, clamped to 1000..120000).
MIGRATION: none; the schema.prisma change is a comment only (TimeEntry
invariant note, backend/prisma/schema.prisma:1187-1196). No CI change.
Operator step: after an Accounting-Ops timeout or unusable body, reconcile by
hand before retrying (the invoice may exist; the client logs say so) and
review stuck claims via the new admin endpoints.

## PR #195 - TENANCY-A scoping gaps B93-3 MASS-2 INVTOK-2 EXP-2 RLS-4

Contact reads now use a scalar whitelist that keeps the live invitationToken
column out of every returned row (backend/src/common/contacts/contact-read-select.ts:17),
capacity, audit and webhook queries pin the workspaceId, and deleting a user
who still belongs to another workspace answers 409 instead of cascading
across tenants (backend/src/users/users.service.ts:144). The README documents
that PROJECT_OPS_TENANCY_ENABLED on the selfhost profile is an application
gate only, not database isolation (README.md:243), and the compose default is
pinned unquoted so it validates (docker-compose.selfhost.yml:62).
No migration, no new env names, no CI change, no operator step.

## PR #197 - PO-FENCE-1 guest sees moved subtasks via MCP

The MCP subtask listing now ANDs the caller's project-visibility clause into
the children query (backend/src/mcp/mcp.tools.ts:2797), and a cross-project
task move clears a dangling parentTaskId on both the MCP and REST paths
(backend/src/mcp/mcp.tools.ts:2550, backend/src/tasks/tasks.service.ts:769).
A guest no longer sees subtasks moved out of the projects they can see.
No migration, no new env names, no CI change, no operator step.

## PR #199 - PO-PICK-FU-F13/F11b picked client reaches the first request

The client pick is seeded synchronously from the URL or per-workspace storage,
so the first client-filtered request of a page load already carries it instead
of an unfiltered request followed by a filtered one
(frontend/components/client-provider.tsx:31,61, frontend/lib/client-filter.ts:27).
No migration, no new env names, no CI change, no operator step.

## PR #198 - PO-FENCE-2+3 fence the id prefix lookups

The MCP time-entry id prefix lookup now carries the caller's project
visibility clause, and an invisible match is reported the same as no match
(backend/src/mcp/mcp.tools.ts:639). The PO-FENCE-3 resolvers (organization,
triage proposal, automation) were reviewed and left as findings only; RLS
fences them today.
No migration, no new env names, no CI change, no operator step.

## PR #200 - PO-PICK-FU-N2+F12 client list once per workspace, WIP honours the pick

The client list is fetched once per signed-in user and workspace and served
from a small cache on navigation, refetched on workspace switch, user change
or an explicit refresh (frontend/lib/client-list-cache.ts:34). Pages no longer
refetch the full organization list on every navigation.
No migration, no new env names, no CI change, no operator step.

## PR #201 - PO-LR-3 caps, ToolError, tracing hook, CSV 400 headers

Audit reads are capped at 500 newest-first rows
(backend/src/audit/audit.service.ts:24) and GET /documents clamps the
user-given page size (backend/src/documents/documents.controller.ts:290).
Tool-authored MCP refusals travel as ToolError while every other error keeps
the generic internal-error reply with a ref (backend/src/mcp/tool-error.ts:10),
create_automation caps conditions/actions at 50
(backend/src/mcp/mcp.service.ts:1484-1485), and the CSV export sets its
download headers only on success so an over-cap export is a plain 400 JSON
error the UI can show (backend/src/time-tracking/reports.controller.ts:63,72).
The frontend records router transitions as Sentry breadcrumbs
(frontend/instrumentation-client.ts:51).
No migration, no new env names, no CI change, no operator step.

## PR #202 - PO-154-P3b recurrence instance re-validates its assignee

A spawned recurrence instance keeps the template assignee only while they are
still an ACTIVE member of the workspace, otherwise it is created unassigned
with a WARN (backend/src/tasks/tasks-recurrence.service.ts:126,199). A
recurring task no longer points at a person who left the workspace.
No migration, no new env names, no CI change, no operator step.

## PR #203 - F92-15 time-box the remaining outbound fetches

The Brigade chat fetch is capped at 30 seconds
(backend/src/assistant/assistant.service.ts:26), OIDC discovery at 5 seconds
(backend/src/auth/strategies/jwt.strategy.ts:30) and the userinfo fetch at 5
seconds (backend/src/auth/strategies/keycloak.strategy.ts:10). A hung
upstream now fails the request at the deadline instead of holding it open.
The caps are code constants, not env names. No migration, no CI change, no
operator step.

## PR #204 - PO-KEY-1 client-portal invite token stored hashed

The Contact invitationToken column now stores the sha256 hex of the token
(backend/src/contacts/client-invite.ts:13) and the raw-token fallback is
gated on the legacy 32-hex shape so a stored hash can never be replayed as a
token (client-invite.ts:25); audit rows are scrubbed of the credential
(backend/src/contacts/contacts.service.ts:329). A leaked database row no
longer leaks a live invite credential.
Operator step: remove the raw-token fallback after 2026-12-17, 14 days from
merge, once no pre-deploy invite can still be unaccepted
(backend/src/auth/auth.service.ts:1201,1230). No migration, no new env names,
no CI change.

## PR #205 - POREM-FU-H provisioning member ADD takes an optional role

The provisioning member ADD route accepts an optional role, defaulting to
OWNER, and refuses a value outside the WorkspaceRole enum with a 400
(backend/src/provisioning/dto/provision-workspace.dto.ts:166,
backend/src/provisioning/provisioning.service.ts:175). ACTIVE and SUSPENDED
rows are never re-rolled by this route. A body without a role behaves exactly
as before.
No migration, no new env names, no CI change, no operator step.

## PR #206 - PO-TWICE-F4 workspace create deduplicated per creator

A retried or double-clicked workspace create with the same name by the same
creator within 60 seconds returns the workspace just created instead of
minting a second tenant (backend/src/workspaces/workspaces.service.ts:39).
Different names, different creators, or the same name after the window still
create.
No migration, no new env names, no CI change, no operator step.

## PR #207 - PO-157-P3s sign-in limiter: atomic claim, IPv6 /64, ip:port hops

The sign-in attempt check and count are now one atomic claim, so parallel
attempts cannot all pass a racy check
(backend/src/auth/login-attempt-limiter.ts:85). IPv6 sign-ins are bucketed per
/64 (backend/src/common/guards/principal-throttler.guard.ts:60) and
ip:port-shaped hops are parsed to the address. The threshold stays the code
constant LOGIN_ACCOUNT_MAX_ATTEMPTS = 10 (login-attempt-limiter.ts:7), not an
env name. No migration, no new env names, no CI change, no operator step.

## PR #208 - PO-SCOPE-3 contact and webhook lookups carry the workspace

Single-id contact and webhook lookups and writes pin the workspaceId next to
the id, so a foreign id answers 404 even if the RLS GUC were missing or
misconfigured (backend/src/contacts/contacts.service.ts:84,
backend/src/webhooks/webhooks.service.ts:76).
No migration, no new env names, no CI change, no operator step.

## PR #209 - PO-SCOPE-4 organization lookups carry the workspace

Organization single-id lookups, updates, deletes and the recursive children
walk all pin the workspaceId, including inside the raw SQL tree query
(backend/src/organizations/organizations.service.ts:205). A foreign
organization id answers 404 without relying on RLS alone.
No migration, no new env names, no CI change, no operator step.

## PR #210 - PO-CONFIG-2 warn once on an unrecognised ENTITLEMENTS_FAIL_OPEN value

An unrecognized PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN value now logs exactly one
warning per process naming the variable and echoing at most 16 characters of
the value (backend/src/auth/entitlements.client.ts:144-158). The decision is
unchanged: unrecognized still means false, fail closed.
No migration, no new env names, no CI change, no operator step.

---

## MIGRATIONS

None of the 29 merges adds a file under backend/prisma/migrations or any
*.sql file. The only migration-adjacent changes: the CI and RLS-runner loops
apply the existing additive folder `20261109160000_internal_approvals`
(RLS, trigger and grants tail only; .github/workflows/ci.yml:130,140,
backend/tests/integration/rls/run.sh:42,108), and one schema.prisma comment
was reworded. Production applies migrations with `prisma migrate deploy`,
never by hand.

## NEW ENV NAMES (safe default when unset, by reading the code)

- NODE_ENV: yes, unset is treated as production (backend/src/config/boot-controls.ts:89).
- PROJECT_OPS_FEDERATION_ACTORS: yes, unset counts zero actors (boot-controls.ts:90).
- MINIO_ACCESS_KEY: yes, unset reports minio not configured in the boot line (boot-controls.ts:94).
- MINIO_SECRET_KEY: yes, unset reports minio not configured in the boot line (boot-controls.ts:95).
- EMAIL_ENCRYPTION_KEY: yes, unset reports email encryption not configured (boot-controls.ts:96).
- PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN: yes, unset or unrecognized resolves false, fail closed (backend/src/auth/entitlements.client.ts:147).
- TIME_TRACKING_ENABLED: yes, unset is ON (backend/src/common/workspace/feature-flags.ts:27).
- CRON_ENABLED: yes, unset is ON, every replica runs the crons (feature-flags.ts:90).
- INFINITY_CALL_TIMEOUT_MS: yes, unset or invalid is 30000 ms (backend/src/triage/triage.service.ts:163).
- OPS_CENTER_KEY_TIMEOUT_MS: yes, unset or invalid is 30000 ms (backend/src/triage/org-gateway.client.ts:117).
- ACCOUNTING_OPS_TIMEOUT_MS: yes, unset or invalid is 60000 ms, clamped to 1000..120000 (backend/src/time-tracking/billing/http-accounting-ops.client.ts:57).

## OPERATOR STEPS BEFORE PRODUCTION

1. Baseline each ring's _prisma_migrations history, then let the deploy script
   apply committed migrations: it now runs `prisma migrate deploy` instead of
   `prisma db push` (scripts/deploy.sh:42-48, backend/prisma/migrations/README.md).
2. Have every user of a legacy personal access token with no workspace binding
   create a new token; such tokens now get 401 (backend/src/auth/guards/jwt-auth.guard.ts:127).
   Audit read-only PATs that call mutating REST routes; they now get 403
   (backend/src/auth/guards/pat-scope.guard.ts:16).
3. In a multi-replica deployment set CRON_ENABLED=false on all but one replica
   so a single replica owns the scheduled jobs (infrastructure/docker/.env.example).
4. Rename MINIO_BUCKET to MINIO_BUCKET_NAME in env files; MINIO_BUCKET was the
   stale name (backend/.env.example:90).
5. Schedule removal of the client-portal raw invite-token fallback after
   2026-12-17, once no pre-deploy invite can still be unaccepted
   (backend/src/auth/auth.service.ts:1201,1230).
6. Reconcile Accounting-Ops invoice calls that timed out or answered without
   an id before retrying (the invoice may exist), and review billing claims
   stuck over 15 minutes via the ADMIN stuck-claims endpoints
   (backend/src/time-tracking/billing/billing.controller.ts:76,83).
