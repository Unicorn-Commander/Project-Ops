-- The project-number high-water counter must never be reset or deleted by the
-- application role. 20261124000000 granted project_ops_app the full row DML
-- (SELECT, INSERT, UPDATE, DELETE) and 20261124120000 re-granted it alongside
-- the RLS fence; the code only ever reads and upserts (INSERT + UPDATE, never
-- DELETE) the counter, so DELETE is an unnecessary grant. Take it back.
--
-- A NEW migration: 20261124000000 and 20261124120000 are already applied and
-- must not be rewritten. SELECT, INSERT, UPDATE stay (the upsert needs them);
-- only DELETE is revoked, so the app can still advance its own (RLS-scoped)
-- counter row but can never remove it. Guarded for envs where the role does
-- not exist (fresh pre-Phase-A databases).
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'project_ops_app') THEN
    REVOKE DELETE ON "project_number_high_water" FROM project_ops_app;
  END IF;
END $$;
