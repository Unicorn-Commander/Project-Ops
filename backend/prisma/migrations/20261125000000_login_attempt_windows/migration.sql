-- PO-BF-3: per-account sign-in attempt counter (model LoginAttemptWindow).
-- One row per account key (a SHA-256 hex of the normalised email; unknown
-- emails get a row too, so the counter is no existence oracle). Control-plane
-- table: no workspaceId, no RLS, like memberships. Purely additive and
-- idempotent, because CI and run.sh create the table with `prisma db push`
-- first and then feed this file to psql.

-- CreateTable
CREATE TABLE IF NOT EXISTS "login_attempt_windows" (
    "accountKey" VARCHAR(64) NOT NULL,
    "windowStart" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "login_attempt_windows_pkey" PRIMARY KEY ("accountKey")
);

-- Grants. The NOBYPASSRLS runtime role counts and clears attempts, so it needs
-- the full row DML. Guarded for envs where the role does not exist.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'project_ops_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "login_attempt_windows" TO project_ops_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'project_ops_ro') THEN
    GRANT SELECT ON "login_attempt_windows" TO project_ops_ro;
  END IF;
END $$;
