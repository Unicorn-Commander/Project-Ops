import { PrismaClient } from '@prisma/client';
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
 * Task ISO-2 — billing rate CRUD.
 *
 * A signed-in MANAGER of workspace A addresses the billing-rate doors at A
 * (real HTTP, real guard chain, real BillingRateService on the non-bypass
 * application role) against B objects: PATCH/DELETE a B rate, and POST naming
 * a B project. B must be refused and not a single B row may change. A's own
 * rate round-trip is the positive control.
 */
suite('ISO-2 billing rates: workspace A cannot edit, delete, or scope rates onto B', () => {
  let admin: PrismaClient;
  let prisma: PrismaService;
  let iso: Iso1App;
  let iso2: Iso2App;
  let fx: Iso2Fixture;
  let beforeB: { rate: any };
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
    beforeB = { rate: await admin.billingRate.findUnique({ where: { id: fx.rateB.id } }) };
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

  it('PATCH /billing-rates/:id: a B rate is not editable from A', async () => {
    const res = await iso2Call(
      iso2,
      fx.f.managerA,
      fx.f.wsA,
      'patch',
      `/billing-rates/${fx.rateB.id}`,
      { billRate: 999 },
    );
    // RLS: findFirst({ id, workspaceId }) sees nothing in A
    // (billing-rate.service.ts:120).
    expect(res.status).toBe(404);
    expect(res.body.message).toBe(`Billing rate ${fx.rateB.id} not found`);
    expectNoOther(res.body);
    expect(await admin.billingRate.findUnique({ where: { id: fx.rateB.id } })).toEqual(
      beforeB.rate,
    );
  });

  it('DELETE /billing-rates/:id: a B rate cannot be deleted from A', async () => {
    const res = await iso2Call(
      iso2,
      fx.f.managerA,
      fx.f.wsA,
      'delete',
      `/billing-rates/${fx.rateB.id}`,
    );
    expect(res.status).toBe(404);
    expect(res.body.message).toBe(`Billing rate ${fx.rateB.id} not found`);
    expectNoOther(res.body);
    expect(await admin.billingRate.findUnique({ where: { id: fx.rateB.id } })).toEqual(
      beforeB.rate,
    );
  });

  it('POST /billing-rates naming a B project: refused; no row minted in B', async () => {
    const res = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/billing-rates', {
      scopeType: 'PROJECT',
      projectId: fx.f.projectB.id,
      billRate: 120,
    });
    // PO-IDOR-B: the PROJECT scope id must name a row of A
    // (billing-rate.service.ts:88).
    expect(res.status).toBe(404);
    expect(res.body.message).toBe(`Billing rate scope project ${fx.f.projectB.id} not found`);
    expectNoOther(res.body);
    expect(
      await admin.billingRate.findFirst({
        where: { workspaceId: fx.f.wsB, projectId: fx.f.projectB.id, billRate: '120' },
      }),
    ).toBeNull();

    // Positive control: scoping a rate onto A's project succeeds.
    const own = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/billing-rates', {
      scopeType: 'PROJECT',
      projectId: fx.f.projectA.id,
      billRate: 110,
    });
    expect(own.status).toBe(201);
    expectNoOther(own.body);
  });

  it('PATCH/DELETE on A: manager may edit and delete their own rate', async () => {
    const own = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/billing-rates', {
      scopeType: 'PROJECT',
      projectId: fx.f.projectA.id,
      billRate: 100,
    });
    expect(own.status).toBe(201);
    const id = own.body.id as string;
    const patched = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'patch', `/billing-rates/${id}`, {
      billRate: 105,
    });
    expect(patched.status).toBe(200);
    expect(patched.body.billRate).toBe(105);
    const deleted = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'delete', `/billing-rates/${id}`);
    expect(deleted.status).toBe(200);
    expect(await admin.billingRate.findUnique({ where: { id } })).toBeNull();
  });

  it('workspace B rows are byte-identical after every refusal', async () => {
    // Full-row compare against the beforeAll snapshot (P2): not just the
    // count or the id.
    const bRates = await admin.billingRate.findMany({
      where: { workspaceId: fx.f.wsB },
      orderBy: { id: 'asc' },
    });
    expect(bRates).toHaveLength(1);
    expect(bRates[0]).toEqual(beforeB.rate);
  });
});

function expectNoOther(body: unknown): void {
  expect(text(body)).not.toContain(OTHER);
}
