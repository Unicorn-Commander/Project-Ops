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
 * Task ISO-2 — timesheet approval, submission, and rejection.
 *
 * A signed-in MANAGER of workspace A addresses the timesheet doors at A (real
 * HTTP, real guard chain, real TimesheetService on the non-bypass application
 * role) against B objects: approving a B period / B entry, and rejecting a B
 * period. B must be refused and not a single B row may change. A's own
 * approval is a positive control proving the door works.
 */
suite('ISO-2 timesheets: workspace A cannot approve or reject workspace B time', () => {
  let admin: PrismaClient;
  let prisma: PrismaService;
  let iso: Iso1App;
  let iso2: Iso2App;
  let fx: Iso2Fixture;
  let beforeB: { entry: any; period: any; draftEntry: any };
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
      entry: await admin.timeEntry.findUnique({ where: { id: fx.submittedEntryB.id } }),
      period: await admin.timesheetPeriod.findUnique({ where: { id: fx.periodB.id } }),
      draftEntry: await admin.timeEntry.findUnique({ where: { id: fx.draftEntryB.id } }),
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

  it('POST /timesheets/approve: a B period is not found for A; A period approves', async () => {
    const res = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/timesheets/approve', {
      timesheetPeriodId: fx.periodB.id,
    });
    // RLS: the period is only visible inside B (timesheet.service.ts:280).
    expect(res.status).toBe(404);
    expect(res.body.message).toBe(`Timesheet period ${fx.periodB.id} not found`);
    expectNoOther(res.body);
    expect(await admin.timesheetPeriod.findUnique({ where: { id: fx.periodB.id } })).toEqual(
      beforeB.period,
    );
    expect(await admin.timeEntry.findUnique({ where: { id: fx.submittedEntryB.id } })).toEqual(
      beforeB.entry,
    );

    const own = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/timesheets/approve', {
      timeEntryIds: [fx.submittedEntryA.id],
    });
    expect(own.status).toBe(201);
    expect(own.body.approved).toBe(1);
    expectNoOther(own.body);
  });

  it('POST /timesheets/approve with B entry ids: refused; B entry stays SUBMITTED', async () => {
    const res = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/timesheets/approve', {
      timeEntryIds: [fx.submittedEntryB.id],
    });
    // The B entry is invisible from A, so nothing is left to approve
    // (timesheet.service.ts:136).
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('No submitted time entries to approve');
    expectNoOther(res.body);
    expect(await admin.timeEntry.findUnique({ where: { id: fx.submittedEntryB.id } })).toEqual(
      beforeB.entry,
    );
  });

  it('POST /timesheets/reject: a B period is not found for A; B stays untouched', async () => {
    const res = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/timesheets/reject', {
      timesheetPeriodId: fx.periodB.id,
      reason: 'rejected by A',
    });
    expect(res.status).toBe(404);
    expect(res.body.message).toBe(`Timesheet period ${fx.periodB.id} not found`);
    expectNoOther(res.body);
    expect(await admin.timesheetPeriod.findUnique({ where: { id: fx.periodB.id } })).toEqual(
      beforeB.period,
    );
    expect(await admin.timeEntry.findUnique({ where: { id: fx.submittedEntryB.id } })).toEqual(
      beforeB.entry,
    );
  });

  it('POST /timesheets/reject: A rejects its own entry; B rows untouched', async () => {
    // Positive control on the same door, on a FRESH SUBMITTED entry in its
    // own week: submittedEntryA is already APPROVED by the first test, so
    // targetEntryIds would find nothing and throw 400 'No submitted time
    // entries to reject' (timesheet.service.ts:268-272, :205).
    const own = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/timesheets/reject', {
      timeEntryIds: [fx.rejectEntryA.id],
      reason: 'rejected by A manager',
    });
    expect(own.status).toBe(201);
    expect(own.body.rejected).toBe(1);
    expectNoOther(own.body);
    expect(await admin.timeEntry.findUnique({ where: { id: fx.rejectEntryA.id } })).toMatchObject({
      approvalStatus: 'DRAFT',
      rejectionReason: 'rejected by A manager',
    });
    // The B period and B entry must still be exactly as snapshotted.
    expect(await admin.timesheetPeriod.findUnique({ where: { id: fx.periodB.id } })).toEqual(
      beforeB.period,
    );
    expect(await admin.timeEntry.findUnique({ where: { id: fx.submittedEntryB.id } })).toEqual(
      beforeB.entry,
    );
  });

  it('POST /timesheets/submit: A manager submits A drafts; B draft stays DRAFT', async () => {
    // Positive control on a FRESH DRAFT entry in its own week (2026-11-16),
    // so the control is independent of every other test in this file and
    // entryCount is exactly 1 (timesheet.service.ts:55-65 draft scan).
    // Anchor an instant strictly inside the fixture week: parseBusinessDateInput
    // parses a bare YYYY-MM-DD as New-York midnight (business zone), which
    // would drift off the UTC-stored fixture week on a non-EST runner.
    const res = await iso2Call(iso2, fx.f.managerA, fx.f.wsA, 'post', '/timesheets/submit', {
      periodStart: '2026-11-16T12:00:00Z',
    });
    expect(res.status).toBe(201);
    expect(res.body.entryCount).toBe(1);
    expectNoOther(res.body);
    expect(await admin.timeEntry.findUnique({ where: { id: fx.submitEntryA.id } })).toMatchObject({
      approvalStatus: 'SUBMITTED',
    });
    expect(await admin.timeEntry.findUnique({ where: { id: fx.draftEntryB.id } })).toEqual(
      beforeB.draftEntry,
    );
  });

  it('workspace B rows are byte-identical after every refusal', async () => {
    expect(await admin.timeEntry.findUnique({ where: { id: fx.submittedEntryB.id } })).toEqual(
      beforeB.entry,
    );
    expect(await admin.timesheetPeriod.findUnique({ where: { id: fx.periodB.id } })).toEqual(
      beforeB.period,
    );
    const bEntries = await admin.timeEntry.findMany({ where: { workspaceId: fx.f.wsB } });
    expect(bEntries).toHaveLength(4);
    expect(bEntries.every((e) => e.workspaceId === fx.f.wsB)).toBe(true);
  });
});

function expectNoOther(body: unknown): void {
  expect(text(body)).not.toContain(OTHER);
}
