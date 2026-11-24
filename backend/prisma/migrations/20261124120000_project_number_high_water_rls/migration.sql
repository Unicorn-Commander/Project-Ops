-- Row level security for the project-number high-water mark
-- (20261124000000_project_number_high_water). The counter row is tenant data:
-- one per (workspaceId, year). The first migration granted project_ops_app full
-- row DML but never fenced the table, so a request whose GUC names workspace B
-- could still read or UPDATE workspace A's row (the upsert's ON CONFLICT path
-- touches a row the caller cannot see). Add ENABLE + FORCE and the SAME
-- `workspace_isolation` policy (USING + WITH CHECK on current_workspace_id())
-- the sibling tenant tables carry, plus the same grants (a re-grant here is a
-- no-op; it makes this migration self-contained on a fresh bring-up).
--
-- Deliberately a NEW migration: 20261124000000 has already shipped and must not
-- be rewritten. Purely additive: one ENABLE, one FORCE, one guarded policy, and
-- guarded grants. The policy predicate is `workspaceId = current_workspace_id()`;
-- with no GUC set (current_workspace_id() is NULL) the predicate is NULL, so the
-- table fails closed to zero visible rows and every write is rejected, exactly
-- like the projects table.

ALTER TABLE "project_number_high_water" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "project_number_high_water" FORCE ROW LEVEL SECURITY;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'project_number_high_water'
      AND policyname = 'workspace_isolation'
  ) THEN
    CREATE POLICY workspace_isolation ON "project_number_high_water"
      USING ("workspaceId" = current_workspace_id())
      WITH CHECK ("workspaceId" = current_workspace_id());
  END IF;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'project_ops_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "project_number_high_water" TO project_ops_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'project_ops_ro') THEN
    GRANT SELECT ON "project_number_high_water" TO project_ops_ro;
  END IF;
END $$;
