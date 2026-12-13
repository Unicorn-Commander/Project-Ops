import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { PrismaClient } from '@prisma/client';

const adminUrl = process.env.MIGRATION_PROOF_ADMIN_URL;
const suite = adminUrl ? describe : describe.skip;

const BACKEND_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const SCRATCH_PREFIX = 'po_deleg_grant_proof_';
const TABLE = 'federation_delegation_grants';

/** Replace only the database path segment of a postgres URL. */
function urlWithDb(url: string, dbName: string): string {
  const u = new URL(url);
  u.pathname = `/${dbName}`;
  return u.toString();
}

/**
 * DELEG-GRANT-1 C3-1: `prisma migrate deploy` of the FULL migration history
 * onto an EMPTY database lands the federation_delegation_grants table with
 * every column the model declares, its lookup index, and the runtime-role
 * grant. The scratch database is created and dropped by this suite only; it
 * self-skips without MIGRATION_PROOF_ADMIN_URL (an admin URL allowed to
 * CREATE/DROP DATABASE named po_deleg_grant_proof_*).
 */
suite('DELEG-GRANT-1 migration applies on an empty database', () => {
  const dbName = `${SCRATCH_PREFIX}${process.pid}_${Date.now()}`.slice(0, 63);
  let freshUrl = '';
  let admin: PrismaClient | null = null;
  let fresh: PrismaClient | null = null;

  beforeAll(async () => {
    admin = new PrismaClient({ datasources: { db: { url: adminUrl } } });
    await admin.$executeRawUnsafe(`CREATE DATABASE ${JSON.stringify(dbName)}`);
    freshUrl = urlWithDb(adminUrl as string, dbName);
    execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
      cwd: BACKEND_ROOT,
      env: { ...process.env, DATABASE_URL: freshUrl },
      stdio: 'pipe',
      timeout: 240_000,
    });
    fresh = new PrismaClient({ datasources: { db: { url: freshUrl } } });
  }, 260_000);

  afterAll(async () => {
    await fresh?.$disconnect();
    if (admin && dbName.startsWith(SCRATCH_PREFIX)) {
      await admin
        .$executeRawUnsafe(`DROP DATABASE IF EXISTS ${JSON.stringify(dbName)}`)
        .catch(() => undefined);
    }
    await admin?.$disconnect();
  });

  it('lands every modelled column', async () => {
    const rows = await fresh!.$queryRaw<Array<{ column_name: string }>>`
      SELECT column_name FROM information_schema.columns WHERE table_name = ${TABLE}`;
    expect(new Set(rows.map((r) => r.column_name))).toEqual(
      new Set([
        'id',
        'workspaceId',
        'actorClientId',
        'delegateUcUid',
        'createdAt',
        'createdBy',
        'revokedAt',
      ]),
    );
  });

  it('lands the (workspaceId, actorClientId) lookup index', async () => {
    const rows = await fresh!.$queryRaw<Array<{ indexname: string }>>`
      SELECT indexname FROM pg_indexes WHERE tablename = ${TABLE}`;
    expect(rows.map((r) => r.indexname)).toContain(
      'federation_delegation_grants_workspaceId_actorClientId_idx',
    );
  });

  it('is readable by the non-bypass runtime role project_ops_app', async () => {
    // Build the app-role URL explicitly; never reuse the admin credentials.
    const appUrl = (() => {
      const u = new URL(freshUrl);
      u.username = 'project_ops_app';
      u.password = 'verify_app';
      return u.toString();
    })();
    const appClient = new PrismaClient({ datasources: { db: { url: appUrl } } });
    try {
      const count = await appClient.federationDelegationGrant.count();
      expect(count).toBe(0);
    } finally {
      await appClient.$disconnect();
    }
  });
});
