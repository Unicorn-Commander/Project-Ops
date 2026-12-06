-- Recover the pre-tenancy triage table, which was created via db push before
-- the migration history was baselined. No existing migration creates it.
-- This folder must sort BEFORE phase2_tenancy_cols (20260609000000).
-- On an already-baselined database the whole block is a no-op: do not alter
-- its enum, indexes, constraints, data, or later review/workspace columns.
DO $$
BEGIN
  IF to_regclass('public.triage_proposals') IS NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'public' AND t.typname = 'TriageStatus'
    ) THEN
      CREATE TYPE "TriageStatus" AS ENUM (
        'PENDING_REVIEW', 'APPROVED', 'REJECTED', 'APPLIED', 'DROPPED'
      );
    END IF;

    CREATE TABLE IF NOT EXISTS "triage_proposals" (
      "id" TEXT NOT NULL,
      "sourceType" TEXT NOT NULL DEFAULT 'MANUAL',
      "sourceActionItemId" TEXT,
      "sourceRef" JSONB,
      "rawText" TEXT NOT NULL,
      "owner" TEXT,
      "agentKeep" BOOLEAN NOT NULL DEFAULT true,
      "proposedProjectId" TEXT,
      "proposedTitle" TEXT NOT NULL,
      "proposedPriority" "TaskPriority" NOT NULL DEFAULT 'MEDIUM',
      "dedupeNote" TEXT,
      "matchScore" DECIMAL(6,4),
      "alternatives" JSONB,
      "reasoning" TEXT,
      "status" "TriageStatus" NOT NULL DEFAULT 'PENDING_REVIEW',
      "createdById" TEXT NOT NULL,
      "reviewedById" TEXT,
      "rejectionReason" TEXT,
      "createdTaskId" TEXT,
      "appliedAt" TIMESTAMP(3),
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "triage_proposals_pkey" PRIMARY KEY ("id"),
      CONSTRAINT "triage_proposals_proposedProjectId_fkey"
        FOREIGN KEY ("proposedProjectId") REFERENCES "projects"("id")
        ON DELETE SET NULL ON UPDATE CASCADE
    );
    CREATE INDEX "triage_proposals_status_idx" ON "triage_proposals"("status");
    CREATE INDEX "triage_proposals_proposedProjectId_idx" ON "triage_proposals"("proposedProjectId");
    CREATE INDEX "triage_proposals_sourceType_idx" ON "triage_proposals"("sourceType");
    CREATE INDEX "triage_proposals_createdById_idx" ON "triage_proposals"("createdById");
    -- Phase 2 adds workspaceId, its index and the workspace-scoped source key;
    -- Phase 3 makes workspaceId required; 20261015 adds review metadata.
  END IF;
END
$$;
