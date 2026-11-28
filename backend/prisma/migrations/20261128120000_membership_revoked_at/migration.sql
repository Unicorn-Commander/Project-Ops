-- POREM-R3-1: a REVOKED membership carries the moment it was revoked.
-- Nothing issued before that moment (a replayed provisioning ADD, an older
-- invitation) may bring the row back. Purely additive and idempotent, because
-- CI and run.sh create the schema with `prisma db push` first and then feed
-- this file to psql.

-- AlterTable
ALTER TABLE "memberships" ADD COLUMN IF NOT EXISTS "revokedAt" TIMESTAMP(3);

-- Backfill: an existing tombstone was revoked at some point in the past;
-- `now()` is the safe lower bound (nothing issued after it predates the
-- removal it would otherwise undo).
UPDATE "memberships" SET "revokedAt" = now() WHERE status = 'REVOKED' AND "revokedAt" IS NULL;
