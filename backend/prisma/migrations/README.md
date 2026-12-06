# Database schema

`schema.prisma` is the source of truth for tables, columns, enums, indexes,
and foreign keys. The only path for a schema change is a committed folder
under `backend/prisma/migrations/`. Rings apply that folder with
`prisma migrate deploy`, which records it in `_prisma_migrations`.

Never run `prisma db push` against a ring. Never paste migration SQL into
`psql` on a ring.

## Fresh installs and the recovered triage baseline

Run `npx prisma migrate deploy` from `backend/` against an empty database,
then `npx prisma migrate status`. CI and the local RLS harness do this on
PostgreSQL 16 before running the database integration suites. No `db push`,
manual SQL list, or fresh-install baseline resolution is needed.

`20260608000000_triage_baseline` restores the pre-tenancy `triage_proposals`
table and `TriageStatus` enum. Before this repair, **no migration created
them**: the table came from the pre-baseline db-push schema. The first
reference was `20260609000000_phase2_tenancy_cols:35`, which failed on an
empty database with P3018 / 42P01.

The new folder deliberately sorts after the foundation (which creates
`TaskPriority` and `projects`) and before Phase 2. It supplies the original
triage fields, indexes and project foreign key. Existing migrations still
own the workspace column/index/source uniqueness and RLS (Phase 2), required
workspace column (Phase 3), and `reasonPreset` / `duplicateOfTaskId`
(`20261015000000_triage_review_metadata`). Those later column additions are
not pre-created, so their unguarded ALTERs still succeed. There is no later
CREATE TABLE to collide with. A complete empty-database deploy succeeds;
there are no remaining references to objects created too late.

### Release on an already-migrated database

Do not edit applied migration files or re-baseline the database. With Prisma
5.22.0 (the lockfile version), a newly added folder with an older timestamp
is treated as pending even when all newer folders have been applied:

1. `npx prisma migrate status` lists
   `20260608000000_triage_baseline` as unapplied and exits **1**.
2. `npx prisma migrate deploy` applies that pending folder and exits **0**.
   Its entire DDL block is skipped if `public.triage_proposals` already
   exists; Prisma only adds the migration-history entry.
3. `npx prisma migrate status` reports up to date and exits **0**.

This was verified on PostgreSQL 16.2 using a scratch clone of the fully
migrated schema/data with only the new folder's history row omitted to
simulate the existing baseline. Full `pg_dump` output excluding
`_prisma_migrations` was byte-identical before and after deploy. All original
migration files and their checksums remain unchanged; the 28 existing history
rows also remained byte-identical. A second deploy reports no pending
migrations. This is a simulation,
not a claim to have inspected or modified a production database.

A previous failed **scratch** deploy should be replaced with a new empty
scratch database. Do not use reset or delete migration history on a ring.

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

## RLS and integration tests

Roles, the GUC chokepoint, RLS policies, grants, the HIPAA ratchet trigger,
and tenancy seeds are SQL that `schema.prisma` cannot express. They remain
in the committed migrations and are applied by `prisma migrate deploy`,
including the full internal-approvals migration and its trigger/grants.

`.github/workflows/ci.yml` and `backend/tests/integration/rls/run.sh` now
apply the complete history rather than `db push` plus selected SQL tails.
The self-contained §9 fixture seed supplies its own users and memberships;
the legacy base-user and phase2 seeds are not needed for this proof.
The CI job then runs the existing RLS, HTTP/database and document suites
using the non-bypass `project_ops_app` role.

Single-tenant self-host startup is unchanged:
`backend/src/selfhost/start.ts` still calls `prisma db push`.
Do not use that startup command as the schema path for a ring.
