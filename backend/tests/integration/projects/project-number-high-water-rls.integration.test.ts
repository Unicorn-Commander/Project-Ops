/**
 * PO155-R2-3: the project-number high-water counter is tenant data (one row per
 * workspaceId+year) and MUST be RLS-fenced. 20261124000000 granted project_ops_app
 * full row DML on `project_number_high_water` but never ENABLEd/FORCEd RLS, so a
 * request whose GUC names workspace B could still read, or even advance, workspace
 * A's counter row (the upsert's ON CONFLICT path touches a row the caller cannot
 * see). 20261124120000 adds ENABLE + FORCE + the workspace_isolation policy.
 *
 * This suite proves, against a real Postgres as the NOBYPASSRLS role
 * `project_ops_app`, that one workspace cannot read or update another's counter
 * row. It mirrors PrismaService.withWorkspace: an interactive $transaction that
 * pins the per-request GUC via set_config('app.current_workspace', <id>, true).
 *
 * RLS semantics (the same the §9 suite relies on, e.g. its Invariant 4b):
 *  - a row whose workspaceId != the GUC is INVISIBLE, so a read filtered to it
 *    returns zero and an UPDATE filtered to it affects zero rows;
 *  - an INSERT whose workspaceId != the GUC is REJECTED by WITH CHECK;
 *  - an UPDATE whose post-image would leave the workspace is REJECTED by
 *    WITH CHECK (the row is visible, so the rejection is the real signal).
 *
 * Connection: PROJECT_OPS_APP_DATABASE_URL (the non-bypass role) and
 * INVITATION_ADMIN_DATABASE_URL (the owner/superuser, used to plant two counter
 * rows the app role may not cross). If either is unset the suite is skipped, so
 * it is safe in environments that have not provisioned the role.
 */
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';

const appUrl = process.env.PROJECT_OPS_APP_DATABASE_URL;
const adminUrl = process.env.INVITATION_ADMIN_DATABASE_URL;
const suite = appUrl && adminUrl ? describe : describe.skip;

