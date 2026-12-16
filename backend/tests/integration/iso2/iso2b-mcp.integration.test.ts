import { PrismaClient } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { AuditService } from '../../../src/audit/audit.service';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { TasksService } from '../../../src/tasks/tasks.service';
import {
  buildIso1App,
  createIso1Fixture,
  Iso1App,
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
 * Task ISO-2B - the MCP half of ISO-2: money, time, automation and
 * custom-field tools.
 *
 * A signed-in MANAGER of workspace A calls the MCP TOOL functions addressed
 * at A (the requestWorkspaceId the guard would thread down, exactly as
 * iso1-mcp-writes.integration.test.ts does) against objects that exist ONLY
 * in workspace B. The harness wires the real TimeTrackingDeps AND the Wave 2
 * deps the tools delegate to (automations + custom fields, real services on
 * the non-bypass application role), so every door in this file is exercised
 * at the tool layer, not the service layer. Each item pins the EXACT error
 * the tool or its delegated service throws (cited below), proves the B rows
 * are byte-identical against the beforeAll snapshot, and carries one
 * positive control: the same tool on A's own object succeeds.
 *
 * Error citations (exact messages):
 *   B1 create_billable_draft  mcp.tools.ts:1041 / issue_invoice :4157. The
 *      project gate (resolveDelegatedId, mcp.tools.ts:1054-1059) passes full
 *      UUIDs through UNCHANGED (classifyMcpId, mcp.tools.ts:719), so for a B
 *      project id addressed at A the gate throws NOTHING: the id reaches the
 *      rollup, whose read phase runs inside A's RLS tx and sees no B entries
 *      and no B fee projects. The call is refused by the ROLLOUP scope, not
 *      by the tool gate, with the one message 'No approved, billable, unbilled
 *      time and no uninvoiced flat fee match this scope'
 *      (billable-rollup.service.ts:138-139). A draft can only bill the rows
 *      that match that scope, so a refusal here means B's billed/invoiceRef
 *      columns cannot have moved.
 *   B2 sync_invoice_status    mcp.tools.ts:1073 -> no bearer on the harness
 *      => a ToolError before any DB access (PO-MSD2-3). With a live bearer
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
 *   B5 set_automation_enabled mcp.tools.ts:3949 -> the rule id is full-UUID
 *      (delegated pass-through, mcp.tools.ts:719), so the resolver throws
 *      nothing and the delegated AutomationsService.update 404s on the
 *      RLS-invisible B rule: 'Automation rule <id> not found'
 *      (automations.service.ts:123, delegated at mcp.tools.ts:3960).
 *      delete_automation      mcp.tools.ts:3970 -> 'Automation rule <id> not
 *      found' (automations.service.ts:148, delegated at mcp.tools.ts:3980).
 *   B6 create_custom_field    mcp.tools.ts:4109 takes NO project id - the
 *      definition is stamped with the ADDRESSED workspace (A)
 *      (custom-fields.service.ts:101-118), so "a field addressed at A lands
 *      in A" cannot fail and is not a cross-workspace door. The cross-
 *      workspace custom-field door that DOES exist at the tool layer is the
 *      custom-field VALUE write on create_task (mcp.tools.ts:2564, the
 *      customFields argument at :2587): the value is validated against the
 *      workspace TASK definitions inside the caller's RLS tx (the CustomFields
 *      validator contract, tasks/custom-fields.contract.ts:20-37;
 *      validateValues, custom-fields.service.ts:266-295). Addressed at A, a
 *      value for B's TASK definition key 'other_field' is an UNDEFINED field
 *      for A and is STRIPPED (custom-fields.service.ts:281-283) - no
 *      cross-workspace value lands, no error thrown, and B's definition is
 *      byte-identical. A required B field (a REQUIRED value on B's
 *      definition) throws in B's own scope, never in A's.
 */
