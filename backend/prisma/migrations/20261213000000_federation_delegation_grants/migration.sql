-- DELEG-GRANT-1 (task 2da3bd9d): the federation delegation path (X-Uc-Uid)
-- requires a per-workspace grant for the actor before a machine token may act
-- on behalf of a member. One new table, purely additive.
--
-- The repository deploys with `prisma migrate deploy`; CI and the integration
-- harness may also `prisma db push` the schema first and then feed this file
-- to psql, so every statement is guarded and idempotent against whatever
-- db push already created.
--
-- Control-plane table, NO row level security: the delegation check resolves
-- the workspace itself and runs before any app.current_workspace GUC exists,
-- so gating this read on the GUC would deadlock the check. Same treatment as
-- the tenancy control tables workspaces + memberships (20260603051046 §6a).
-- Isolation here is by explicit workspaceId filter in the query, never by GUC.

-- CreateTable
CREATE TABLE IF NOT EXISTS "federation_delegation_grants" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "actorClientId" TEXT NOT NULL,
    "delegateUcUid" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT NOT NULL,
    "revokedAt" TIMESTAMPTZ(3),

    CONSTRAINT "federation_delegation_grants_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "federation_delegation_grants_workspaceId_actorClientId_idx"
  ON "federation_delegation_grants"("workspaceId", "actorClientId");

-- Grants for the non-owner runtime roles (guarded: the roles may not exist on
-- a bare database, e.g. a fresh CI Postgres before 20260603051046 has run —
-- there they are created by that migration's own GRANTs / default privileges).
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'project_ops_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "federation_delegation_grants" TO project_ops_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'project_ops_ro') THEN
    GRANT SELECT ON "federation_delegation_grants" TO project_ops_ro;
  END IF;
END $$;
