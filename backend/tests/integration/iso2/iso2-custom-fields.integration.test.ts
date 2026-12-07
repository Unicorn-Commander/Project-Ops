import { CustomFieldEntity, PrismaClient } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { WorkspaceContextService } from '../../../src/common/workspace/workspace-context.service';
import { AuditService } from '../../../src/audit/audit.service';
import { CustomFieldsService } from '../../../src/custom-fields/custom-fields.service';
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
 * Task ISO-2 — custom-field definitions.
 *
 * A signed-in MANAGER of workspace A addresses the custom-field doors at A
 * (real HTTP, real guard chain, real CustomFieldsService on the non-bypass
 * application role) against B objects: PATCH/DELETE a B field definition, and
 * GET /custom-fields which must never list B's definitions. B must be refused
 * and not a single B row may change. A's own field round-trip is the positive
 * control.
 */
suite('ISO-2 custom fields: workspace A cannot touch workspace B field definitions', () => {
  let admin: PrismaClient;
  let prisma: PrismaService;
  let iso: Iso1App;
  let iso2: Iso2App;
  let fx: Iso2Fixture;
  let beforeB: { field: any };
  let ownerPrisma: PrismaService;
  let ownerCustomFields: CustomFieldsService;
  let appCustomFields: CustomFieldsService;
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
    ownerCustomFields = new CustomFieldsService(
      ownerPrisma,
      ownerWorkspace,
      new AuditService(ownerPrisma, ownerWorkspace),
    );
    appCustomFields = iso2.app.get(CustomFieldsService);
    beforeB = {
      field: await admin.customFieldDefinition.findUnique({ where: { id: fx.cfB.id } }),
    };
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

  it('PATCH /custom-fields/:id: a B field is not editable from A', async () => {
    const res = await iso2Call(
      iso2,
      fx.f.managerA,
      fx.f.wsA,
      'patch',
      `/custom-fields/${fx.cfB.id}`,
      { label: 'renamed by A' },
    );
    // RLS: the definition is only found inside A (custom-fields.service.ts:152).
    expect(res.status).toBe(404);
    expect(res.body.message).toBe(`Custom field with ID ${fx.cfB.id} not found`);
    expectNoOther(res.body);
    expect(await admin.customFieldDefinition.findUnique({ where: { id: fx.cfB.id } })).toEqual(
      beforeB.field,
    );
  });

  it('DELETE /custom-fields/:id: a B field cannot be deleted from A', async () => {
    const res = await iso2Call(
      iso2,
      fx.f.managerA,
      fx.f.wsA,
      'delete',
      `/custom-fields/${fx.cfB.id}`,
    );
    expect(res.status).toBe(404);
    expect(res.body.message).toBe(`Custom field with ID ${fx.cfB.id} not found`);
    expectNoOther(res.body);
    expect(await admin.customFieldDefinition.findUnique({ where: { id: fx.cfB.id } })).toEqual(
      beforeB.field,
    );
  });

  it('GET /custom-fields: A sees only its own definitions; B field never listed', async () => {
    const res = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'get', '/custom-fields?entity=TASK');
    expect(res.status).toBe(200);
    expectNoOther(res.body);
    const ids = (res.body as Array<{ id: string }>).map((f) => f.id);
    expect(ids).not.toContain(fx.cfB.id);
    expect(ids).toContain(fx.cfA.id);
  });

  it('PO-RLSONLY-1e: custom-field list is workspace-scoped for owner and app roles', async () => {
    const [owner, app] = await Promise.all([
      ownerCustomFields.findAllForEntity(fx.f.wsA, fx.f.managerA, CustomFieldEntity.TASK),
      appCustomFields.findAllForEntity(fx.f.wsA, fx.f.managerA, CustomFieldEntity.TASK),
    ]);

    expect(owner.map((field) => field.id)).toEqual([fx.cfA.id]);
    expect(app.map((field) => field.id)).toEqual([fx.cfA.id]);
  });

  it('POST /custom-fields: A creates its own definition; B count unchanged', async () => {
    const res = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/custom-fields', {
      entity: 'TASK',
      key: 'a_fresh_field',
      label: 'A fresh field',
      type: 'TEXT',
    });
    expect(res.status).toBe(201);
    expectNoOther(res.body);
    // Full-row compare against the beforeAll snapshot (P2).
    const bFields = await admin.customFieldDefinition.findMany({
      where: { workspaceId: fx.f.wsB },
      orderBy: { id: 'asc' },
    });
    expect(bFields).toHaveLength(1);
    expect(bFields[0]).toEqual(beforeB.field);
  });

  it('PATCH/DELETE on A: A may edit and delete its own definition', async () => {
    const own = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/custom-fields', {
      entity: 'TASK',
      key: 'a_scratch_field',
      label: 'A scratch field',
      type: 'TEXT',
    });
    expect(own.status).toBe(201);
    const id = own.body.id as string;
    const patched = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'patch', `/custom-fields/${id}`, {
      label: 'A scratch field edited',
    });
    expect(patched.status).toBe(200);
    expect(patched.body.label).toBe('A scratch field edited');
    const deleted = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'delete', `/custom-fields/${id}`);
    expect(deleted.status).toBe(200);
    expect(await admin.customFieldDefinition.findUnique({ where: { id } })).toBeNull();
  });

  it('workspace B rows are byte-identical after every refusal', async () => {
    const bFields = await admin.customFieldDefinition.findMany({
      where: { workspaceId: fx.f.wsB },
      orderBy: { id: 'asc' },
    });
    expect(bFields).toHaveLength(1);
    expect(bFields[0]).toEqual(beforeB.field);
  });
});

function expectNoOther(body: unknown): void {
  expect(text(body)).not.toContain(OTHER);
}
