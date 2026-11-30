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
 * Task ISO-2 — organizations and automation rules.
 *
 * A signed-in MANAGER of workspace A addresses the organization and automation
 * doors at A (real HTTP, real guard chain, real OrganizationsService /
 * AutomationsService on the non-bypass application role) against B objects:
 * GET/PATCH a B org, DELETE a B org (admin door), GET/PATCH/DELETE a B rule,
 * and POST /organizations naming a B parent. B must be refused and not a
 * single B row may change. A's own org/rule round-trips are the positive
 * controls.
 */
suite('ISO-2 orgs & automations: workspace A cannot touch workspace B orgs or rules', () => {
  let admin: PrismaClient;
  let prisma: PrismaService;
  let iso: Iso1App;
  let iso2: Iso2App;
  let fx: Iso2Fixture;
  let beforeB: { org: any; rule: any };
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
      org: await admin.organization.findUnique({ where: { id: fx.orgB.id } }),
      rule: await admin.automationRule.findUnique({ where: { id: fx.ruleB.id } }),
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

  it('GET /organizations/:id: a B org is not found for A', async () => {
    const res = await iso2Call(
      iso2,
      fx.f.managerA,
      fx.f.wsA,
      'get',
      `/organizations/${fx.orgB.id}`,
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expectNoOther(res.body);
  });

  it('PATCH /organizations/:id: a B org is not editable from A', async () => {
    const res = await iso2Call(
      iso2,
      fx.f.managerA,
      fx.f.wsA,
      'patch',
      `/organizations/${fx.orgB.id}`,
      { name: 'renamed by A' },
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expectNoOther(res.body);
    expect(await admin.organization.findUnique({ where: { id: fx.orgB.id } })).toEqual(beforeB.org);
  });

  it('DELETE /organizations/:id: a B org cannot be deleted from A (admin door)', async () => {
    const res = await iso2Call(
      iso2,
      fx.f.managerA,
      fx.f.wsA,
      'delete',
      `/organizations/${fx.orgB.id}`,
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expectNoOther(res.body);
    expect(await admin.organization.findUnique({ where: { id: fx.orgB.id } })).toEqual(beforeB.org);
  });

  it('POST /organizations naming a B parent: refused; no child minted in B', async () => {
    const res = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/organizations', {
      name: 'A child of B org',
      type: 'DEPARTMENT',
      parentId: fx.orgB.id,
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expectNoOther(res.body);
    expect(
      await admin.organization.findMany({
        where: { workspaceId: fx.f.wsB, name: 'A child of B org' },
      }),
    ).toHaveLength(0);
  });

  it('GET/PATCH/DELETE /automations/:id: a B rule is invisible to A', async () => {
    const got = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'get', `/automations/${fx.ruleB.id}`);
    expect(got.status).toBeGreaterThanOrEqual(400);
    expectNoOther(got.body);

    const patched = await iso2Call(
      iso2,
      fx.f.managerA,
      fx.f.wsA,
      'patch',
      `/automations/${fx.ruleB.id}`,
      { name: 'renamed by A' },
    );
    expect(patched.status).toBeGreaterThanOrEqual(400);
    expectNoOther(patched.body);

    const deleted = await iso2Call(
      iso2,
      fx.f.managerA,
      fx.f.wsA,
      'delete',
      `/automations/${fx.ruleB.id}`,
    );
    expect(deleted.status).toBeGreaterThanOrEqual(400);
    expectNoOther(deleted.body);
    expect(await admin.automationRule.findUnique({ where: { id: fx.ruleB.id } })).toEqual(
      beforeB.rule,
    );
  });

  it('POST /automations: A creates its own rule; B rule count unchanged', async () => {
    const res = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/automations', {
      name: 'ISO-2 A fresh rule',
      enabled: true,
      trigger: 'TASK_STATUS_CHANGED',
      conditions: [],
      actions: [{ type: 'set_status', params: { status: 'IN_PROGRESS' } }],
    });
    expect(res.status).toBe(201);
    expectNoOther(res.body);
    const bRules = await admin.automationRule.findMany({ where: { workspaceId: fx.f.wsB } });
    expect(bRules).toHaveLength(1);
    expect(bRules[0].id).toBe(fx.ruleB.id);
  });

  it('GET /organizations lists only A orgs; B org name never appears', async () => {
    const res = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'get', '/organizations?limit=100');
    expect(res.status).toBe(200);
    expectNoOther(res.body);
  });

  it('workspace B rows are byte-identical after every refusal', async () => {
    expect(await admin.organization.findUnique({ where: { id: fx.orgB.id } })).toEqual(beforeB.org);
    expect(await admin.automationRule.findUnique({ where: { id: fx.ruleB.id } })).toEqual(
      beforeB.rule,
    );
  });
});

function expectNoOther(body: unknown): void {
  expect(text(body)).not.toContain(OTHER);
}
