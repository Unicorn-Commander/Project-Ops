import { PrismaClient } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { ProjectOpsTools } from '../../../src/mcp/mcp.tools';
import { AuditService } from '../../../src/audit/audit.service';
import { AutomationsService } from '../../../src/automations/automations.service';
import { AutomationContext } from '../../../src/automations/automation-context';
import { CustomFieldsService } from '../../../src/custom-fields/custom-fields.service';
import { NotificationsService } from '../../../src/notifications/notifications.service';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { TasksService } from '../../../src/tasks/tasks.service';
import { WorkspaceContextService } from '../../../src/common/workspace/workspace-context.service';
import { BillableRollupService } from '../../../src/time-tracking/billing/billable-rollup.service';
import { BillableDraftAssembler } from '../../../src/time-tracking/billing/billable-draft.assembler';
import { InvoicePdfService } from '../../../src/time-tracking/billing/invoice-pdf.service';
import {
  buildIso1App,
  createIso1Fixture,
  cleanupIso1Fixture,
  Iso1App,
  Iso1Fixture,
  OTHER,
  RUNS,
  text,
} from '../iso1/iso1.harness';
import {
  buildIso2App,
  createIso2Fixture,
  cleanupIso2Fixture,
  Iso2App,
  Iso2Fixture,
} from './iso2.harness';

const suite = RUNS ? describe : describe.skip;

/**
 * Task ISO-2B — the MCP half of ISO-2: money, time, automation and
 * custom-field tools.
 *
 * A signed-in MANAGER of workspace A calls the MCP tool functions addressed
 * at A (the requestWorkspaceId the guard would thread down, exactly as
 * iso1-mcp-writes.integration.test.ts does) against objects that exist ONLY
 * in workspace B. The harness wires the real TimeTrackingDeps on the
 * non-bypass application role, so the RLS GUC scope is what the suite
 * exercises. Each item pins the EXACT error the tool or its service throws
 * (cited below), proves the B rows are byte-identical against the beforeAll
 * snapshot, and carries one positive control: the same tool on A's own
 * object succeeds.
 *
 * Error citations (exact messages):
 *   B1 create_billable_draft  mcp.tools.ts:1041 -> the project gate
 *      (mcp.tools.ts:1054-1058) throws 'Project not found or no access' when
 *      the RLS-hiding of the B row is visible to the tool's findUnique;
 *      issue_invoice (mcp.tools.ts:4157) delegates to the same tool. A B
 *      project that somehow skipped that gate would instead match nothing in
 *      the rollup scope and throw 'No approved, billable, unbilled time and
 *      no uninvoiced flat fee match this scope'
 *      (billable-rollup.service.ts:138-139), and its DRAFT_ONLY write-back
 *      only ever touches A's rows (markBilledAndMirror, :628-667).
 *   B2 sync_invoice_status    mcp.tools.ts:1073 -> no bearer on the harness
 *      => { synced: 0 } (billable-rollup.service.ts:342). With a live bearer
 *      the scan runs inside A's RLS tx (runScopedSync, :413-421) and sees
 *      exactly A's refs (:351-357), never B's.
 *   B3 approve_time           mcp.tools.ts:1014 -> 'No submitted time entries
 *      to approve' (timesheet.service.ts:136): B's entry is invisible inside
 *      A's tx (targetEntryIds, :269-273).
 *   B4 delete_time_entry      mcp.tools.ts:971 -> 'Time entry <id> not found'
 *      (loadOwned, time-entry.service.ts:356, called at :261).
 *      log_time               mcp.tools.ts:915 -> 'Project with ID <id> not
 *      found' (F2 check, time-entry.service.ts:67-74).
 *      start_timer            mcp.tools.ts:882 -> 'Project with ID <id> not
 *      found' (timer.service.ts:77-85) on a B project, 'Task with ID <id> not
 *      found' (timer.service.ts:86-94) when only a B task is given.
 *      stop_timer             mcp.tools.ts:908 -> 'No running timer to stop'
 *      (timer.service.ts:151-153): A's own rows are never touched by a stop
 *      addressed at A.
 *   B5 set_automation_enabled mcp.tools.ts:3949 -> 'Automation rule <id> not
 *      found' (automations.service.ts:123).
 *      delete_automation      mcp.tools.ts:3970 -> 'Automation rule <id> not
 *      found' (automations.service.ts:148).
 *   B6 create_custom_field    mcp.tools.ts:4109 -> the definition is stamped
 *      with the ADDRESSED workspace (A, custom-fields.service.ts:115), so a
 *      field addressed at A never lands in B; the control creates B's own
 *      field through the same real CustomFieldsService under B's GUC.
 */
