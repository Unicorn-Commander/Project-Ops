-- PO-3: personal access tokens honour User.tokenVersion.
-- Additive: one NOT NULL column with a default. Existing tokens are stamped
-- with their owner's CURRENT tokenVersion so deploying this kills nothing;
-- only a later bump does. Guarded so it is a no-op after `prisma db push`.

ALTER TABLE "personal_access_tokens" ADD COLUMN IF NOT EXISTS "tokenVersion" INTEGER NOT NULL DEFAULT 0;

UPDATE "personal_access_tokens" t
SET "tokenVersion" = u."tokenVersion"
FROM "users" u
WHERE u."id" = t."userId" AND t."tokenVersion" <> u."tokenVersion";
