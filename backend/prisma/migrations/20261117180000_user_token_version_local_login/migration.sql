-- Account pre-squatting fix (task 4e2b6d0c, review round 8).
--
-- Additive only: two NOT NULL columns with defaults on "users". Nothing
-- existing is altered, dropped or backfilled, so the previous application
-- build keeps working against this schema.
--
--   tokenVersion       session generation, carried as `ver` in locally signed
--                      JWTs; bumped when a row is linked to an IdP subject so
--                      sessions issued before the link are refused.
--   localLoginAllowed  set only through /operator/users: an operator-created
--                      local account may use password login even when it is
--                      SSO-linked. Every other SSO-linked row signs in via SSO.
--
-- Guarded so it is also a no-op after `prisma db push` (CI, RLS runner).

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "tokenVersion" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "localLoginAllowed" BOOLEAN NOT NULL DEFAULT false;