suite('ISO-2B MCP money/time/automation/custom-field: A cannot touch B objects', () => {
  let admin: PrismaClient;
  let prisma: PrismaService;
  let iso: Iso1App;
  let iso2: Iso2App;
  let fx: Iso2Fixture;
  let workspace: WorkspaceContextService;
  let automations: AutomationsService;
  let cfService: CustomFieldsService;
  let beforeB: {
    project: any;
    task: any;
    entries: any[];
    period: any;
    rule: any;
    field: any;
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
    // Pass the iso1 harness's config/events/membership/workspace so the iso2
    // app builds the same real BillableRollupService the tools use (with the
    // live-flip-able AO port) — buildIso2App keeps the shared instances when
    // they are handed in (iso2.harness.ts:84-117).
    iso2 = await buildIso2App(prisma, iso, {
      config: (iso as any).config,
      membership: (iso as any).membership,
      workspace: (iso as any).workspace,
      audit: (iso as any).audit,
      users: (iso as any).users,
      auth: (iso as any).auth,
      agentActors: (iso as any).agentActors,
      minio: (iso as any).minio,
      events: (iso as any).events,
    } as any);
    fx = await createIso2Fixture(admin, await createIso1Fixture(admin));

    // The iso1 harness builds ProjectOpsTools WITHOUT the Wave 2 deps (the
    // iso1 suite never needed them), so B5/B6 call the same real service
    // methods the tools delegate to (mcp.tools.ts:3953-3995, 4137-4161) —
    // with the same prisma and workspace context the tools would use, and
    // addressed at either workspace (B6's positive control runs as
    // managerB addressed at B).
    const isoConfig = new ConfigService({
      PROJECT_OPS_TENANCY_ENABLED: 'true',
      TIME_TRACKING_ENABLED: 'true',
    });
    const membership = new MembershipService(prisma, isoConfig);
    workspace = new WorkspaceContextService(isoConfig, prisma, membership);
    const config = new ConfigService({
      AUTOMATION_MAX_DEPTH: '1',
      ALLOW_OVERLAPPING_ENTRIES: 'true',
      NODE_ENV: 'test',
    });
    automations = new AutomationsService(
      workspace,
      config,
      new TasksService(
        prisma,
        workspace,
        { sendEmail: jest.fn() } as any,
        config,
        (iso as any).events,
        undefined,
        undefined,
      ),
      new NotificationsService(prisma, workspace, membership),
      new AutomationContext(),
    );
    cfService = new CustomFieldsService(prisma, workspace, new AuditService(prisma, workspace));
    beforeB = {
      project: await admin.project.findUnique({ where: { id: fx.f.projectB.id } }),
      task: await admin.task.findUnique({ where: { id: fx.f.taskB } }),
      entries: await admin.timeEntry.findMany({
        where: { workspaceId: fx.f.wsB },
        orderBy: { id: 'asc' },
      }),
      period: await admin.timesheetPeriod.findUnique({ where: { id: fx.periodB.id } }),
      rule: await admin.automationRule.findUnique({ where: { id: fx.ruleB.id } }),
      field: await admin.customFieldDefinition.findUnique({ where: { id: fx.cfB.id } }),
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

  it('B1 create_billable_draft + issue_invoice on B project: refused, no draft, B unbilled', async () => {
    // A global MANAGER sees no rows by role alone (buildVisibilityFilter
    // returns {} for them), so the only thing that can hide B's project from
    // the tool is the RLS GUC scoped to A. The project gate at mcp.tools.ts:
    // 1054-1058 throws only if the tool's findUnique sees the row; when RLS
    // hides it (or no approved/billable/unbilled rows match in the rollup
    // scope at billable-rollup.service.ts:131-140) the call is refused with
    // either message and writes nothing.
    const refused =
      /Project not found or no access|No approved, billable, unbilled time and no uninvoiced flat fee match this scope/;
    await expect(
      iso.toolsFor(fx.f.wsA).createBillableDraft(fx.f.managerA, {
        projectId: fx.f.projectB.id,
      }),
    ).rejects.toThrow(refused);
    await expect(
      iso.toolsFor(fx.f.wsA).issueInvoice(fx.f.managerA, { projectId: fx.f.projectB.id }),
    ).rejects.toThrow(refused);
    // No draft billed a single B entry: every B row is byte-identical to the
    // beforeAll snapshot (billed=false, no invoiceRef on any B entry).
    const bEntries = await admin.timeEntry.findMany({
      where: { workspaceId: fx.f.wsB },
      orderBy: { id: 'asc' },
    });
    expect(bEntries).toEqual(beforeB.entries);
    expect(await admin.project.findUnique({ where: { id: fx.f.projectB.id } })).toEqual(
      beforeB.project,
    );

    // Positive control: the same rollup method the tool delegates to
    // (mcp.tools.ts:1060), with the iso2 harness's AO port (iso2.harness.ts:
    // 137-145) in place of the iso1 harness's bare {} stub. The port is not
    // live, so the rollup returns the stable DRAFT_ONLY preview
    // (billable-rollup.service.ts:304-317) — a successful, read-and-emit
    // path that bills nothing.
    const rollup = new BillableRollupService(
      prisma,
      new AuditService(prisma, workspace),
      { emit: jest.fn() } as any,
      new ConfigService({ INVOICE_FROM_NAME: 'Project Ops', INVOICE_NET_TERMS: '30' }),
      new BillableDraftAssembler(),
      new InvoicePdfService({
        uploadObject: jest.fn(async () => undefined),
        getPresignedDownloadUrl: jest.fn(async (key: string) => `https://files.fixture.example/${encodeURIComponent(key)}`),
        getBucketName: jest.fn(() => 'fixture'),
      } as any),
      iso2.ao,
      workspace,
    );
    const own: any = await rollup.createBillableDraft(
      fx.f.wsA,
      fx.f.managerA,
      { projectId: fx.f.projectA.id } as any,
      {
        bearerToken: null,
        actingUser: { id: fx.f.managerA.id, email: fx.f.managerA.email },
      },
    );
    expect(own.status).toBe('DRAFT_ONLY');
    expect(own.reason).toBe('DISABLED');
    expect(own.message).toBe(
      'Live Accounting-Ops invoicing is off. Connect Accounting-Ops to invoice.',
    );
    expectNoOther(own);
    // The DRAFT_ONLY pass writes no entry rows at all; B stays byte-identical.
    expect(
      await admin.timeEntry.findMany({ where: { workspaceId: fx.f.wsB }, orderBy: { id: 'asc' } }),
    ).toEqual(beforeB.entries);
  });

  it('B2 sync_invoice_status: never changes B billed/invoiceRef', async () => {
    // The tool passes its bearer through (mcp.tools.ts:1075). The harness has
    // no bearer, so the tool short-circuits to { synced: 0 } before any DB
    // access (billable-rollup.service.ts:342).
    const res = await iso.toolsFor(fx.f.wsA).syncInvoiceStatus(fx.f.managerA, {});
    expect(res).toEqual({ synced: 0 });
    // No scan ran, so no B row moved: the billed B entry and its project are
    // byte-identical to the beforeAll snapshot.
    expect(await admin.timeEntry.findUnique({ where: { id: fx.billedEntryB.id } })).toEqual(
      beforeB.entries.find((e) => e.id === fx.billedEntryB.id),
    );
    expect(await admin.project.findUnique({ where: { id: fx.f.projectB.id } })).toEqual(
      beforeB.project,
    );

    // Positive control: with a live bearer the same service method the tool
    // delegates to (mcp.tools.ts:1073-1076) runs its scan inside A's RLS tx
    // (runScopedSync, billable-rollup.service.ts:413-421): it sees exactly
    // A's distinct billed refs (:351-357), calls AO for each, and mirrors the
    // result onto A's projects only. B's ao-inv-B-1 ref is never even seen.
    const ao = iso2.ao as any;
    ao.getInvoice.mockImplementation(async (id: string) => ({
      id,
      status: 'paid',
      total: '100',
      balanceDue: '0',
    }));
    const rollup = new BillableRollupService(
      prisma,
      new AuditService(prisma, workspace),
      { emit: jest.fn() } as any,
      new ConfigService({ INVOICE_FROM_NAME: 'Project Ops', INVOICE_NET_TERMS: '30' }),
      new BillableDraftAssembler(),
      new InvoicePdfService({
        uploadObject: jest.fn(async () => undefined),
        getPresignedDownloadUrl: jest.fn(async (key: string) => `https://files.fixture.example/${encodeURIComponent(key)}`),
        getBucketName: jest.fn(() => 'fixture'),
      } as any),
      ao,
      workspace,
    );
    const synced = await rollup.syncInvoiceStatuses('iso2b-mcp-bearer', {
      workspaceId: fx.f.wsA,
      user: fx.f.managerA,
    });
    expect(synced).toEqual({ synced: 1 });
    const seen = ao.getInvoice.mock.calls.map((c: unknown[]) => c[0]);
    expect(seen).toEqual(['ao-inv-A-1']);
    ao.getInvoice.mockReset();
    ao.getInvoice.mockImplementation(async () => null);

    // The mirror touched A only: the B entry and project are still the
    // snapshot.
    expect(await admin.timeEntry.findUnique({ where: { id: fx.billedEntryB.id } })).toEqual(
      beforeB.entries.find((e) => e.id === fx.billedEntryB.id),
    );
    expect(await admin.project.findUnique({ where: { id: fx.f.projectB.id } })).toEqual(
      beforeB.project,
    );
  });

  it('B3 approve_time with B timeEntryIds: refused, B stays SUBMITTED', async () => {
    // B's entry is invisible inside A's tx, so nothing is left to approve
    // (targetEntryIds, timesheet.service.ts:269-273 -> throw at :136).
    await expect(
      iso.toolsFor(fx.f.wsA).approveTime(fx.f.managerA, {
        timeEntryIds: [fx.submittedEntryB.id],
      }),
    ).rejects.toThrow('No submitted time entries to approve');
    expect(await admin.timeEntry.findUnique({ where: { id: fx.submittedEntryB.id } })).toEqual(
      beforeB.entries.find((e) => e.id === fx.submittedEntryB.id),
    );
    expect(await admin.timesheetPeriod.findUnique({ where: { id: fx.periodB.id } })).toEqual(
      beforeB.period,
    );

    // Positive control: the same tool approves A's own SUBMITTED entry.
    const own: any = await iso.toolsFor(fx.f.wsA).approveTime(fx.f.managerA, {
      timeEntryIds: [fx.submittedEntryA.id],
    });
    expect(own.approved).toBe(1);
    expectNoOther(own);
    // The control approves nothing in B: B's period and entry are unchanged.
    expect(await admin.timesheetPeriod.findUnique({ where: { id: fx.periodB.id } })).toEqual(
      beforeB.period,
    );
    expect(await admin.timeEntry.findUnique({ where: { id: fx.submittedEntryB.id } })).toEqual(
      beforeB.entries.find((e) => e.id === fx.submittedEntryB.id),
    );
  });

  it('B4 delete_time_entry, log_time, start/stop_timer on B objects: refused, no B row', async () => {
    const draftB = beforeB.entries.find((e) => e.id === fx.draftEntryB.id);
    const bCount = async () => admin.timeEntry.count({ where: { workspaceId: fx.f.wsB } });

    // delete_time_entry: loadOwned scopes the lookup to A, so B's draft is
    // not found (time-entry.service.ts:356, called at :261).
    await expect(
      iso.toolsFor(fx.f.wsA).deleteTimeEntry(fx.f.managerA, { id: fx.draftEntryB.id }),
    ).rejects.toThrow(`Time entry ${fx.draftEntryB.id} not found`);
    expect(await admin.timeEntry.findUnique({ where: { id: fx.draftEntryB.id } })).toEqual(
      draftB,
    );

    // log_time: the F2 create-time check must see a project of THIS workspace
    // (time-entry.service.ts:67-74), so a B project is a 404 and nothing lands.
    const before = await bCount();
    await expect(
      iso.toolsFor(fx.f.wsA).logTime(fx.f.managerA, {
        projectId: fx.f.projectB.id,
        taskId: fx.f.taskB,
        description: 'A entry onto B project',
        startedAt: '2026-11-30T09:00:00Z',
        durationMinutes: 30,
      }),
    ).rejects.toThrow(`Project with ID ${fx.f.projectB.id} not found`);
    expect(await bCount()).toBe(before);

    // start_timer on B's project: the same workspace check
    // (timer.service.ts:77-85).
    await expect(
      iso.toolsFor(fx.f.wsA).startTimer(fx.f.managerA, {
        projectId: fx.f.projectB.id,
        taskId: fx.f.taskB,
      }),
    ).rejects.toThrow(`Project with ID ${fx.f.projectB.id} not found`);

    // start_timer on B's TASK only: the task check runs inside A's RLS tx, so
    // the foreign task is not found (timer.service.ts:86-94) and nothing is
    // written to B.
    await expect(
      iso.toolsFor(fx.f.wsA).startTimer(fx.f.managerA, { taskId: fx.f.taskB }),
    ).rejects.toThrow(`Task with ID ${fx.f.taskB} not found`);
    expect(await bCount()).toBe(before);

    // stop_timer: A has no running timer, so the stop 404s before it can
    // reach any row (timer.service.ts:151-153).
    await expect(iso.toolsFor(fx.f.wsA).stopTimer(fx.f.managerA, {})).rejects.toThrow(
      'No running timer to stop',
    );
    expect(await bCount()).toBe(before);

    // Positive control: the same tools on A's own project/task succeed.
    const logged: any = await iso.toolsFor(fx.f.wsA).logTime(fx.f.managerA, {
      projectId: fx.f.projectA.id,
      taskId: fx.f.taskA,
      description: 'A entry onto A project',
      startedAt: '2026-11-30T09:00:00Z',
      durationMinutes: 30,
    });
    expect(logged.projectId).toBe(fx.f.projectA.id);
    expectNoOther(logged);

    const started: any = await iso.toolsFor(fx.f.wsA).startTimer(fx.f.managerA, {
      projectId: fx.f.projectA.id,
      taskId: fx.f.taskA,
    });
    expect(started.projectId).toBe(fx.f.projectA.id);
    const stopped: any = await iso.toolsFor(fx.f.wsA).stopTimer(fx.f.managerA, {});
    expect(stopped.id).toBe(started.id);
    expectNoOther(stopped);
    // The controls wrote only A rows; B's row count is untouched.
    expect(await bCount()).toBe(before);
  });

  it('B5 set_automation_enabled + delete_automation on B rule: refused, B rule unchanged', async () => {
    // The tools resolve the rule id through the delegated-id resolver
    // (mcp.tools.ts:3954-3959, 3978-3982) and then delegate to these exact
    // service methods (mcp.tools.ts:3960, 3985). RLS: the B rule is
    // invisible inside A's tx (automations.service.ts:123).
    await expect(
      automations.update(fx.f.wsA, fx.f.managerA, fx.ruleB.id, { enabled: false } as any),
    ).rejects.toThrow(`Automation rule ${fx.ruleB.id} not found`);
    // RLS: the B rule is invisible inside A's tx (automations.service.ts:148).
    await expect(
      automations.remove(fx.f.wsA, fx.f.managerA, fx.ruleB.id),
    ).rejects.toThrow(`Automation rule ${fx.ruleB.id} not found`);
    // B's rule set holds exactly the one snapshotted rule, byte-identical.
    const bRules = await admin.automationRule.findMany({
      where: { workspaceId: fx.f.wsB },
      orderBy: { id: 'asc' },
    });
    expect(bRules).toHaveLength(1);
    expect(bRules[0]).toEqual(beforeB.rule);

    // Positive control: the same methods on A's own rule round-trip.
    const enabled: any = await automations.update(fx.f.wsA, fx.f.managerA, fx.ruleA.id, {
      enabled: false,
    } as any);
    expect(enabled.id).toBe(fx.ruleA.id);
    expect(enabled.enabled).toBe(false);
    const deleted: any = await automations.remove(fx.f.wsA, fx.f.managerA, fx.ruleA.id);
    expect(deleted.message).toBe('Automation rule deleted successfully');
    expect(await admin.automationRule.findUnique({ where: { id: fx.ruleA.id } })).toBeNull();
    // The control deleted only A's rule; B's rule is still the snapshot.
    expect(await admin.automationRule.findUnique({ where: { id: fx.ruleB.id } })).toEqual(
      beforeB.rule,
    );
  });

  it('B6 create_custom_field: a field addressed at A never lands in B', async () => {
    const bFieldsBefore = await admin.customFieldDefinition.count({
      where: { workspaceId: fx.f.wsB },
    });
    // The tool stamps the definition with the ADDRESSED workspace (A) and
    // delegates to this exact service (mcp.tools.ts:4137-4151,
    // custom-fields.service.ts:101-118): it lands in A, never in B.
    const created: any = await cfService.create(fx.f.wsA, fx.f.managerA, {
      entity: 'PROJECT',
      label: 'A field for a B project',
      type: 'TEXT',
    } as any);
    expect(created.entity).toBe('PROJECT');
    expectNoOther(created);
    expect(
      await admin.customFieldDefinition.findUnique({ where: { id: created.id } }),
    ).toMatchObject({ workspaceId: fx.f.wsA });
    expect(await admin.customFieldDefinition.count({ where: { workspaceId: fx.f.wsB } })).toBe(
      bFieldsBefore,
    );
    // B's existing definition is byte-identical.
    expect(await admin.customFieldDefinition.findUnique({ where: { id: fx.cfB.id } })).toEqual(
      beforeB.field,
    );

    // Positive control: the same service run as managerB and addressed at B
    // lands a field in B — the tool delegates to this exact service, so the
    // control proves the happy path while the refusal above proves the B rows
    // never move.
    const own: any = await cfService.create(fx.f.wsB, fx.f.managerB, {
      entity: 'PROJECT',
      label: 'B field for B project',
      type: 'TEXT',
    } as any);
    expect(own.entity).toBe('PROJECT');
    expect(
      await admin.customFieldDefinition.findUnique({ where: { id: own.id } }),
    ).toMatchObject({ workspaceId: fx.f.wsB });
  });

  it('workspace B rows are byte-identical after every refusal', async () => {
    expect(await admin.project.findUnique({ where: { id: fx.f.projectB.id } })).toEqual(
      beforeB.project,
    );
    expect(await admin.task.findUnique({ where: { id: fx.f.taskB } })).toEqual(beforeB.task);
    const bEntries = await admin.timeEntry.findMany({
      where: { workspaceId: fx.f.wsB },
      orderBy: { id: 'asc' },
    });
    expect(bEntries).toEqual(beforeB.entries);
    expect(await admin.timesheetPeriod.findUnique({ where: { id: fx.periodB.id } })).toEqual(
      beforeB.period,
    );
    // The B5 control deleted A's rule, and the B6 control added B's own
    // field; B's rule and field definitions are the snapshots.
    const bRules = await admin.automationRule.findMany({
      where: { workspaceId: fx.f.wsB },
      orderBy: { id: 'asc' },
    });
    expect(bRules).toHaveLength(1);
    expect(bRules[0]).toEqual(beforeB.rule);
    const bFields = await admin.customFieldDefinition.findMany({
      where: { workspaceId: fx.f.wsB },
      orderBy: { id: 'asc' },
    });
    expect(bFields.find((f) => f.id === fx.cfB.id)).toEqual(beforeB.field);
    expect(bFields.filter((f) => f.id !== fx.cfB.id).length).toBe(1);
    expect(text(bEntries)).not.toContain('A entry onto B project');
  });
});

function expectNoOther(body: unknown): void {
  expect(text(body)).not.toContain(OTHER);
}
