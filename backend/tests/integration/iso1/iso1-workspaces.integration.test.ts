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
 * Task ISO-1 — /workspaces/:id cross-workspace fence.
 *
 * A signed-in MANAGER of workspace A addresses the member-management routes
 * at workspace B (path param B, real HTTP, real guard chain, real
 * WorkspacesService on the non-bypass application role). The guard must 403
 * before the handler runs, so nothing in B is listed, renamed, invited,
 * role-changed, paused, or removed.
 */
suite('ISO-1 /workspaces/:id: workspace A cannot manage workspace B', () => {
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

  it('GET /workspaces/:id/members: A cannot list B roster, can list A roster', async () => {
    // Every refusal below is a 403 from WorkspaceMembershipGuard (no DB RLS
    // involved: members are global). A 404 would mean the guard was bypassed.
    const res = await iso1Call(
      iso.app,
      iso.jwt,
      f.managerA,
      f.wsB,
      'get',
      `/workspaces/${f.wsB}/members`,
    );
    expect(res.status).toBe(403);
    expectNoOther(res.body);

    const own = await iso1Call(
      iso.app,
      iso.jwt,
      f.managerA,
      f.wsA,
      'get',
      `/workspaces/${f.wsA}/members`,
    );
    expect(own.status).toBe(200);
    expectNoOther(own.body);
  });

  it('RED-ON-BREAK: with the guard bypassed, A can rename B (sandbox-only)', async () => {
    if (process.env.ISO1_RED_PROOF !== '1') return;
    // Sandbox-only red proof. Arm (required):
    //   src/common/workspace/membership.service.ts resolveAndAuthorize:
    //   add `|| requestedWorkspaceId === '__ISO1_BREAK__'` to the
    //   membership gate and return the sentinel workspace id for it
    //   (the guard is then BYPASSED for that id).
    // With the arm, a PATCH addressed at X-Workspace-Id: __ISO1_BREAK__
    // skips the membership check, the guard stamps req.workspaceId to the
    // sentinel, and the rename lands on B (the path param) — a cross-
    // workspace write leak. On the UNBROKEN source the same call 403s
    // ('Not a member of the requested workspace.') and B is unchanged.
    const res = await iso1Call(
      iso.app,
      iso.jwt,
      f.managerA,
      '__ISO1_BREAK__',
      'patch',
      `/workspaces/${f.wsB}`,
      { displayName: 'renamed by A' },
    );
    expect(res.status).toBe(403);
    expect((await admin.workspace.findUnique({ where: { id: f.wsB } }))!.displayName).not.toBe(
      'renamed by A',
    );
  });

  it('PATCH /workspaces/:id: A cannot rename B', async () => {
    const before = (await admin.workspace.findUnique({ where: { id: f.wsB } }))!.displayName;
    const res = await iso1Call(
      iso.app,
      iso.jwt,
      f.managerA,
      f.wsB,
      'patch',
      `/workspaces/${f.wsB}`,
      { displayName: 'renamed by A' },
    );
    expect(res.status).toBe(403);
    expectNoOther(res.body);
    expect((await admin.workspace.findUnique({ where: { id: f.wsB } }))!.displayName).toBe(before);
  });

  it('POST /workspaces/:id/members: A cannot invite into B', async () => {
    const before = await admin.membership.count({ where: { workspaceId: f.wsB } });
    const res = await iso1Call(
      iso.app,
      iso.jwt,
      f.managerA,
      f.wsB,
      'post',
      `/workspaces/${f.wsB}/members`,
      { email: `iso1-${Date.now()}@iso1.example.com`, role: 'MEMBER' },
    );
    expect(res.status).toBe(403);
    expectNoOther(res.body);
    expect(await admin.membership.count({ where: { workspaceId: f.wsB } })).toBe(before);
  });

  it('PATCH /workspaces/:id/members/:userKey: A cannot change a B member role', async () => {
    const memberB = await admin.membership.findFirst({ where: { workspaceId: f.wsB } });
    expect(memberB).not.toBeNull();
    const before = await admin.membership.findUnique({
      where: { userKey_workspaceId: { userKey: memberB!.userKey, workspaceId: f.wsB } },
    });
    const res = await iso1Call(
      iso.app,
      iso.jwt,
      f.managerA,
      f.wsB,
      'patch',
      `/workspaces/${f.wsB}/members/${memberB!.userKey}`,
      { role: 'VIEWER' },
    );
    expect(res.status).toBe(403);
    expectNoOther(res.body);
    const after = await admin.membership.findUnique({
      where: { userKey_workspaceId: { userKey: memberB!.userKey, workspaceId: f.wsB } },
    });
    expect(after).toEqual(before);
  });

  it('POST pause/resume: A cannot pause or resume a B member', async () => {
    const memberB = await admin.membership.findFirst({ where: { workspaceId: f.wsB } });
    expect(memberB).not.toBeNull();
    for (const action of ['pause', 'resume']) {
      const res = await iso1Call(
        iso.app,
        iso.jwt,
        f.managerA,
        f.wsB,
        'post',
        `/workspaces/${f.wsB}/members/${memberB!.userKey}/${action}`,
      );
      expect(res.status).toBe(403);
      expectNoOther(res.body);
    }
    const after = await admin.membership.findUnique({
      where: { userKey_workspaceId: { userKey: memberB!.userKey, workspaceId: f.wsB } },
    });
    expect(after).toMatchObject({ status: 'ACTIVE' });
  });

  it('DELETE /workspaces/:id/members/:userKey: A cannot remove a B member', async () => {
    const memberB = await admin.membership.findFirst({ where: { workspaceId: f.wsB } });
    expect(memberB).not.toBeNull();
    const res = await iso1Call(
      iso.app,
      iso.jwt,
      f.managerA,
      f.wsB,
      'delete',
      `/workspaces/${f.wsB}/members/${memberB!.userKey}`,
    );
    expect(res.status).toBe(403);
    expectNoOther(res.body);
    expect(
      await admin.membership.findUnique({
        where: { userKey_workspaceId: { userKey: memberB!.userKey, workspaceId: f.wsB } },
      }),
    ).not.toBeNull();
  });

  it('A can still manage its own workspace (guard is not over-broad)', async () => {
    const roster = await iso1Call(
      iso.app,
      iso.jwt,
      f.managerA,
      f.wsA,
      'get',
      `/workspaces/${f.wsA}/members`,
    );
    expect(roster.status).toBe(200);
    expectNoOther(roster.body);
  });

  it('workspace B rows are intact after every refusal', async () => {
    expect(
      (await admin.workspace.findUnique({ where: { id: f.wsB } }))!.displayName,
    ).not.toBe('renamed by A');
    expect(await admin.membership.count({ where: { workspaceId: f.wsB } })).toBe(1);
    const serialized = text(await admin.membership.findMany({ where: { workspaceId: f.wsB } }));
    expect(serialized).not.toContain('renamed');
  });
});