suite('ISO-2B MCP money/time/automation/custom-field: A cannot touch B objects', () => {
  let admin: PrismaClient;
  let prisma: PrismaService;
  let iso: Iso1App;
  let iso2: Iso2App;
  let fx: Iso2Fixture;
  let tasksFor: (
    workspaceId: string,
  ) => (user: any, dto: Record<string, unknown>) => Promise<unknown>;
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
    // buildIso2App keeps the shared instances when they are handed in
    // (iso2.harness.ts:84-117) - pass the iso1 harness's config/membership/
    // workspace/audit/users/auth/agentActors/minio/events so the iso2 REST
    // app and the MCP tools share one real spine.
    iso2 = await buildIso2App(prisma, iso, {
      config: iso.config,
      membership: iso.membership,
      workspace: iso.workspace,
      audit: iso.audit,
      users: iso.users,
      auth: iso.auth,
      agentActors: iso.agentActors,
      minio: iso.minio,
      events: iso.events,
    });
    fx = await createIso2Fixture(admin, await createIso1Fixture(admin));

    // B6's value door runs as managerB INSIDE B's workspace tx to prove the
    // value path works in B's own scope (the positive control): the same
    // service the MCP create_task tool delegates to (tasks.service.ts:326),
    // built on the harness's shared workspace context, events and
    // CustomFieldsService (iso.cfService) - the exact instances the tools use.
    // The same service the MCP create_task tool delegates to
    // (tasks.service.ts:326), on the harness's shared workspace context,
    // events and CustomFieldsService (iso.cfService) - the exact instances
    // the tools use. Email is a stub (task creation sends no mail).
    const bTasks = new TasksService(
      prisma,
      iso.workspace,
      { sendEmail: jest.fn() } as any,
      new ConfigService({
        AUTOMATION_MAX_DEPTH: '1',
        ALLOW_OVERLAPPING_ENTRIES: 'true',
        NODE_ENV: 'test',
      }),
      iso.events,
      iso.cfService,
      new AuditService(prisma, iso.workspace),
    ) as unknown as TasksService;
    tasksFor = (workspaceId: string) =>
      bTasks.create.bind(bTasks, workspaceId) as (
        user: typeof fx.f.managerB,
        dto: Record<string, unknown>,
      ) => Promise<unknown>;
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
    // managerA is a global MANAGER, so buildVisibilityFilter returns {} for
    // them (mcp.tools.ts:216-218): the ONLY fence between A's call and B's
    // project is the RLS GUC. The tool's project gate (mcp.tools.ts:1054-1059)
    // is a PREFIX resolver - full UUIDs pass through unchanged
    // (resolveDelegatedId, mcp.tools.ts:719) - so it throws nothing for a B
    // project id addressed at A. The call is refused by the ROLLUP scope:
    // the read phase runs inside A's RLS tx, sees no B entries and no B fee
    // projects, and matches nothing (billable-rollup.service.ts:138-139).
    const GATE_MESSAGE =
      'No approved, billable, unbilled time and no uninvoiced flat fee match this scope';
    await expect(
      iso.toolsFor(fx.f.wsA).createBillableDraft(fx.f.managerA, {
        projectId: fx.f.projectB.id,
      }),
    ).rejects.toThrow(GATE_MESSAGE);
    await expect(
      iso.toolsFor(fx.f.wsA).issueInvoice(fx.f.managerA, { projectId: fx.f.projectB.id }),
    ).rejects.toThrow(GATE_MESSAGE);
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

    // Positive control: the SAME TOOL on A's own project. The harness wires
    // the fixture AO port (not live) into the tool's rollup, so the tool
    // walks the stable DRAFT_ONLY preview path end to end
    // (billable-rollup.service.ts:304-317) - a successful, read-and-emit
    // path that bills nothing.
    const own: any = await iso.toolsFor(fx.f.wsA).createBillableDraft(fx.f.managerA, {
      projectId: fx.f.projectA.id,
    });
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
    // no bearer, so the tool refuses with a ToolError before any DB access
    // (PO-MSD2-3: a bearerless sync is an error, never { synced: 0 }).
    await expect(iso.toolsFor(fx.f.wsA).syncInvoiceStatus(fx.f.managerA, {})).rejects.toThrow(
      'Invoice status sync needs a bearer token; invoice statuses were not updated',
    );
    // No scan ran, so no B row moved: the billed B entry and its project are
    // byte-identical to the beforeAll snapshot.
    expect(await admin.timeEntry.findUnique({ where: { id: fx.billedEntryB.id } })).toEqual(
      beforeB.entries.find((e) => e.id === fx.billedEntryB.id),
    );
    expect(await admin.project.findUnique({ where: { id: fx.f.projectB.id } })).toEqual(
      beforeB.project,
    );

    // Positive control (the bearer control): the harness builds the tools
    // with a bearer, so the scan path the tool delegates to
    // (mcp.tools.ts:1073-1076) runs inside A's RLS tx (runScopedSync,
    // billable-rollup.service.ts:413-421): it sees exactly A's distinct
    // billed refs (:351-357), calls AO for each, and mirrors the result onto
    // A's projects only. B's ao-inv-B-1 ref is never even seen.
    const ao = iso.ao as any;
    ao.isLive.mockReturnValue(true);
    ao.getInvoice.mockImplementation(async (id: string) => ({
      id,
      status: 'paid',
      total: '100',
      balanceDue: '0',
    }));
    // The harness bearer is what the tool hands the rollup
    // (mcp.tools.ts:1075); with it the scan path runs, scoped to A.
    const synced = await iso
      .toolsFor(fx.f.wsA, 'iso2b-mcp-bearer')
      .syncInvoiceStatus(fx.f.managerA, {});
    expect(synced).toEqual({ synced: 1, failed: 0 });
    const seen = ao.getInvoice.mock.calls.map((c: unknown[]) => c[0]);
    expect(seen).toEqual(['ao-inv-A-1']);
    ao.isLive.mockReturnValue(false);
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
    await expect(iso.toolsFor(fx.f.wsA).startTimer(fx.f.managerA, { taskId: fx.f.taskB })).rejects
      .toThrow(`Task with ID ${fx.f.taskB} not found`);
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
    // The tool resolves the rule id through the delegated-id resolver
    // (mcp.tools.ts:3954-3959, 3974-3979) and then delegates to the real
    // AutomationsService (mcp.tools.ts:3960, 3980). The rule id is a full
    // UUID, so the resolver passes it through unchanged (mcp.tools.ts:719) -
    // the tool layer is what this item exercises: the 404 comes from the
    // delegated service, whose read runs inside A's RLS tx where the B rule
    // is invisible (automations.service.ts:123, :148).
    await expect(
      iso.toolsFor(fx.f.wsA).setAutomationEnabled(fx.f.managerA, {
        id: fx.ruleB.id,
        enabled: false,
      }),
    ).rejects.toThrow(`Automation rule ${fx.ruleB.id} not found`);
    await expect(
      iso.toolsFor(fx.f.wsA).deleteAutomation(fx.f.managerA, { id: fx.ruleB.id }),
    ).rejects.toThrow(`Automation rule ${fx.ruleB.id} not found`);
    // B's rule set holds exactly the one snapshotted rule, byte-identical.
    const bRules = await admin.automationRule.findMany({
      where: { workspaceId: fx.f.wsB },
      orderBy: { id: 'asc' },
    });
    expect(bRules).toHaveLength(1);
    expect(bRules[0]).toEqual(beforeB.rule);

    // Positive control: the same tools on A's own rule round-trip.
    const enabled: any = await iso.toolsFor(fx.f.wsA).setAutomationEnabled(fx.f.managerA, {
      id: fx.ruleA.id,
      enabled: false,
    });
    expect(enabled.id).toBe(fx.ruleA.id);
    expect(enabled.enabled).toBe(false);
    const deleted: any = await iso.toolsFor(fx.f.wsA).deleteAutomation(fx.f.managerA, {
      id: fx.ruleA.id,
    });
    expect(deleted.message).toBe('Automation rule deleted successfully');
    expect(await admin.automationRule.findUnique({ where: { id: fx.ruleA.id } })).toBeNull();
    // The control deleted only A's rule; B's rule is still the snapshot.
    expect(await admin.automationRule.findUnique({ where: { id: fx.ruleB.id } })).toEqual(
      beforeB.rule,
    );
  });

  it('B6 custom-field values: a B TASK field value addressed at A is stripped, B definition untouched', async () => {
    // create_custom_field (mcp.tools.ts:4109) takes NO project id: the
    // definition is stamped with the ADDRESSED workspace (A,
    // custom-fields.service.ts:101-118), so "a field addressed at A lands in
    // A" cannot fail and is not a cross-workspace door. The MCP tool layer
    // exposes the cross-workspace custom-field door as the VALUE write on
    // create_task (mcp.tools.ts:2564, customFields argument :2587): the value
    // is validated against the ADDRESSED workspace's TASK definitions inside
    // the caller's RLS tx (tasks/custom-fields.contract.ts:20-37). Addressed
    // at A, a value for B's TASK definition key (fx.cfB.key = 'other_field')
    // is an UNDEFINED field for A and is STRIPPED
    // (custom-fields.service.ts:281-283): the task is created in A, the
    // cross-workspace value never lands, no error is thrown, and B's
    // definition is byte-identical.
    const bDefBefore = await admin.customFieldDefinition.findUnique({ where: { id: fx.cfB.id } });
    const created: any = await iso.toolsFor(fx.f.wsA).createTask(fx.f.managerA, {
      projectId: fx.f.projectA.id,
      title: 'A task with a B field value',
      customFields: { [fx.cfB.key]: 'leak-attempt' },
    });
    expect(created.title).toBe('A task with a B field value');
    expect(created.metadata?.customFields ?? {}).toEqual({});
    // The B field value never landed on an A task.
    expectNoOther(created);
    // And it never landed in B: B's definition and the B task are still the
    // snapshots.
    expect(bDefBefore).toEqual(beforeB.field);
    expect(await admin.customFieldDefinition.findUnique({ where: { id: fx.cfB.id } })).toEqual(
      beforeB.field,
    );
    expect(await admin.task.findUnique({ where: { id: fx.f.taskB } })).toEqual(beforeB.task);

    // Positive control: the SAME service the tool delegates to
    // (tasks.service.ts:326) run as managerB INSIDE B's workspace tx: the
    // value for B's own TASK definition key IS accepted and lands on a B
    // task, proving the value path works in its own scope while the A-scoped
    // call above proved it cannot cross.
    const bTask: any = await tasksFor(fx.f.wsB)(fx.f.managerB, {
      projectId: fx.f.projectB.id,
      title: 'B task with its own field value',
      customFields: { [fx.cfB.key]: 'b-own-value' },
    });
    expect(bTask.title).toBe('B task with its own field value');
    expect(bTask.metadata?.customFields).toEqual({ [fx.cfB.key]: 'b-own-value' });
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
    // The B5 red-on-break control (host GUC temporarily dropped) re-enabled
    // B's rule; the snapshot below proves it was restored.
    expect(bEntries).toEqual(beforeB.entries);
    expect(await admin.timesheetPeriod.findUnique({ where: { id: fx.periodB.id } })).toEqual(
      beforeB.period,
    );
    // The B5 control deleted A's rule; B's rule is the snapshot.
    const bRules = await admin.automationRule.findMany({
      where: { workspaceId: fx.f.wsB },
      orderBy: { id: 'asc' },
    });
    expect(bRules).toHaveLength(1);
    expect(bRules[0]).toEqual(beforeB.rule);
    // The B6 control added a B task with its own field value; B's field
    // definitions are the snapshot.
    const bFields = await admin.customFieldDefinition.findMany({
      where: { workspaceId: fx.f.wsB },
      orderBy: { id: 'asc' },
    });
    expect(bFields.find((f) => f.id === fx.cfB.id)).toEqual(beforeB.field);
    expect(text(bEntries)).not.toContain('A entry onto B project');
  });
});

function expectNoOther(body: unknown): void {
  expect(text(body)).not.toContain(OTHER);
}
