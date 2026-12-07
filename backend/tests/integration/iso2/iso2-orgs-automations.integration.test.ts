import { PrismaClient } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { WorkspaceContextService } from '../../../src/common/workspace/workspace-context.service';
import { OrganizationsService } from '../../../src/organizations/organizations.service';
import { AutomationsService } from '../../../src/automations/automations.service';
import { AutomationContext } from '../../../src/automations/automation-context';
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
  let ownerPrisma: PrismaService;
  let ownerOrganizations: OrganizationsService;
  let appOrganizations: OrganizationsService;
  let ownerAutomations: AutomationsService;
  let appAutomations: AutomationsService;
  let originalContactOrganizations:
    { contactA: string | null; contactB: string | null } | undefined;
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
    const ownerConfig = new ConfigService({ PROJECT_OPS_TENANCY_ENABLED: 'true' });
    const appDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = process.env.INVITATION_ADMIN_DATABASE_URL;
    ownerPrisma = new PrismaService();
    await ownerPrisma.$connect();
    process.env.DATABASE_URL = appDatabaseUrl;
    const ownerMembership = new MembershipService(ownerPrisma, ownerConfig);
    const ownerWorkspace = new WorkspaceContextService(ownerConfig, ownerPrisma, ownerMembership);
    ownerOrganizations = new OrganizationsService(ownerPrisma, ownerWorkspace);
    ownerAutomations = new AutomationsService(
      ownerWorkspace,
      ownerConfig,
      {} as any,
      {} as any,
      new AutomationContext(),
    );
    appOrganizations = iso2.app.get(OrganizationsService);
    appAutomations = iso2.app.get(AutomationsService);
    await admin.organization.update({
      where: { id: fx.orgB.id },
      data: { portalAccessEnabled: true },
    });
    beforeB = {
      org: await admin.organization.findUnique({ where: { id: fx.orgB.id } }),
      rule: await admin.automationRule.findUnique({ where: { id: fx.ruleB.id } }),
    };
    const [contactA, contactB] = await Promise.all([
      admin.contact.findUnique({ where: { id: fx.contactA.id }, select: { organizationId: true } }),
      admin.contact.findUnique({ where: { id: fx.contactB.id }, select: { organizationId: true } }),
    ]);
    originalContactOrganizations = {
      contactA: contactA?.organizationId ?? null,
      contactB: contactB?.organizationId ?? null,
    };
  });

  afterEach(async () => {
    if (!fx || !originalContactOrganizations) return;
    await Promise.all([
      admin.contact.update({
        where: { id: fx.contactA.id },
        data: { organizationId: originalContactOrganizations.contactA },
      }),
      admin.contact.update({
        where: { id: fx.contactB.id },
        data: { organizationId: originalContactOrganizations.contactB },
      }),
    ]);
  });

  afterAll(async () => {
    await iso2?.app.close();
    await iso?.app.close();
    if (fx) await cleanupIso2Fixture(admin, fx);
    await prisma?.$disconnect();
    await ownerPrisma?.$disconnect();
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
    // RLS: the org is only visible inside B (organizations.service.ts:263-271).
    expect(res.status).toBe(404);
    expect(res.body.message).toBe(`Organization with ID ${fx.orgB.id} not found`);
    expectNoOther(res.body);
  });

  it('GET /organizations/:id: A reads its own org through the same door', async () => {
    const res = await iso2Call(
      iso2,
      fx.f.managerA,
      fx.f.wsA,
      'get',
      `/organizations/${fx.orgA.id}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(fx.orgA.id);
    expect(res.body.name).toBe('ISO-2 A org');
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
    // RLS: the P2025 (record-not-visible) update maps to 404
    // (organizations.service.ts:325-331).
    expect(res.status).toBe(404);
    expect(res.body.message).toBe(`Organization with ID ${fx.orgB.id} not found`);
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
    expect(res.status).toBe(404);
    expect(res.body.message).toBe(`Organization with ID ${fx.orgB.id} not found`);
    expectNoOther(res.body);
    expect(await admin.organization.findUnique({ where: { id: fx.orgB.id } })).toEqual(beforeB.org);
  });

  it('POST /organizations naming a B parent: refused; no child minted in B', async () => {
    const res = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/organizations', {
      name: 'A child of B org',
      type: 'BUSINESS',
      parentOrgId: fx.orgB.id,
    });
    // PO-IDOR-B: a foreign parent org must 404 (organizations.service.ts:77).
    // G6: the test app mirrors main.ts's ValidationPipe (whitelist +
    // forbidNonWhitelisted), so the body must name the field the DTO
    // actually reads (parentOrgId, create-organization.dto.ts:19). A foreign
    // parent org must 404 (organizations.service.ts:77).
    expect(res.status).toBe(404);
    expect(res.body.message).toBe(`Parent organization with ID ${fx.orgB.id} not found`);
    expectNoOther(res.body);
    expect(
      await admin.organization.findMany({
        where: { workspaceId: fx.f.wsB, name: 'A child of B org' },
      }),
    ).toHaveLength(0);
  });

  it('GET/PATCH/DELETE /automations/:id: a B rule is invisible to A', async () => {
    // RLS: the rule is only found inside B (automations.service.ts:77/123/148).
    const got = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'get', `/automations/${fx.ruleB.id}`);
    expect(got.status).toBe(404);
    expect(got.body.message).toBe(`Automation rule ${fx.ruleB.id} not found`);
    expectNoOther(got.body);

    const patched = await iso2Call(
      iso2,
      fx.f.managerA,
      fx.f.wsA,
      'patch',
      `/automations/${fx.ruleB.id}`,
      { name: 'renamed by A' },
    );
    expect(patched.status).toBe(404);
    expect(patched.body.message).toBe(`Automation rule ${fx.ruleB.id} not found`);
    expectNoOther(patched.body);

    const deleted = await iso2Call(
      iso2,
      fx.f.managerA,
      fx.f.wsA,
      'delete',
      `/automations/${fx.ruleB.id}`,
    );
    expect(deleted.status).toBe(404);
    expect(deleted.body.message).toBe(`Automation rule ${fx.ruleB.id} not found`);
    expectNoOther(deleted.body);
    expect(await admin.automationRule.findUnique({ where: { id: fx.ruleB.id } })).toEqual(
      beforeB.rule,
    );
  });

  it('POST /automations: A creates its own rule; B rows unchanged', async () => {
    const res = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/automations', {
      name: 'ISO-2 A fresh rule',
      enabled: true,
      trigger: 'TASK_STATUS_CHANGED',
      conditions: [],
      actions: [{ type: 'set_status', params: { status: 'IN_PROGRESS' } }],
    });
    expect(res.status).toBe(201);
    expectNoOther(res.body);
    // Full-row compare of the B rule against the beforeAll snapshot (P2).
    const bRules = await admin.automationRule.findMany({
      where: { workspaceId: fx.f.wsB },
      orderBy: { id: 'asc' },
    });
    expect(bRules).toHaveLength(1);
    expect(bRules[0]).toEqual(beforeB.rule);
  });

  it('PATCH/DELETE on A: A may edit and delete its own rule', async () => {
    const own = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/automations', {
      name: 'ISO-2 A scratch rule',
      enabled: true,
      trigger: 'TASK_STATUS_CHANGED',
      conditions: [],
      actions: [{ type: 'set_status', params: { status: 'IN_PROGRESS' } }],
    });
    expect(own.status).toBe(201);
    const id = own.body.id as string;
    const patched = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'patch', `/automations/${id}`, {
      name: 'ISO-2 A scratch rule edited',
    });
    expect(patched.status).toBe(200);
    expect(patched.body.name).toBe('ISO-2 A scratch rule edited');
    const deleted = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'delete', `/automations/${id}`);
    expect(deleted.status).toBe(200);
    expect(await admin.automationRule.findUnique({ where: { id } })).toBeNull();
  });

  it('PATCH/DELETE on A: A may edit and soft-delete its own org', async () => {
    const own = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/organizations', {
      name: 'ISO-2 A scratch org',
      type: 'BUSINESS',
    });
    expect(own.status).toBe(201);
    const id = own.body.id as string;
    const patched = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'patch', `/organizations/${id}`, {
      name: 'ISO-2 A scratch org edited',
    });
    expect(patched.status).toBe(200);
    expect(patched.body.name).toBe('ISO-2 A scratch org edited');
    const deleted = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'delete', `/organizations/${id}`);
    expect(deleted.status).toBe(200);
    expect(await admin.organization.findUnique({ where: { id } })).toMatchObject({
      isActive: false,
    });
  });

  it('GET /automations/:id: A reads its own rule through the same door', async () => {
    const res = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'get', `/automations/${fx.ruleA.id}`);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(fx.ruleA.id);
    expect(res.body.name).toBe('ISO-2 A rule');
    expect(res.body.enabled).toBe(true);
    expectNoOther(res.body);
  });

  it('GET /organizations lists only A orgs; B org name never appears', async () => {
    const res = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'get', '/organizations?limit=100');
    expect(res.status).toBe(200);
    expectNoOther(res.body);
  });

  it('PO-RLSONLY-1a: organization list is workspace-scoped for owner and app roles', async () => {
    const aOrgs = await admin.organization.findMany({
      where: { workspaceId: fx.f.wsA },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    const [owner, app] = await Promise.all([
      ownerOrganizations.findAll(fx.f.wsA, fx.f.managerA, { take: 100 }),
      appOrganizations.findAll(fx.f.wsA, fx.f.managerA, { take: 100 }),
    ]);

    expect(owner.organizations.map((org) => org.id).sort()).toEqual(
      aOrgs.map((org) => org.id).sort(),
    );
    expect(owner.total).toBe(aOrgs.length);
    expect(app.organizations.map((org) => org.id).sort()).toEqual(
      aOrgs.map((org) => org.id).sort(),
    );
    expect(app.total).toBe(aOrgs.length);
  });

  it('PO-RLSONLY-1b: organization stats are workspace-scoped for owner and app roles', async () => {
    await Promise.all([
      admin.contact.update({ where: { id: fx.contactA.id }, data: { organizationId: fx.orgA.id } }),
      admin.contact.update({ where: { id: fx.contactB.id }, data: { organizationId: fx.orgB.id } }),
    ]);
    const aOrgs = await admin.organization.findMany({
      where: { workspaceId: fx.f.wsA },
      select: { isActive: true, portalAccessEnabled: true, type: true },
    });
    const aContacts = await admin.contact.count({
      where: { workspaceId: fx.f.wsA, organizationId: { not: null } },
    });
    const expected = {
      total: aOrgs.length,
      active: aOrgs.filter((org) => org.isActive).length,
      byType: {
        agency: aOrgs.filter((org) => org.isActive && org.type === 'AGENCY').length,
        business: aOrgs.filter((org) => org.isActive && org.type === 'BUSINESS').length,
        individual: aOrgs.filter((org) => org.isActive && org.type === 'INDIVIDUAL').length,
        partner: aOrgs.filter((org) => org.isActive && org.type === 'PARTNER').length,
      },
      withPortalAccess: aOrgs.filter((org) => org.isActive && org.portalAccessEnabled).length,
      totalContacts: aContacts,
    };

    expect(
      await admin.organization.count({
        where: { workspaceId: fx.f.wsB, isActive: true, portalAccessEnabled: true },
      }),
    ).toBe(1);

    const [owner, app] = await Promise.all([
      ownerOrganizations.getStats(fx.f.wsA, fx.f.managerA),
      appOrganizations.getStats(fx.f.wsA, fx.f.managerA),
    ]);

    expect(owner).toEqual(expected);
    expect(app).toEqual(expected);
  });

  it('PO-RLSONLY-1c: automation list is workspace-scoped for owner and app roles', async () => {
    const aRules = await admin.automationRule.findMany({
      where: { workspaceId: fx.f.wsA, enabled: true },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    const [owner, app] = await Promise.all([
      ownerAutomations.findAll(fx.f.wsA, fx.f.managerA, { enabled: true }),
      appAutomations.findAll(fx.f.wsA, fx.f.managerA, { enabled: true }),
    ]);

    expect(owner.map((rule) => rule.id).sort()).toEqual(aRules.map((rule) => rule.id).sort());
    expect(app.map((rule) => rule.id).sort()).toEqual(aRules.map((rule) => rule.id).sort());
  });

  it('PO-RLSONLY-1d: automation read is workspace-scoped for owner and app roles', async () => {
    await expect(ownerAutomations.findOne(fx.f.wsA, fx.f.managerA, fx.ruleB.id)).rejects.toThrow(
      `Automation rule ${fx.ruleB.id} not found`,
    );
    await expect(appAutomations.findOne(fx.f.wsA, fx.f.managerA, fx.ruleB.id)).rejects.toThrow(
      `Automation rule ${fx.ruleB.id} not found`,
    );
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