suite('project-number high-water RLS (as project_ops_app)', () => {
  let app: PrismaClient;
  let admin: PrismaClient;
  const wsA = randomUUID();
  const wsB = randomUUID();
  const year = new Date().getFullYear();

  beforeAll(async () => {
    app = new PrismaClient({ datasources: { db: { url: appUrl! } } });
    await app.$connect();
    admin = new PrismaClient({ datasources: { db: { url: adminUrl! } } });
    await admin.$connect();

    // GUARD: refuse to run unless the app connection is genuinely NOBYPASSRLS.
    // An owner/superuser is BYPASSRLS and would make every assertion vacuous.
    const role = await app.$queryRaw<
      { current_user: string; rolbypassrls: boolean; rolsuper: boolean }[]
    >`SELECT current_user, r.rolbypassrls, r.rolsuper
        FROM pg_roles r WHERE r.rolname = current_user`;
    const me = role[0];
    if (!me || me.rolbypassrls || me.rolsuper) {
      throw new Error(
        'RLS proof must run as a NOBYPASSRLS, non-superuser role; point ' +
          'PROJECT_OPS_APP_DATABASE_URL at project_ops_app.',
      );
    }

    // Plant one counter row per workspace (owner bypasses RLS). last=42 in A and
    // last=7 in B so a cross-tenant advance is observable.
    await admin.projectNumberHighWater.create({ data: { workspaceId: wsA, year, last: 42 } });
    await admin.projectNumberHighWater.create({ data: { workspaceId: wsB, year, last: 7 } });
  });

  afterAll(async () => {
    await admin?.projectNumberHighWater.deleteMany({
      where: { workspaceId: { in: [wsA, wsB] }, year },
    });
    await app?.$disconnect();
    await admin?.$disconnect();
  });

  /** Mirror of PrismaService.withWorkspace: SET LOCAL the GUC, run fn on tx. */
  function withWorkspace<T>(workspaceId: string | null, fn: (tx: any) => Promise<T>): Promise<T> {
    return app.$transaction(async (tx) => {
      if (workspaceId !== null) {
        await tx.$executeRaw`SELECT set_config('app.current_workspace', ${workspaceId}, true)`;
      }
      return fn(tx);
    });
  }

  it('GUC = wsA reads ONLY wsA own counter row, never wsB', async () => {
    const rows = await withWorkspace<{ workspaceId: string; last: number }[]>(wsA, (tx) =>
      tx.projectNumberHighWater.findMany({
        where: { year },
        select: { workspaceId: true, last: true },
      }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ workspaceId: wsA, last: 42 });
  });

  it('GUC = wsB reads ONLY wsB own counter row, never wsA', async () => {
    const rows = await withWorkspace<{ workspaceId: string; last: number }[]>(wsB, (tx) =>
      tx.projectNumberHighWater.findMany({
        where: { year },
        select: { workspaceId: true, last: true },
      }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ workspaceId: wsB, last: 7 });
  });

  it('GUC = wsA cannot read wsB counter row by explicit id (USING hides it)', async () => {
    const found = await withWorkspace(wsA, (tx) =>
      tx.projectNumberHighWater.findFirst({ where: { workspaceId: wsB, year } }),
    );
    expect(found).toBeNull();
  });

  it('GUC = wsA cannot ADVANCE wsB counter row (invisible, update affects 0)', async () => {
    // The app would never target wsB (it upserts its own GUC's row), but the
    // fence must make it so regardless: wsB's row is invisible under wsA.
    const affected = await withWorkspace(
      wsA,
      (tx) =>
        tx.$executeRaw`
        UPDATE "project_number_high_water" SET "last" = 999
        WHERE "workspaceId" = ${wsB} AND "year" = ${year}`,
    );
    expect(affected).toBe(0);
    const b = await admin.projectNumberHighWater.findUnique({
      where: { workspaceId_year: { workspaceId: wsB, year } },
    });
    expect(b?.last).toBe(7);
  });

  it('GUC = wsA cannot re-home its own row into wsB (WITH CHECK rejects)', async () => {
    // wsA's row IS visible under wsA, so this update would match; the post-image
    // (workspaceId = wsB != the GUC) violates WITH CHECK and is rejected.
    await expect(
      withWorkspace(
        wsA,
        (tx) =>
          tx.$executeRaw`
          UPDATE "project_number_high_water" SET "workspaceId" = ${wsB}
          WHERE "workspaceId" = ${wsA} AND "year" = ${year}`,
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it('GUC = wsA cannot plant a wsB counter row (WITH CHECK rejects)', async () => {
    await expect(
      withWorkspace(
        wsA,
        (tx) =>
          tx.$executeRaw`
          INSERT INTO "project_number_high_water" ("workspaceId", "year", "last")
          VALUES (${wsB}, ${year}, 1)`,
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it('DELETE as project_ops_app => permission denied', async () => {
    // 20261124230000 revoked DELETE from project_ops_app: the counter is
    // read/upsert-only for the app role, so not even its OWN visible row under
    // the GUC can be removed. The rejection is a table-grant denial (the row is
    // visible under wsA, so RLS is not the gate here).
    await expect(
      withWorkspace(
        wsA,
        (tx) =>
          tx.$executeRaw`
          DELETE FROM "project_number_high_water"
          WHERE "workspaceId" = ${wsA} AND "year" = ${year}`,
      ),
    ).rejects.toThrow(/permission denied/i);
    const a = await admin.projectNumberHighWater.findUnique({
      where: { workspaceId_year: { workspaceId: wsA, year } },
    });
    expect(a?.last).toBe(42);
  });

  it('no GUC set => zero rows (fail-closed read)', async () => {
    const count = await withWorkspace(null, (tx) => tx.projectNumberHighWater.count());
    expect(count).toBe(0);
  });

  it('no GUC set => cannot plant a counter row (WITH CHECK rejects, fail-closed write)', async () => {
    // Mirrors the §9 suite: even handing it a real workspace id, the missing GUC
    // (current_workspace_id() is NULL) rejects the write, not the id.
    await expect(
      withWorkspace(
        null,
        (tx) =>
          tx.$executeRaw`
          INSERT INTO "project_number_high_water" ("workspaceId", "year", "last")
          VALUES (${wsA}, ${year}, 1)`,
      ),
    ).rejects.toThrow(/row-level security/i);
  });
});
