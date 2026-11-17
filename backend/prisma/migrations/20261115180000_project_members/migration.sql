-- Invite a person or an agent to ONE project (task ed38db55), step (a).
--
-- Additive only: one new enum value, one new enum type, one new table, two
-- nullable columns. Nothing existing is altered, dropped, or backfilled, so
-- the previous application build keeps working against this schema.
--
-- Every statement is guarded. Rings apply this folder with
-- `prisma migrate deploy`. CI and tests/integration/rls/run.sh create the
-- tables with `prisma db push` first and then feed this file to psql, so it
-- must also be a no-op for whatever db push already created.

-- AlterEnum. GUEST is NOT used anywhere in this file: Postgres refuses to use
-- a new enum value inside the transaction that adds it.
ALTER TYPE "WorkspaceRole" ADD VALUE IF NOT EXISTS 'GUEST';

-- CreateEnum
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'ProjectRole' AND n.nspname = current_schema()
  ) THEN
    CREATE TYPE "ProjectRole" AS ENUM ('PROJECT_VIEWER', 'PROJECT_CONTRIBUTOR', 'PROJECT_MANAGER');
  END IF;
END $$;

-- CreateTable
CREATE TABLE IF NOT EXISTS "project_members" (
    "projectId" TEXT NOT NULL,
    "userKey" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "role" "ProjectRole" NOT NULL,
    "addedByKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "project_members_pkey" PRIMARY KEY ("projectId","userKey")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "project_members_userKey_workspaceId_idx" ON "project_members"("userKey", "workspaceId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "project_members_workspaceId_idx" ON "project_members"("workspaceId");

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'project_members_projectId_fkey' AND conrelid = 'project_members'::regclass
  ) THEN
    ALTER TABLE "project_members" ADD CONSTRAINT "project_members_projectId_fkey"
      FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AlterTable. Null = a workspace-wide invitation, as today.
ALTER TABLE "workspace_invitations" ADD COLUMN IF NOT EXISTS "projectId" TEXT;
ALTER TABLE "workspace_invitations" ADD COLUMN IF NOT EXISTS "projectRole" "ProjectRole";

-- Row level security and grants. Prisma cannot express these. Same policy,
-- same GUC function and same roles as 20261025000000_rls_for_db_push_tables.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['project_members'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies
                   WHERE schemaname = 'public' AND tablename = t AND policyname = 'workspace_isolation') THEN
      EXECUTE format(
        'CREATE POLICY workspace_isolation ON %I '
        || 'USING ("workspaceId" = current_workspace_id()) '
        || 'WITH CHECK ("workspaceId" = current_workspace_id())', t);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'project_ops_app') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO project_ops_app', t);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'project_ops_ro') THEN
      EXECUTE format('GRANT SELECT ON %I TO project_ops_ro', t);
    END IF;
  END LOOP;
END $$;
