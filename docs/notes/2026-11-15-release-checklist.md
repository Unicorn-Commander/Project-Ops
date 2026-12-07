# Dogfood release checklist, merges of 2026-11-14 and 2026-11-15

Read-only note. Facts are from this checkout. Citations are `file:line`.

Window: `git log --first-parent --since="2026-11-14 00:00"` on `main`.
Seventeen merge commits. Tip of the window is `1b08952eb408e4b0102704e39ab9f9026509507f`
(PR #103, 2026-11-15 13:05:49 UTC). The commit before the window is
`93f422059e93356844e2b5a6d52113b6315e8568` (first parent of PR #96).

The earlier dogfood note records the dogfood image as `release-6f6af98`
(`6f6af983a9bebae72d445c2c4b5d61d286f2bb49`, PR #111). See
`docs/notes/2026-11-15-main-vs-prod.md:1-16`. This note does not re-measure a
host. If that image is still what dogfood runs, the eleven merges from #96
through #111 are already on it. The six merges after it are the dogfood delta:
#112, #113, #114, #115, #116, #103.

## Release rule

Prisma migrations only, never hand-applied.

Do not paste SQL into `psql`. Do not hand-edit the enum. The only schema change
in this window is the Prisma migration named below. Apply it with
`prisma migrate deploy` so `_prisma_migrations` records it.

The migrations README still says something else. It says this repo is
`prisma db push`-managed (`backend/prisma/migrations/README.md:1-5`), that
schema edits go through `db push` (`README.md:36-40`), and that RLS SQL is
applied by hand (`README.md:41-42`). It also says a baselined live ring can
apply a new migration folder with `prisma migrate deploy` (`README.md:44-49`).
`db push` would add `BACKLOG` from `schema.prisma` without writing this
migration's history row. The SQL below has no `IF NOT EXISTS`, so a later
`migrate deploy` of the same statement then fails. For this release, do not
use `db push` as a stand-in for the folder.

## Migration

One migration in the window:

`backend/prisma/migrations/20261115120000_task_status_backlog/migration.sql`

```sql
-- AlterEnum
ALTER TYPE "TaskStatus" ADD VALUE 'BACKLOG';
```

That is the whole file (`migration.sql:1-2`). `TaskStatus` gains `BACKLOG`,
appended after the existing values so the diff is a single `ADD VALUE`
(`backend/prisma/schema.prisma:63-71`). Existing task rows are not rewritten
(commit `50f489c`, "Existing task rows are left unchanged").

### Does `ALTER TYPE ... ADD VALUE` run inside a transaction?

No.

The script contains no `BEGIN`, no `COMMIT`, and no Prisma transaction
pragma (`migration.sql:1-2`). Migrations in this repo that want a transaction
write `BEGIN` themselves. The invitations rollback does
(`backend/prisma/migrations/20260916040000_manual_workspace_invitations/rollback.sql:3-5`).
This folder does not. It also has no `rollback.sql`.

The lockfile installs Prisma `5.22.0` (`backend/package-lock.json:18644`),
from the `^5.8.0` pin (`backend/package.json:106`). The datasource is
`postgresql` (`backend/prisma/schema.prisma:5-7`). CI and self-host use
Postgres 17 (`.github/workflows/ci.yml:53`, `docker-compose.selfhost.yml:17`).
Prisma 5.22.0's PostgreSQL applier sends the migration file through
`simple_query` and does not add `BEGIN` or `COMMIT` (engine
`schema-engine/.../flavour/postgres/connection.rs`, `apply_migration_script`,
on tag `5.22.0`). A simple query becomes a transaction block only when it
holds more than one statement. This file is one statement, plus a comment.
`ADD VALUE` therefore does not run inside a transaction. It commits when the
statement succeeds.

On Postgres 12 and later, including the Postgres 17 this repo runs, `ADD VALUE`
is allowed inside a transaction, and rolling that transaction back removes the
new value. The new value also cannot be used until that transaction commits.
This migration does not use that form, and it does not mention `BACKLOG` again
in the same file, so that "commit before use" rule is not in play here.

### What that means for a rollback

There is no transaction to roll back. Once the statement succeeds, `BACKLOG`
is committed. A later `ROLLBACK` does not remove it. There is no down
migration in the folder. Do not write one and hand-apply it.

The statement is not idempotent. A second run fails if the label is already
on the type. If the statement commits and the `_prisma_migrations` row does
not, do not paste the SQL again. Record the folder with Prisma
(`migrate resolve`) instead of a hand-applied `ALTER`.

Practical undo:

- Restoring a database backup taken before `migrate deploy` is the rollback.
- CORRECTED (Kit, measured in the 11-15 customer ring rehearsal): reverting the
  application alone is safe only while NO task is in `BACKLOG`. Once one is, the
  older build's Prisma client cannot read that enum value and answers 500 on
  /projects and /tasks for every member who can see it. The rollback must first
  move `BACKLOG` tasks to `PENDING` (the release's `way-back.sql`, run as the
  table owner), then swap the images. Memory note:
  feedback_enum_add_value_breaks_app_only_rollback_once_used.
- Reverting the database under the new build is the broken direction: the new
  client and API accept `BACKLOG` and will fail when they write it.

## Env vars

No env file changed between `93f42205` and `1b08952`. No new variable.

Flags that already exist and change what a user sees in this window:

- `PROVISIONING_ENABLED`, default off. While unset or false, the provisioning
  routes answer 404 (`backend/src/provisioning/provisioning.controller.ts:35-36`,
  `backend/.env.example:163-167`). PRs #108, #110, and #115 sit behind it,
  except the in-app member removal and pause behavior, which is not behind
  the flag.
- `PROJECT_OPS_AGENT_ACTOR_ENABLED`, default `false`, plus
  `PROJECT_OPS_AGENT_ACTOR_WORKSPACE_ID` and
  `PROJECT_OPS_AGENT_ACTOR_AGENTS` (`backend/.env.example:208-213`). PR #112
  changes the pilot only when these are set. The new MCP tool itself is not
  behind the flag.
- `PROJECT_OPS_TENANCY_ENABLED` decides whether a legacy token with no
  workspace is revoked on removal (`backend/src/auth/pat/pat.service.ts:306-321`).
  Not new in this window.

`NEXT_PUBLIC_API_URL` and `NEXT_PUBLIC_SITE_URL` are read by the manifest
renderer. They are not new. Unset, the committed `mcps.json` is left as is
(`frontend/scripts/render-mcps-manifest.mjs:1-13`).
- `STOREFRONT_SIGNUP_URL` (compose build arg → `NEXT_PUBLIC_STOREFRONT_SIGNUP_URL`):
  absolute https storefront sign-up URL for the login page's "Request an
  invitation" link; empty (default) = the login page shows no link, only the
  "Ask your workspace admin for an invitation." sentence.

## Views and reports

Screens whose behavior or layout changed:

| Surface | What changed | Where |
|---|---|---|
| Kanban | Ink-blue flat cards (#107), column body is a neutral tray (#109), Backlog column before Pending (#116) | `frontend/app/globals.css:65`, `frontend/app/dashboard/kanban/page.tsx:284-287`, `frontend/lib/task-board-columns.ts:5-11` |
| Project page | Description renders as markdown, folded after 900 characters (#107) | `frontend/components/project/project-description.tsx:8-16`, `frontend/app/dashboard/projects/[id]/page.tsx:548` |
| Triage | Lists follow project visibility; a client is refused (#105). A proposal with no alternatives list no longer crashes the page (#106) | `backend/src/triage/triage.service.ts:661-672`, `backend/src/triage/triage.controller.ts:76-85`, `frontend/lib/triage-normalize.ts:1-14` |
| Project read | `GET /projects/:id` uses the same visibility rule and answers not found (#105) | `backend/src/projects/projects.service.ts:1144-1156`, `:1210-1211` |
| My Tasks | Backlog is a status filter (#116) | `frontend/app/dashboard/my-tasks/page.tsx:54-56` |
| Schedule | Backlog has a style, and a backlog task is not overdue (#116) | `frontend/components/schedule/task-timeline.tsx:74-81`, `:483-487` |
| Project snapshot | Backlog has a colour, and a backlog task is not overdue (#116) | `frontend/components/project/project-snapshot.tsx:25`, `:34`, `:58-60` |
| Task card, status control, task details | Backlog is a choice and is not overdue (#116) | `frontend/components/tasks/task-status-update.tsx:38`, `frontend/components/tasks/task-card.tsx:44-49`, `frontend/components/modals/task-details-modal.tsx:418-423` |
| Settings, members | Owner can pause and resume. Removal reports how many tokens it revoked (#110) | `frontend/app/dashboard/settings/workspaces-card.tsx:305-333`, `:464-466` |
| Reports UI | Label and colour for Backlog only. Queries were not changed (#116) | `frontend/components/reporting/shared.tsx:55-72` |
| Capacity screen | The page code did not change. The API behind the committed-hours number now excludes BACKLOG (#116) | `backend/src/capacity/capacity.service.ts:311-313` |

Saved views were not edited in this window. List sort rank puts `BACKLOG` at
0 (`frontend/lib/list-controls.ts:69-70`). `PENDING` is still absent from that
map, so an unknown status, including `PENDING`, sorts as 99
(`list-controls.ts:80-82`).

Capacity excludes BACKLOG. `EXCLUDED_FROM_OPEN_WORK` is `COMPLETED`,
`CANCELLED`, and `BACKLOG` (`backend/src/tasks/open-work-statuses.ts:9-13`).
Workload aggregation filters with that list
(`backend/src/capacity/capacity.service.ts:311-313`). The comment two dozen
lines above still says the filter is only `COMPLETED` and `CANCELLED`
(`capacity.service.ts:294-295`). The query is the one that runs. The unit
test expects all three (`capacity.service.spec.ts:293-295`). A backlog task
with a due date in the window drops out of committed hours and out of the
task count. The capacity guide added in #103 does not mention this exclusion
(`docs/user/capacity.md:20-23`).

Reports do not exclude BACKLOG. `reporting.service.ts` was not edited.

- Throughput completed counts stay `status: COMPLETED` only
  (`backend/src/reporting/reporting.service.ts:322-325`).
- The status breakdown groups every status of tasks created in the window
  (`reporting.service.ts:339-347`). A backlog task shows up as its own bucket.
  The reports UI now labels that bucket "Backlog" and paints it slate
  (`frontend/components/reporting/shared.tsx:56`, `:72`).

The same exclusion list also drops BACKLOG from overdue reminders
(`backend/src/tasks/tasks.service.ts:1452-1468`) and from the agent open-task
read (`backend/src/mcp/mcp.tools.ts:1414-1417`). The live tool text says so
(`backend/src/mcp/mcp.service.ts:586-589`). The committed discovery file does
not: `get_project_open_tasks` in `frontend/public/.well-known/mcps.json:131-132`
still describes only PENDING, IN_PROGRESS, and WAITING_FOR_CLIENT, and
`list_project_tasks` at `mcps.json:123` still omits BACKLOG from its status
list. The API accepts BACKLOG (`mcp.tools.ts:182-190`).

## Per PR

Order is merge order. "On image" means the recorded dogfood image `6f6af98`
already contains it. "Delta" means it is after that image.

### #96 Timesheets guide, `f6270a6b`, 2026-11-14 14:39:34 UTC. On image.

User: a new timesheets guide. No product change. Adds `docs/user/timesheets.md`.
Migration: none. Env: none. Views and reports: none.
Smoke: open Timesheets and confirm the week controls match `docs/user/timesheets.md:9-12`.

### #99 Reports guide, `738e3d49`, 2026-11-14 14:39:40 UTC. On image.

User: a new reports guide. No product change. Adds `docs/user/reports.md`.
The three tabs are Portfolio, Profitability, and Throughput (`docs/user/reports.md:13-14`).
Migration: none. Env: none. Views and reports: documentation only, the report queries are unchanged.
Smoke: open Reports and confirm the three tabs named in `docs/user/reports.md:13-14`.

### #102 Billing guide, `8b7bb377`, 2026-11-14 14:39:45 UTC. On image.

User: a new billing guide. No product change. Adds `docs/user/billing.md`.
Migration: none. Env: none. Views and reports: none.
Smoke: open Billing and confirm the page is the one described at `docs/user/billing.md:8-11`.

### #104 MCP endpoint path, `3501e1ee`, 2026-11-14 20:30:54 UTC. On image.

User: a coding agent that reads `/.well-known/mcps.json` now gets
`mcp_endpoint` equal to the API origin plus `/api/v1/mcp`, not the bare origin.
The committed file is `https://api.projectops.example.com/api/v1/mcp`
(`frontend/public/.well-known/mcps.json:5`). The renderer appends that path
(`frontend/scripts/render-mcps-manifest.mjs:11-13`).
Migration: none. Env: none new. Views and reports: none.
Smoke: fetch `/.well-known/mcps.json` and check that `mcp_endpoint` ends with `/api/v1/mcp`.

### #106 Triage null alternatives, `cdf4bbac`, 2026-11-14 21:44:22 UTC. On image.

User: the Triage page no longer crashes when a proposal has no alternatives
list. The API boundary turns a missing or non-array value into `[]`
(`frontend/lib/triage-normalize.ts:1-14`).
Migration: none. Env: none. Views and reports: Triage only.
Smoke: open Triage when one proposal has no alternatives list. The page renders and that card shows an empty list.

### #105 Project visibility on triage and project read, `dd8a1075`, 2026-11-14 21:44:27 UTC. On image.

User: triage lists and `GET /projects/:id` follow project visibility.

- Admin, manager, or staff with a workspace management role: every project in the workspace (`backend/src/common/workspace/project-visibility.ts:19-21`).
- Staff: projects they are assigned to, created, or hold a task on (`project-visibility.ts:29-36`).
- Client: projects they created or are the contact on (`project-visibility.ts:38-41`).
- A project the caller may not read is not found (`projects.service.ts:1144-1156`, `:1210-1211`).
- Triage proposals follow the project they are routed to. Unassigned proposals are visible to the person who submitted them (`triage.service.ts:655-672`).
- Inbox and proposal list routes refuse a client (`triage.controller.ts:76-85`). The MCP triage list does the same (`mcp.tools.ts:2740`).

Migration: none. Env: none. Views and reports: Triage and the project page. Report queries were not edited.
Smoke: as a staff user who is not on a project, `GET /projects/:id` for that project is not found, and Triage does not list proposals routed only to it.

### #107 Flat cards, ink-blue palette, rendered descriptions, `1b6278ca`, 2026-11-14 22:00:23 UTC. On image.

User: light primary is `#2f6fe0` and the dark canvas is `#07090d`
(`frontend/app/globals.css:65`, `:104`). Cards are flat ink surfaces, not the
old indigo. A project description renders markdown and folds after 900
characters (`frontend/components/project/project-description.tsx:8-16`).
Migration: none. Env: none. Views and reports: Kanban and the project page. Reports unchanged.
Smoke: open a project whose description contains a heading and a list. The markup is rendered, and a description longer than 900 characters is folded.

### #108 Control-plane workspace contract, `a86abdc0`, 2026-11-14 22:28:55 UTC. On image.

User, only when `PROVISIONING_ENABLED` is on: Ops-Center can create, read by
id, and set state, and can delete a member. The service JWT must be HS256 or
RS256, issuer checked, `iat` required, `exp` at most 60 seconds after `iat`,
five seconds of future leeway on `iat`, and a `jti` accepted once
(`backend/src/provisioning/service-jwt.ts:4-13`, `:25-28`). A full jti store
fails closed (`backend/src/provisioning/jti-replay-store.ts:8-14`). The store
is in memory, per process.

Not behind the flag: removing a member in the app started revoking tokens in
this PR. PR #110 is the rule that ships (next section). Do not test #108's
wider legacy-token behavior. #110 replaced it.

Migration: none. Env: no new names. `PROVISIONING_ENABLED` stays off unless
someone turns it on. Views and reports: none in the UI. The members screen
changed in #110.
Smoke: with the flag off, `POST /api/v1/provisioning/workspaces` returns 404 (`provisioning.controller.ts:35-36`).

### #109 Neutral kanban column tray, `5c586271`, 2026-11-14 22:43:15 UTC. On image.

User: the kanban column body is a neutral tray (`border-border bg-muted/30`),
not a coloured outline (`frontend/app/dashboard/kanban/page.tsx:284-287`).
The header still has a thin status-coloured rule (`kanban/page.tsx:89-92`, `:273`).
Migration: none. Env: none. Views and reports: Kanban only.
Smoke: open Kanban. The column body is neutral. The header rule still shows the status colour.

### #110 Scoped token revoke, pause and resume, `266b7d94`, 2026-11-14 23:16:50 UTC. On image.

User, with no flag: this is how member removal works.

- Removal revokes tokens bound to that workspace. A legacy token bound to no workspace is revoked only when tenancy is off or the person has no other active membership. Tokens bound to another workspace are kept (`backend/src/auth/pat/pat.service.ts:288-327`).
- The owner gets a count of tokens revoked (`workspaces.service.ts:623`, `workspaces-card.tsx:305-313`).
- Pause and resume are `POST .../members/{userKey}/pause` and `/resume`, owner only (`workspaces.controller.ts:80-97`). Pause sets `SUSPENDED` and does not revoke tokens (`workspaces.service.ts:389-425`). A paused member fails the active-membership check (`membership.service.ts:155-164`). The last active owner cannot be paused (`workspaces.service.ts:401-408`).
- The control-plane delete route, behind the flag, calls the same function (`provisioning.controller.ts:141-149`).

Migration: none. Env: none new. Views and reports: Settings, members. Reports unchanged.
Smoke: pause a non-owner fixture member, confirm the next request is refused and a token still works, then resume. On remove, the toast shows the revoked count.

### #111 Installable web app, `6f6af983`, 2026-11-15 01:01:41 UTC. This is the recorded dogfood image.

User: the browser can offer Install. Manifest name is Project-Ops, `start_url`
is `/dashboard`, display is `standalone`, no service worker
(`frontend/lib/web-app-manifest.ts:1-19`). Served from `app/manifest.ts:4-6`.
Icons are `/icon-192.png` and `/icon-512.png`.
Migration: none. Env: none. Views and reports: none. Chrome colour follows the canvas (`frontend/app/layout.tsx:56-61`).
Smoke: open `/manifest.webmanifest` and confirm `start_url` is `/dashboard` and both icons are listed.

### #112 Agent-actor pilot fence, `9d46261c`, 2026-11-15 04:19:08 UTC. Delta.

User: the pilot allow-list shrinks to one tool, `get_project_open_tasks`
(`backend/src/auth/agent-actor.policy.ts:3-5`). The tool also needs
`read:tasks` and `read:projects`, and any `write:` scope is rejected
(`agent-actor.policy.ts:19-25`). It is registered for every MCP caller, not
only the pilot (`mcp.service.ts:582-591`). With the pilot flag off, humans are
unchanged apart from the new read tool. With the flag on, the previous read
tools are denied for an agent actor.
Migration: none. Env: none new. The three agent-actor variables above are unchanged.
Views and reports: none. The tool's open-task filter later gained the BACKLOG exclusion in #116 (`mcp.tools.ts:1416-1417`).
Smoke: with the pilot flag unset, call `get_project_open_tasks` with `read:projects` and `read:tasks` on a visible project. It returns tasks and does not include a backlog task after #116 is deployed.

### #113 Dogfood-vs-main note, `4c29c919`, 2026-11-15 06:26:46 UTC. Delta.

User: none. Adds `docs/notes/2026-11-15-main-vs-prod.md`. The title says prod.
The correction at the top says that ring is dogfood (`:1-9`).
Migration: none. Env: none. Views and reports: none.
Smoke: read the correction at `docs/notes/2026-11-15-main-vs-prod.md:3-9` before using the note. It stops at #112. This checklist covers the later merges.

### #114 Customer-ring note, `37324926`, 2026-11-15 06:34:50 UTC. Delta.

User: none. Adds `docs/notes/2026-11-15-main-vs-customer-ring.md`. It classifies
the customer ring (`release-fb911c1` / `release-0fad430`) against main as of
that merge, so it does not include #115, #116, or #103.
Migration: none. Env: none. Views and reports: none.
Smoke: treat the customer-ring table as stale past #114. Use this checklist for the dogfood delta.

### #115 Create payload is not refused for unused fields, `15b13354`, 2026-11-15 07:00:10 UTC. Delta.

User, only when `PROVISIONING_ENABLED` is on: create accepts an empty or
missing `owner.subject` and `owner.email`, ignores unknown fields on this one
body, allows `plan_tier` null, and cuts `display_name` to 120 characters
(`provisioning.controller.ts:86-109`, `provision-workspace.dto.ts:21-36`,
`:77-92`). Nothing is stored from owner. Still refused: an `org_id` that is
not a UUID, a blank slug or display name, and an `Idempotency-Key` that is
not `<org_id>:project-ops` (`provisioning.controller.ts:101-103`).
The global unknown-field pipe is unchanged.
Migration: none. Env: none new. Views and reports: none.
Smoke: with the flag on, POST create with `owner.subject` empty and one extra field. The call is 201 or 200, not 400. With the flag off, the same call is 404.

### #116 BACKLOG task status, `dfb73320`, 2026-11-15 11:16:10 UTC. Delta.

User: a task can be Backlog, meaning filed, do not start
(`frontend/lib/help-content.ts:298`, `schema.prisma:69-71`).

- Kanban shows a Backlog column before Pending (`task-board-columns.ts:5-6`, `kanban/page.tsx:75-80`). Cancelled stays off the board (`task-board-columns.ts:2-3`).
- The status control offers Backlog (`task-status-update.tsx:38`). My Tasks can filter to it (`my-tasks/page.tsx:54-56`).
- Backlog is not overdue on the card, the task details, the schedule, the project snapshot, or the reminder query (`task-card.tsx:44-49`, `task-details-modal.tsx:418-423`, `tasks.service.ts:1452-1468`, `kanban-overdue.ts:8-16`).
- Capacity excludes it from committed workload (`capacity.service.ts:311-313`). Reports do not. See the views section above.
- Create and patch accept it. Omitted status on create stays the default PENDING (`mcp.tools.ts:2506-2507`).
- `get_project_open_tasks` leaves it out (`mcp.service.ts:586-589`).

Migration: `20261115120000_task_status_backlog` only. See the migration section for the transaction and the rollback. Env: none. Views and reports: Kanban, My Tasks, schedule, project snapshot, task details, and the reports colour map. Capacity numbers change. Report queries do not.
Smoke: set one fixture task to Backlog. It appears in the Backlog column, it is not marked overdue, and the capacity committed hours do not include its estimate.

### #103 User-guide review, `1b08952e`, 2026-11-15 13:05:49 UTC. Delta. This is the tip.

User: no product change. Adds four guides and a review record:
`docs/user/agents.md`, `docs/user/capacity.md`, `docs/user/documents.md`,
`docs/user/utilization.md`, and `docs/reviews/2026-11-14-user-guides-review.md`.
The review says timesheets (#96), reports (#99), and billing (#102) matched
the code with no fix (`docs/reviews/2026-11-14-user-guides-review.md:8-15`,
`:46-55`, `:83-92`). Documents, utilization, agents, and capacity were
corrected on that branch and landed as the four new files (`:17-81`).
The capacity guide does not say that BACKLOG is left out of committed hours.
That behavior arrived later, in #116, and this review was merged after #116
without a capacity-guide edit. The merge diff against main added only those
five files.
Migration: none. Env: none. Views and reports: none in the product.
Smoke: read `docs/user/capacity.md:20-23` next to a Backlog task on the capacity screen. The screen's number follows `capacity.service.ts:313`, not the guide.

## Session signing key (FENCE-0, #232)

PR #232 accepts web-app-only changes (PAT create and revoke, invitations,
member changes, webhooks, user and password changes, portal access) only from
a session signed with `PO_SESSION_JWT_SECRET`
(`backend/src/auth/guards/pat-management.guard.ts:20`,
`backend/src/auth/guards/invitation-session.guard.ts:17`,
`backend/src/auth/strategies/jwt.strategy.ts:73`). Every web sign-in ends in
that local session type, Keycloak SSO included, so a ring without the key
answers 403 on all of those for everyone. A raw Keycloak bearer token keeps
fenced rights without the key, but the web app never sends one.

The key must exist BEFORE the release:

- Minting it is Aaron's one line, tier 2: generated on the host straight into
  the stack `.env` at mode 600, never printed; stored in Vaultwarden with an
  owner and an expiry; rotation task filed.
- Pass it to the backend through the container's own compose `-f` chain, for
  example a one-line overlay, because older base compose files do not pass it.
  The current base file does (`docker-compose.selfhost.yml:55`).
- The env-names gate then shows exactly +1 name.

Post-release check: an old session gets 403 on a protected change, and a
fresh sign-in can create and revoke a test PAT (201 then 204). Sessions
minted before the key is set get 403 on a protected change until that user
signs in again. This is not a global logout.

`GET /api/v1/health/integrations` now requires sign-in; anonymous probes get
401 (`backend/src/health/integrations.auth.spec.ts:68-102`). Container
healthchecks use `/health/live`, unchanged.

## Deploy order for the dogfood delta

1. Confirm `PROVISIONING_ENABLED` and the three agent-actor variables are what you intend. This release does not change their defaults.
2. Take a database backup. The enum add commits on success and has no down migration.
3. `prisma migrate deploy` for `20261115120000_task_status_backlog`. Do not hand-apply it. Do not `db push` it first.
4. Ship API and UI together. The UI writes `BACKLOG` and the API rejects that value until the enum exists.
5. Run the six delta smoke lines (#112, #113, #114, #115, #116, #103). #115's create check applies only if the provisioning flag is on.
