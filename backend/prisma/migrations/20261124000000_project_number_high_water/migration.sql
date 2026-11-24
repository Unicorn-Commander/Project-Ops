-- One row per (workspaceId, year) remembering the highest project-number
-- sequence handed out, so a deleted newest project can never have its number
-- reissued. Purely additive: one table, one unique index. CI and
-- tests/integration/rls/run.sh create this table with `prisma db push` first
-- and then feed this file to psql, so it must also be a no-op for whatever
-- db push already created (IF NOT EXISTS on both statements).

-- CreateTable
CREATE TABLE IF NOT EXISTS "project_number_high_water" (
    "workspaceId" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "last" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "project_number_high_water_pkey" PRIMARY KEY ("workspaceId","year")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "project_number_high_water_workspaceId_idx" ON "project_number_high_water"("workspaceId");

-- Grants. The NOBYPASSRLS runtime role mints numbers through this table, so it
-- needs the full row DML (the owner connection is unaffected). Guarded for
-- envs where the role does not exist (fresh pre-Phase-A databases).
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'project_ops_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "project_number_high_water" TO project_ops_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'project_ops_ro') THEN
    GRANT SELECT ON "project_number_high_water" TO project_ops_ro;
  END IF;
END $$;
