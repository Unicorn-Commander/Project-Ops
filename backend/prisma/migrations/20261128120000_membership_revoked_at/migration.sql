-- POREM-R3-1: a REVOKED membership carries the moment it was revoked.
-- Nothing issued after that moment (a replayed provisioning ADD, an older
-- invitation) may bring the row back. Purely additive and idempotent.
--
-- The repository deploys with `prisma db push` (no _prisma_migrations history);
-- this file is the `migrate deploy` path and the hand-applied path used by the
-- integration harness. The column is also created by `db push` from
-- schema.prisma, so applying this file is safe whether or not the column
-- already exists (ADD COLUMN IF NOT EXISTS).

-- AlterTable
ALTER TABLE "memberships" ADD COLUMN IF NOT EXISTS "revokedAt" TIMESTAMP(3);

-- Backfill: an existing tombstone was revoked at some point in the past; the
-- UTC database clock is the safe choice (POREM-R4-2: the column is zone-less,
-- so the clock is read with `AT TIME ZONE 'UTC'` and never rendered in the
-- session zone). A re-invite that was already pending for an old tombstone at
-- migration time is therefore refused until a fresh one is issued — the safe
-- direction. NOTE (POREM-R4-4): if an older image runs against this schema and
-- writes REVOKED rows with a NULL revokedAt, re-run this UPDATE after rollback
-- to cure them; a repeat DELETE also cures a single row (POREM-R4-1).
UPDATE "memberships"
   SET "revokedAt" = (now() AT TIME ZONE 'UTC')
 WHERE status = 'REVOKED' AND "revokedAt" IS NULL;

-- POREM-R4-11: an invitation's issue instant comes from the same UTC database
-- clock as membership.revokedAt, so the accept fence compares one clock. The
-- Prisma model marks the column dbgenerated so the client sends no value.
ALTER TABLE "workspace_invitations"
  ALTER COLUMN "createdAt" SET DEFAULT (now() AT TIME ZONE 'UTC');
