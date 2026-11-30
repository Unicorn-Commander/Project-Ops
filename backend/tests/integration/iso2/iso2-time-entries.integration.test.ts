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
 * Task ISO-2 — manual time entry and timer doors.
 *
 * A signed-in MANAGER of workspace A addresses the time-entry doors at A (real
 * HTTP, real guard chain, real TimeEntryService/TimerService on the non-bypass
 * application role) against B objects: GET/PATCH/DELETE a B entry, and
 * POST /time-entries with a B project id. B must be refused and not a single
 * B row may change. A's own entry round-trip is the positive control.
 */
suite('ISO-2 time entries: workspace A cannot read, edit, delete, or project onto B', () => {
  let admin: PrismaClient;
  let prisma: PrismaService;
  let iso: Iso1App;
  let iso2: Iso2App;
  let fx: Iso2Fixture;
  let beforeB: { draft: any; submitted: any; project: any };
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
      draft: await admin.timeEntry.findUnique({ where: { id: fx.draftEntryB.id } }),
      submitted: await admin.timeEntry.findUnique({ where: { id: fx.submittedEntryB.id } }),
      project: await admin.project.findUnique({ where: { id: fx.f.projectB.id } }),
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

  it('GET /time-entries/:id: a B entry is not found for A', async () => {
    const res = await iso2Call(
      iso2,
      fx.f.managerA,
      fx.f.wsA,
      'get',
      `/time-entries/${fx.draftEntryB.id}`,
    );
    // RLS: the entry is only visible inside B (time-entry.service.ts:342).
    expect(res.status).toBe(404);
    expect(res.body.message).toBe(`Time entry ${fx.draftEntryB.id} not found`);
    expectNoOther(res.body);
  });

  it('GET /time-entries/:id: A reads its own entry through the same door', async () => {
    const res = await iso2Call(
      iso2,
      fx.f.managerA,
      fx.f.wsA,
      'get',
      `/time-entries/${fx.draftEntryA.id}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(fx.draftEntryA.id);
    expect(res.body.description).toBe('entry A');
    expectNoOther(res.body);
  });

  it('PATCH /time-entries/:id: a B draft entry is not editable from A', async () => {
    const res = await iso2Call(
      iso2,
      fx.f.managerA,
      fx.f.wsA,
      'patch',
      `/time-entries/${fx.draftEntryB.id}`,
      { description: 'edited by A' },
    );
    // RLS: loadOwned finds nothing in A (time-entry.service.ts:356).
    expect(res.status).toBe(404);
    expect(res.body.message).toBe(`Time entry ${fx.draftEntryB.id} not found`);
    expectNoOther(res.body);
    expect(await admin.timeEntry.findUnique({ where: { id: fx.draftEntryB.id } })).toEqual(
      beforeB.draft,
    );
  });

  it('DELETE /time-entries/:id: a B draft entry cannot be deleted from A', async () => {
    const res = await iso2Call(
      iso2,
      fx.f.managerA,
      fx.f.wsA,
      'delete',
      `/time-entries/${fx.draftEntryB.id}`,
    );
    expect(res.status).toBe(404);
    expect(res.body.message).toBe(`Time entry ${fx.draftEntryB.id} not found`);
    expectNoOther(res.body);
    expect(await admin.timeEntry.findUnique({ where: { id: fx.draftEntryB.id } })).toEqual(
      beforeB.draft,
    );
  });

  it('POST /time-entries with a B project id: refused; no row minted in B', async () => {
    const res = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/time-entries', {
      projectId: fx.f.projectB.id,
      description: 'A entry onto B project',
      startedAt: '2026-11-30T09:00:00Z',
      durationMinutes: 30,
    });
    // RLS: the B project is not visible from A, so the create-time F2
    // workspace check throws before any access assertion
    // (time-entry.service.ts:69-74 logTime).
    expect(res.status).toBe(404);
    expect(res.body.message).toBe(`Project with ID ${fx.f.projectB.id} not found`);
    expectNoOther(res.body);
    expect(
      await admin.timeEntry.findMany({
        where: { workspaceId: fx.f.wsB, description: 'A entry onto B project' },
      }),
    ).toHaveLength(0);

    // Positive control: the same call with A's project succeeds.
    const own = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/time-entries', {
      projectId: fx.f.projectA.id,
      description: 'A entry onto A project',
      startedAt: '2026-11-30T09:00:00Z',
      durationMinutes: 30,
    });
    expect(own.status).toBe(201);
    expectNoOther(own.body);
  });

  it('PATCH/DELETE on A: manager may edit and delete their own draft', async () => {
    const own = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/time-entries', {
      projectId: fx.f.projectA.id,
      description: 'A scratch entry',
      startedAt: '2026-11-30T10:00:00Z',
      durationMinutes: 15,
    });
    expect(own.status).toBe(201);
    const id = own.body.id as string;
    const patched = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'patch', `/time-entries/${id}`, {
      description: 'A scratch entry edited',
    });
    expect(patched.status).toBe(200);
    expect(patched.body.description).toBe('A scratch entry edited');
    const deleted = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'delete', `/time-entries/${id}`);
    expect(deleted.status).toBe(200);
    expect(await admin.timeEntry.findUnique({ where: { id } })).toBeNull();
  });

  it('workspace B rows are byte-identical after every refusal', async () => {
    expect(await admin.timeEntry.findUnique({ where: { id: fx.draftEntryB.id } })).toEqual(
      beforeB.draft,
    );
    expect(await admin.timeEntry.findUnique({ where: { id: fx.submittedEntryB.id } })).toEqual(
      beforeB.submitted,
    );
    expect(await admin.project.findUnique({ where: { id: fx.f.projectB.id } })).toEqual(
      beforeB.project,
    );
    const bEntries = await admin.timeEntry.findMany({ where: { workspaceId: fx.f.wsB } });
    expect(bEntries).toHaveLength(4);
    expect(bEntries.every((e) => e.workspaceId === fx.f.wsB)).toBe(true);
  });
});

function expectNoOther(body: unknown): void {
  expect(text(body)).not.toContain(OTHER);
}
