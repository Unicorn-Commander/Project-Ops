import { readFileSync } from 'fs';
import { join } from 'path';

const backendRoot = join(process.cwd());

/**
 * R2-1: no Postgres test path runs these migrations, so pin the SQL itself.
 * A PAT inserted by an old app pod omits "tokenVersion"; the trigger must
 * stamp it with the owner's current version.
 */
const sql = readFileSync(
  join(
    backendRoot,
    'prisma/migrations/20261117200000_pat_token_version_nullable_stamp/migration.sql',
  ),
  'utf8',
);

describe('PAT tokenVersion stamp migration', () => {
  it('makes the column nullable with a NULL default', () => {
    expect(sql).toMatch(/ALTER COLUMN "tokenVersion" DROP NOT NULL/);
    expect(sql).toMatch(/ALTER COLUMN "tokenVersion" SET DEFAULT NULL/);
  });

  it('stamps NULL inserts from the owner row, in a BEFORE INSERT row trigger', () => {
    expect(sql).toMatch(/IF NEW\."tokenVersion" IS NULL THEN/);
    expect(sql).toMatch(
      /SELECT u\."tokenVersion" INTO NEW\."tokenVersion" FROM "users" u WHERE u\."id" = NEW\."userId"/,
    );
    expect(sql).toMatch(/BEFORE INSERT ON "personal_access_tokens"\s+FOR EACH ROW/);
  });

  it('is idempotent and additive (no data change, no drop of the column)', () => {
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION/);
    expect(sql).toMatch(/DROP TRIGGER IF EXISTS/);
    expect(sql).not.toMatch(/DROP COLUMN|^\s*UPDATE /im);
  });
});
