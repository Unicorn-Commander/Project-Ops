import { existsSync, readFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const backendRoot = join(repoRoot, 'backend');
const workflow = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
const localRlsHarness = readFileSync(join(backendRoot, 'tests/integration/rls/run.sh'), 'utf8');
const rlsSuite = readFileSync(
  join(backendRoot, 'tests/integration/rls/workspace-isolation.integration.test.ts'),
  'utf8',
);
const packageJson = JSON.parse(readFileSync(join(backendRoot, 'package.json'), 'utf8')) as {
  scripts?: Record<string, string>;
};

describe('backend CI RLS workflow contract', () => {
  it('builds an empty Postgres 16 database through Prisma in both harnesses', () => {
    for (const harness of [workflow, localRlsHarness]) {
      expect(harness).toContain('postgres:16-alpine');
      expect(harness).toContain('npx prisma migrate deploy');
      expect(harness).toContain('npx prisma migrate status');
      expect(harness).not.toMatch(/npx prisma db push|MIGRATIONS=\(/);
      expect(harness.indexOf('npx prisma migrate deploy')).toBeLessThan(
        harness.indexOf('npx ts-node tests/integration/rls/seed-rls-fixtures.ts'),
      );
    }
  });

  it('keeps the seed paths and non-bypass RLS proof wired into CI', () => {
    expect(packageJson.scripts?.['prisma:seed']).toBe('ts-node prisma/seed.ts');
    expect(packageJson.scripts?.['seed:phase2']).toBe('ts-node scripts/seed-phase2-tenancy.ts');
    expect(existsSync(join(backendRoot, 'prisma/seed.ts'))).toBe(true);
    expect(existsSync(join(backendRoot, 'scripts/seed-phase2-tenancy.ts'))).toBe(true);
    expect(existsSync(join(backendRoot, 'tests/integration/rls/seed-rls-fixtures.ts'))).toBe(true);

    expect(workflow).toContain('PROJECT_OPS_APP_DATABASE_URL:');
    expect(workflow).toContain('run: npm run test:rls');
    expect(workflow).toContain('INVITATION_ADMIN_DATABASE_URL:');
    expect(workflow).toContain('INVITATION_APP_DATABASE_URL:');
    expect(workflow).toContain('psql -v ON_ERROR_STOP=1');
    expect(rlsSuite).toMatch(/rolbypassrls/);
    expect(rlsSuite).toMatch(/rolsuper/);
    expect(rlsSuite).toMatch(/RLS proof must run as a NOBYPASSRLS/);
  });
});
