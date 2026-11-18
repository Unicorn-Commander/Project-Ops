-- R2-1: a PAT inserted by an OLD app pod (after the migration, or during a
-- rollback) omits "tokenVersion". With DEFAULT 0 it would be refused by the
-- new code for every owner whose users."tokenVersion" > 0. Additive and
-- idempotent: the column becomes nullable with no default, and a BEFORE
-- INSERT trigger stamps a NULL with the owner's current version. The new
-- code still sets the column explicitly (a non-NULL value is never touched).

ALTER TABLE "personal_access_tokens" ALTER COLUMN "tokenVersion" DROP NOT NULL;
ALTER TABLE "personal_access_tokens" ALTER COLUMN "tokenVersion" SET DEFAULT NULL;

CREATE OR REPLACE FUNCTION "personal_access_tokens_stamp_token_version"() RETURNS trigger AS $$
BEGIN
  IF NEW."tokenVersion" IS NULL THEN
    SELECT u."tokenVersion" INTO NEW."tokenVersion" FROM "users" u WHERE u."id" = NEW."userId";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "personal_access_tokens_stamp_token_version" ON "personal_access_tokens";
CREATE TRIGGER "personal_access_tokens_stamp_token_version"
  BEFORE INSERT ON "personal_access_tokens"
  FOR EACH ROW EXECUTE FUNCTION "personal_access_tokens_stamp_token_version"();
