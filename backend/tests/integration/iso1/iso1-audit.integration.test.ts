import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../../../src/prisma/prisma.service';
import {
  buildIso1App,
  createIso1Fixture,
  cleanupIso1Fixture,
  expectNoOther,
  Iso1Fixture,
  Iso1App,
  iso1Call,
  OTHER,
  RUNS,
  text,
} from './iso1.harness';

const suite = RUNS ? describe : describe.skip;

/**
 * Task ISO-1 — /audit cross-workspace fence.
 *
 * A signed-in MANAGER of workspace A reads the audit log (real HTTP, real
 * guard chain, real AuditService on the non-bypass application role). The B
 * workspace's audit rows are created as a separate workspace by a different
 * manager, so a read addressed at A must never return them — no matter which
 * of B's ids (project, user, resource) is used as the filter. `audit_logs` is
 * an RLS-scoped table, so this also proves the GUC fence on the read path.
 */
suite('ISO-1 /audit: workspace A cannot read workspace B audit rows', () => {
  let admin: PrismaClient;
  let prisma: PrismaService;
  let iso: Iso1App;
  let f: Iso1Fixture;
  const originalDatabaseUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    admin = new PrismaClient({ datasources: { db: { url: process.env.INVITATION_ADMIN_DATABASE_URL! } } });
    await admin.$connect();
    process.env.DATABASE_URL = process.env.INVITATION_APP_DATABASE_URL!;
    prisma = new PrismaService();
    await prisma.$connect();
    iso = await buildIso1App(prisma);
    f = await createIso1Fixture(admin);
  });

  afterAll(async () => {
    await iso?.app.close();
    if (f) await cleanupIso1Fixture(admin, f);
    await prisma?.$disconnect();
    await admin?.$disconnect();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  async function seedAuditRows() {
    // Idempotent: several probes below re-run the same seeding, so clean first.
    await admin.auditLog.deleteMany({ where: { workspaceId: { in: [f.wsA, f.wsB] } } });
    // A's own audit row: written by A's manager on A's project.
    const auditA = await admin.auditLog.create({
      data: {
        workspaceId: f.wsA,
        userId: f.managerA.id,
        action: 'CREATE',
        resource: 'Project',
        resourceId: f.projectA.id,
        projectId: f.projectA.id,
        details: { title: 'ISO-1 A project' },
      },
    });
    // B's audit rows: written by B's manager, on B's project, about B's user.
    const auditB = await admin.auditLog.create({
      data: {
        workspaceId: f.wsB,
        userId: f.managerB.id,
        action: 'CREATE',
        resource: 'Project',
        resourceId: f.projectB.id,
        projectId: f.projectB.id,
        details: { title: `${OTHER} B project` },
      },
    });
    const auditBUser = await admin.auditLog.create({
      data: {
        workspaceId: f.wsB,
        userId: f.managerB.id,
        action: 'DELETE',
        resource: 'Task',
        resourceId: f.taskB,
        projectId: f.projectB.id,
        details: { title: `${OTHER} B task` },
      },
    });
    return { auditA, auditB, auditBUser };
  }

  const auditBody = (res: { status: number; body: any }, path: string) => {
    expect([path, res.status]).toEqual([path, 200]);
    expectNoOther(res.body);
    return res.body;
  };

  it('GET /audit: A sees exactly A rows; B rows are invisible with every filter', async () => {
    // The audit rows carry NO explicit workspaceId filter in the Prisma where
    // clauses (audit.service.ts) — the only thing scoping them to A is the RLS
    // GUC set by runForUser. If this passes, the fence is doing real work.
    const { auditA } = await seedAuditRows();

    const all = auditBody(
      await iso1Call(iso.app, iso.jwt, f.managerA, f.wsA, 'get', '/audit?limit=100'),
      '/audit?limit=100',
    );
    expect(all.data.map((row: any) => row.id)).toEqual([auditA.id]);
    expect(all.meta.total).toBe(1);

    // Each B-side id, used as a filter, must return nothing — not 404, not the row.
    for (const query of [
      `projectId=${f.projectB.id}`,
      `userId=${f.managerB.id}`,
      `resource=Project&projectId=${f.projectB.id}`,
    ]) {
      const res = auditBody(
        await iso1Call(iso.app, iso.jwt, f.managerA, f.wsA, 'get', `/audit?limit=100&${query}`),
        `/audit?limit=100&${query}`,
      );
      expect(res.data).toEqual([]);
      expect(res.meta.total).toBe(0);
    }
  });

  it('GET /audit/project/:projectId: B project audit log is empty for A', async () => {
    await seedAuditRows();
    const res = auditBody(
      await iso1Call(
        iso.app,
        iso.jwt,
        f.managerA,
        f.wsA,
        'get',
        `/audit/project/${f.projectB.id}`,
      ),
      `/audit/project/${f.projectB.id}`,
    );
    expect(res).toEqual([]);

    const own = await iso1Call(
      iso.app,
      iso.jwt,
      f.managerA,
      f.wsA,
      'get',
      `/audit/project/${f.projectA.id}`,
    );
    expect(own.status).toBe(200);
    expect(own.body).toHaveLength(1);
    expectNoOther(own.body);
  });

  it('GET /audit/user/:userId: B user audit log is empty for A', async () => {
    await seedAuditRows();
    const res = auditBody(
      await iso1Call(
        iso.app,
        iso.jwt,
        f.managerA,
        f.wsA,
        'get',
        `/audit/user/${f.managerB.id}`,
      ),
      `/audit/user/${f.managerB.id}`,
    );
    expect(res).toEqual([]);

    const own = await iso1Call(
      iso.app,
      iso.jwt,
      f.managerA,
      f.wsA,
      'get',
      `/audit/user/${f.managerA.id}`,
    );
    expect(own.status).toBe(200);
    expect(own.body).toHaveLength(1);
    expectNoOther(own.body);
  });

  it('GET /audit/resource/:resource/:resourceId: B resource invisible to A', async () => {
    await seedAuditRows();
    const res = auditBody(
      await iso1Call(
        iso.app,
        iso.jwt,
        f.managerA,
        f.wsA,
        'get',
        `/audit/resource/Task/${f.taskB}`,
      ),
      `/audit/resource/Task/${f.taskB}`,
    );
    expect(res).toEqual([]);

    const own = await iso1Call(
      iso.app,
      iso.jwt,
      f.managerA,
      f.wsA,
      'get',
      `/audit/resource/Project/${f.projectA.id}`,
    );
    expect(own.status).toBe(200);
    expect(own.body).toHaveLength(1);
    expectNoOther(own.body);
  });

  it('GET /audit/stats/*: A stats never count B rows', async () => {
    await seedAuditRows();
    const byAction = auditBody(
      await iso1Call(iso.app, iso.jwt, f.managerA, f.wsA, 'get', '/audit/stats/action'),
      '/audit/stats/action',
    );
    // A's seed: one CREATE. B's rows (two CREATE + one DELETE) must not count.
    expect(byAction).toEqual({ CREATE: 1 });

    const byResource = auditBody(
      await iso1Call(iso.app, iso.jwt, f.managerA, f.wsA, 'get', '/audit/stats/resource'),
      '/audit/stats/resource',
    );
    expect(byResource).toEqual({ Project: 1 });
  });

  it('a stranger (no membership in A or B) gets 403, and B is untouched', async () => {
    await seedAuditRows();
    const stranger = await admin.user.create({
      data: {
        email: `stranger-${randomUUID()}@iso1.example.com`,
        username: `stranger-${randomUUID()}@iso1.example.com`,
        firstName: 'Synthetic',
        lastName: 'stranger',
        keycloakId: randomUUID(),
        role: 'ADMIN',
      },
    });
    f.userKeys.add(stranger.id);
    const res = await iso1Call(
      iso.app,
      iso.jwt,
      stranger,
      f.wsA,
      'get',
      '/audit?limit=100',
    );
    expect(res.status).toBe(403);
    expectNoOther(res.body);
  });

  it('RED-ON-BREAK: with RLS off on audit_logs, A sees B rows (sandbox-only)', async () => {
    if (process.env.ISO1_RED_PROOF !== '1') return;
    // Sandbox-only red proof. Arm: `ALTER TABLE audit_logs NO FORCE ROW
    // LEVEL SECURITY` (run as the superuser before this suite). With RLS
    // off, the audit read path (findAll in audit.service.ts) has no
    // workspaceId predicate of its own — the RLS GUC is the ONLY thing
    // scoping rows — so A's GET /audit returns B's rows as well. On the
    // UNBROKEN schema (RLS ON + FORCE) the same read returns only A's row.
    // The red assertion is the leak itself: B's OTHER-marked row is in
    // A's response. NOTE: this red proof is only observable when the
    // connection is NOT the table owner (the project_ops_app_iso1_noforce
    // role); a superuser connection always sees all rows regardless of
    // the NO FORCE setting, which is why the arm must include a
    // non-owner NOBYPASSRLS role with full grants.
    await seedAuditRows();
    const all = await iso1Call(
      iso.app,
      iso.jwt,
      f.managerA,
      f.wsA,
      'get',
      '/audit?limit=100',
    );
    expect(all.status).toBe(200);
    const serialized = text(all.body);
    expect(serialized).toContain(OTHER);
  });

  it('audit rows in both workspaces are intact after every refusal', async () => {
    const rowsA = await admin.auditLog.count({ where: { workspaceId: f.wsA } });
    const rowsB = await admin.auditLog.count({ where: { workspaceId: f.wsB } });
    expect(rowsA).toBeGreaterThan(0);
    expect(rowsB).toBe(2);
    const serialized = text(
      await admin.auditLog.findMany({ where: { workspaceId: f.wsB } }),
    );
    expect(serialized).toContain(OTHER);
  });
});
