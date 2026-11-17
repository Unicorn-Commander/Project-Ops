# Database schema

`schema.prisma` is the source of truth for tables, columns, enums, indexes,
and foreign keys. The only path for a schema change is a committed folder
under `backend/prisma/migrations/`. Rings apply that folder with
`prisma migrate deploy`, which records it in `_prisma_migrations`.

Never run `prisma db push` against a ring. Never paste migration SQL into
`psql` on a ring.

`prisma migrate deploy` applies folders on a database that already has this
history. It does not build an empty database. No migration creates
`triage_proposals` (the model is only in `schema.prisma`), and
`20260609000000_phase2_tenancy_cols` runs `ALTER TABLE "triage_proposals"`.
An empty database fails at that folder.

## Changing the schema

From `backend/`, against a development database:

1. Edit `prisma/schema.prisma`.
2. Write a folder and leave it unapplied:
   `npx prisma migrate dev --create-only` (pass `--name <name>` to name the
   folder without a prompt).
3. Review the SQL in `prisma/migrations/<timestamp>_<name>/migration.sql`.
4. Commit `schema.prisma` and that folder together.
5. On each ring, apply with `npx prisma migrate deploy`.

If Prisma offers to reset the database, stop. Do not point `migrate dev` at
a ring.

A statement that committed without its `_prisma_migrations` row is recorded
with `npx prisma migrate resolve --applied <name>`, where `<name>` is the
migration folder name. Do not run that SQL again. `npx prisma migrate status`
should then report that the database schema is up to date. Use this when the
SQL is not idempotent. `20261115120000_task_status_backlog` is one statement,
`ALTER TYPE "TaskStatus" ADD VALUE 'BACKLOG'`, with no `IF NOT EXISTS`.

Prod (centerdeep) and dogfood (gpu-server) have had `_prisma_migrations`
baselined since 2026-10-25 (task 4a1ad0bd). Folders committed after that
baseline are applied with `prisma migrate deploy`. This checkout adds
`20261109160000_internal_approvals`, `20261110104000_workspace_org_id`,
`20261115120000_task_status_backlog`, and `20261115180000_project_members`
after that baseline note.

## RLS SQL, the one exception

Roles, the GUC chokepoint, RLS policies, grants, the HIPAA ratchet trigger,
and the tenancy seeds are SQL that `schema.prisma` cannot express. That SQL
lives in the eight migration files below. Those files are guarded and
idempotent, so the harness can re-apply them.

Today the RLS proof applies them by hand, after `prisma db push`, with
`psql -v ON_ERROR_STOP=1`. The list is the same in `.github/workflows/ci.yml`
and `backend/tests/integration/rls/run.sh`:

- `20260603051046_suite_tenancy_rls_roles`: roles (`project_ops_owner`,
  `project_ops_app`, `project_ops_audit`, `project_ops_ro`), the GUC function
  `current_workspace_id()` over `app.current_workspace`, grants, the HIPAA
  ratchet trigger `workspaces_hipaa_ratchet`, and `workspace_isolation`
  policies.
- `20260609000000_phase2_tenancy_cols`: workspace columns and RLS for
  `triage_proposals`.
- `20260609120000_phase2_workspace_seed`: tenancy workspace and membership
  seeds.
- `20260610090000_mu_canonical_rekey`: re-key the bootstrap workspace id.
- `20260617000000_phase3_workspace_not_null`: tenanted `workspaceId` columns
  set to `NOT NULL`. `personal_access_tokens.workspaceId` and
  `audit_logs.workspaceId` stay nullable.
- `20260916040000_manual_workspace_invitations`: invitation table, grants,
  and checks.
- `20261025000000_rls_for_db_push_tables`: RLS and grants for
  `task_dependencies`, `notifications`, `saved_views`,
  `custom_field_definitions`, `automation_rules`, `webhook_endpoints`,
  `webhook_deliveries`, `approvals`, and `agent_events`. The folders that
  create those tables also run `CREATE TABLE`, so they fail after `db push`.
  This folder installs the policies without creating the tables again.
- `20261115180000_project_members`: the `project_members` table, the
  `ProjectRole` enum, the `WorkspaceRole` value `GUEST`, two nullable columns
  on `workspace_invitations`, and RLS and grants for `project_members`. Every
  statement is guarded, so the same file is applied by `prisma migrate deploy`
  on a ring and by `psql` after `db push` in CI and `run.sh`.

That `psql` list is only the CI job and `run.sh`. It is the one documented
exception. A ring does not use it.

`20261109160000_internal_approvals` also adds workspace RLS, runtime-role
grants, and an update/delete rejection trigger in its `migration.sql`. Those
statements are not in the eight-file list. `db push` does not install them.
`docs/internal-approvals.md` records that migration as not yet applied.

Single-tenant self-host does not run the eight-file list.
`backend/src/selfhost/start.ts` creates `project_ops_app` itself. That file
still calls `prisma db push` during startup. Do not use that startup command
as the schema path for a ring.
