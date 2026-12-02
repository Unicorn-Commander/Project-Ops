import { randomUUID } from 'crypto';
import { PrismaClient, UserRole, WorkspaceRole } from '@prisma/client';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { buildIso1App, createIso1Fixture, Iso1App, OTHER, RUNS, text } from '../iso1/iso1.harness';
import {
  buildIso2App,
  createIso2Fixture,
  cleanupIso2Fixture,
  iso2Call,
  Iso2App,
  Iso2Fixture,
} from './iso2.harness';

const suite = RUNS ? describe : describe.skip;

/**
 * Task ISO-2 — billing drafts, invoice-status sync, MCP update_billing_fields.
 *
 * A signed-in MANAGER of workspace A addresses the billing doors at A (real
 * HTTP, real guard chain, real BillableRollupService on the non-bypass
 * application role) against objects that exist ONLY in workspace B: a draft
 * for a B project, a sync that would mirror onto a B project, and the MCP
 * tool pointed at B projects. B must be refused and not a single B row may
 * change. The suite runs on PostgreSQL as the app role, so the RLS GUC — not
 * an app-layer check — is what the test exercises.
 */
suite('ISO-2 billing: workspace A cannot touch workspace B billing objects', () => {
  let admin: PrismaClient;
  let prisma: PrismaService;
  let iso: Iso1App;
  let iso2: Iso2App;
  let fx: Iso2Fixture;
  let beforeB: {
    entry: any;
    billedEntry: any;
    project: any;
    entries: any[];
    billedCount: number;
  };
  const originalDatabaseUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    admin = new PrismaClient({
      datasources: { db: { url: process.env.INVITATION_ADMIN_DATABASE_URL! } },
    });
    await admin.$connect();
    process.env.DATABASE_URL = process.env.INVITATION_APP_DATABASE_URL!;
    prisma = new PrismaService();
    await prisma.$connect();
    iso = await buildIso1App(prisma);
    iso2 = await buildIso2App(prisma, iso);
    fx = await createIso2Fixture(admin, await createIso1Fixture(admin));
    beforeB = {
      entry: await admin.timeEntry.findUnique({ where: { id: fx.entryB.id } }),
      billedEntry: await admin.timeEntry.findUnique({ where: { id: fx.billedEntryB.id } }),
      project: await admin.project.findUnique({ where: { id: fx.f.projectB.id } }),
      entries: await admin.timeEntry.findMany({
        where: { workspaceId: fx.f.wsB },
        orderBy: { id: 'asc' },
      }),
      billedCount: await admin.timeEntry.count({ where: { workspaceId: fx.f.wsB, billed: true } }),
    };
  });

  afterAll(async () => {
    await iso2?.app.close();
    await iso?.app.close();
    if (fx) await cleanupIso2Fixture(admin, fx);
    await prisma?.$disconnect();
    await admin?.$disconnect();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  it('POST /billing/drafts: a draft for a B project is refused and B stays unbilled', async () => {
    const res = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/billing/drafts', {
      projectId: fx.f.projectB.id,
    });
    // RLS: A's read phase sees no B entries and no B fee projects, so the
    // scope matches nothing (billable-rollup.service.ts:138).
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(
      'No approved, billable, unbilled time and no uninvoiced flat fee match this scope',
    );
    expectNoOther(res.body);
    // No draft may have billed B's entry or minted any B-side row.
    expect(await admin.timeEntry.count({ where: { workspaceId: fx.f.wsB, billed: true } })).toBe(
      beforeB.billedCount,
    );
    expect(await admin.timeEntry.findUnique({ where: { id: fx.entryB.id } })).toEqual(
      beforeB.entry,
    );
    // Positive control: A's own draft succeeds through the same door.
    const own = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/billing/drafts', {
      projectId: fx.f.projectA.id,
    });
    // DRAFT_ONLY: the fixture AO port is not live, so the door stores the
    // rendered PDF preview and returns the stable DISABLED reason
    // (billable-rollup.service.ts:304-317).
    expect(own.status).toBe(201);
    expect(own.body.status).toBe('DRAFT_ONLY');
    expect(own.body.reason).toBe('DISABLED');
    // The fixture AO port is not live (isLive() === false), so the rollup
    // never calls createInvoiceFromDraft and falls through to the DEFAULT
    // DRAFT_ONLY message (billable-rollup.service.ts:306-308).
    expect(own.body.message).toBe(
      'Live Accounting-Ops invoicing is off. Connect Accounting-Ops to invoice.',
    );
    expectNoOther(own.body);
  });

  it('POST /billing/drafts with a B contact id: 404, no cross-workspace contact leak', async () => {
    const res = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/billing/drafts', {
      clientId: fx.contactB.id,
    });
    // PO-IDOR-B: a foreign clientId must 404 (billable-rollup.service.ts:572).
    expect(res.status).toBe(404);
    expect(res.body.message).toBe(`Client contact with ID ${fx.contactB.id} not found`);
    expectNoOther(res.body);
  });

  it('POST /billing/sync-invoice-status: B invoice refs invisible to A; B project untouched', async () => {
    const ao = iso2.ao as any;
    ao.getInvoice.mockImplementation(async (id: string) => ({
      id,
      status: 'paid',
      total: '100',
      balanceDue: '0',
    }));
    const res = await iso2Call(
      iso2,
      fx.f.managerA,
      fx.f.wsA,
      'post',
      '/billing/sync-invoice-status',
    );
    expect(res.status).toBe(201);
    // A has one billed entry (invoiceRef ao-inv-A-1) — the sync must cover
    // exactly that one ref, never B's ao-inv-B-1.
    expect(res.body.synced).toBe(1);
    const seen = ao.getInvoice.mock.calls.map((c: unknown[]) => c[0]);
    expect(seen).toEqual(['ao-inv-A-1']);
    expect(await admin.project.findUnique({ where: { id: fx.f.projectB.id } })).toEqual(
      beforeB.project,
    );
    ao.getInvoice.mockReset();
    ao.getInvoice.mockImplementation(async () => null);
  });

  it('MCP update_billing_fields: B project is not found for A; A project is editable', async () => {
    await expect(
      iso2.iso.toolsFor(fx.f.wsA).updateBillingFields(fx.f.managerA, {
        id: fx.f.projectB.id,
        invoiceNumber: 'ao-inv-B-1',
      }),
    ).rejects.toThrow('Project not found or no access');
    expect(await admin.project.findUnique({ where: { id: fx.f.projectB.id } })).toEqual(
      beforeB.project,
    );
    const updated: any = await iso2.iso.toolsFor(fx.f.wsA).updateBillingFields(fx.f.managerA, {
      id: fx.f.projectA.id,
      billingNotes: 'A project re-annotated',
    });
    expect(updated.id).toBe(fx.f.projectA.id);
    expectNoOther(updated);
  });

  it('stuck claims: A lists and resolves only its own claims; B claim is invisible and untouched', async () => {
    const old = new Date(Date.now() - 60 * 60 * 1000);
    const start = new Date('2026-10-05T09:00:00Z');
    const mk = (ws: string, userId: string, projectId: string, ref: string) =>
      admin.timeEntry.create({
        data: {
          workspaceId: ws,
          userId,
          projectId,
          description: 'stuck claim',
          startedAt: start,
          endedAt: new Date(start.getTime() + 3600000),
          durationSeconds: 3600,
          approvalStatus: 'APPROVED',
          billed: true,
          invoiceRef: ref,
          updatedAt: old,
        },
      });
    // NOTE: fx.f.managerA is a GLOBAL ADMIN (and workspace MANAGER), so it passes the
    // ADMIN-only guard. The STAFF-global case below covers the refusal.
    const claimA = await mk(fx.f.wsA, fx.f.managerA.id, fx.f.projectA.id, 'claim:iso2-a');
    const claimB = await mk(fx.f.wsB, fx.f.managerB.id, fx.f.projectB.id, 'claim:iso2-b');
    try {
      const list = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'get', '/billing/stuck-claims');
      expect(list.status).toBe(200);
      const refs = list.body.claims.map((c: any) => c.claimRef);
      expect(refs).toContain('claim:iso2-a');
      expect(refs).not.toContain('claim:iso2-b');
      expectNoOther(list.body);

      // A cannot resolve B's claim token: nothing matches in A -> 409, B row unchanged.
      const cross = await iso2Call(
        iso2,
        fx.f.managerA,
        fx.f.wsA,
        'post',
        '/billing/stuck-claims/resolve',
        { claimRef: 'claim:iso2-b', action: 'release' },
      );
      expect(cross.status).toBe(409);
      expect(await admin.timeEntry.findUnique({ where: { id: claimB.id } })).toEqual(claimB);

      const own = await iso2Call(
        iso2,
        fx.f.managerA,
        fx.f.wsA,
        'post',
        '/billing/stuck-claims/resolve',
        { claimRef: 'claim:iso2-a', action: 'release' },
      );
      expect(own.status).toBe(201);
      expect(own.body.entryCount).toBe(1);
      const released = await admin.timeEntry.findUnique({ where: { id: claimA.id } });
      expect(released).toMatchObject({ billed: false, invoiceRef: null });
    } finally {
      await admin.timeEntry.deleteMany({ where: { id: { in: [claimA.id, claimB.id] } } });
    }
  });

  it('stuck claims: a STAFF-global user who is MANAGER in the workspace is refused (403) on both routes', async () => {
    const address = `staff-mgr-${randomUUID()}@iso1.example.com`;
    const staffMgr = await admin.user.create({
      data: {
        email: address,
        username: address,
        firstName: 'Synthetic',
        lastName: 'staff-mgr',
        keycloakId: randomUUID(),
        role: UserRole.STAFF,
      },
    });
    fx.f.userKeys.add(staffMgr.id);
    await admin.membership.create({
      data: {
        userKey: staffMgr.keycloakId!,
        workspaceId: fx.f.wsA,
        role: WorkspaceRole.MANAGER,
        status: 'ACTIVE',
      },
    });
    const list = await iso2Call(iso2, staffMgr, fx.f.wsA, 'get', '/billing/stuck-claims');
    expect(list.status).toBe(403);
    const resolve = await iso2Call(
      iso2,
      staffMgr,
      fx.f.wsA,
      'post',
      '/billing/stuck-claims/resolve',
      { claimRef: 'claim:iso2-a', action: 'release' },
    );
    expect(resolve.status).toBe(403);
  });

  it('workspace B rows are byte-identical after every refusal', async () => {
    expect(await admin.timeEntry.findUnique({ where: { id: fx.entryB.id } })).toEqual(
      beforeB.entry,
    );
    expect(await admin.timeEntry.findUnique({ where: { id: fx.billedEntryB.id } })).toEqual(
      beforeB.billedEntry,
    );
    expect(await admin.project.findUnique({ where: { id: fx.f.projectB.id } })).toEqual(
      beforeB.project,
    );
    // Full-row compare of every B time entry against the beforeAll snapshot.
    const bEntries = await admin.timeEntry.findMany({
      where: { workspaceId: fx.f.wsB },
      orderBy: { id: 'asc' },
    });
    expect(bEntries).toEqual(beforeB.entries);
  });
});

function expectNoOther(body: unknown): void {
  expect(text(body)).not.toContain(OTHER);
}
