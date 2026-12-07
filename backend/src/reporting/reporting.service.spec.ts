import { ReportingService } from './reporting.service';
import { ProjectStatus, TaskStatus, UserRole, WorkspaceRole } from '@prisma/client';
import { stampEffectiveRole } from '../common/workspace/effective-role';

/**
 * Unit tests for the reporting rollups. workspaceContext.runForUser invokes the
 * callback with a fake tx, so the real aggregation/fold logic runs without a DB.
 * Decimal money fields are passed as strings (how Prisma returns them).
 */

const admin = { id: 'a1', role: 'ADMIN' } as any;
const client = { id: 'c1', role: 'CLIENT' } as any;

function makeService(tx: any) {
  const workspaceContext = {
    runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
  };
  const svc = new ReportingService({} as any, workspaceContext as any);
  return { svc };
}

describe('ReportingService — organizationId (PO-CLIENT-PICK-1 B2/B3)', () => {
  const makeOrgTx = (orgRow: any = { id: 'org-1' }) => ({
    organization: { findFirst: jest.fn(async () => orgRow) },
    project: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
    timeEntry: {
      groupBy: jest.fn(async () => []),
      aggregate: jest.fn(async () => ({ _sum: { billableAmount: '0' } })),
    },
    task: {
      groupBy: jest.fn(async () => []),
      count: jest.fn(async () => 0),
      findMany: jest.fn(async () => []),
    },
  });

  it('portfolio ANDs the client filter into the project query', async () => {
    const tx = makeOrgTx();
    const { svc } = makeService(tx);
    await svc.getPortfolio('ws1', admin, 'org-1');
    // r2 F4: the pick ANDs under `where.AND`, never replaces the visibility
    // fence. For an ADMIN the base fence is empty, so AND: [{}, { org }].
    const where = (tx.project.findMany as jest.Mock).mock.calls[0][0].where;
    expect(where.AND).toContainEqual({ organizationId: 'org-1' });
    expect(tx.organization.findFirst).toHaveBeenCalledWith({
      where: { id: 'org-1', workspaceId: 'ws1' },
      select: { id: true },
    });
  });

  it('portfolio 404s on a client that is not in the active workspace', async () => {
    const { svc } = makeService(makeOrgTx(null));
    await expect(svc.getPortfolio('ws1', admin, 'org-foreign')).rejects.toMatchObject({
      status: 404,
      message: 'Organization not found',
    });
  });

  it('throughput ANDs the client filter into the task + project queries', async () => {
    const tx = makeOrgTx();
    const { svc } = makeService(tx);
    await svc.getThroughput('ws1', admin, { organizationId: 'org-1' });
    const taskCalls = (tx.task.findMany as jest.Mock).mock.calls.map((c: any[]) => c[0]);
    const projectCalls = (tx.project.findMany as jest.Mock).mock.calls.map((c: any[]) => c[0]);
    expect(taskCalls.some((a: any) => a?.where?.project?.organizationId === 'org-1')).toBe(true);
    // r2 F4: the project pick now ANDs under `where.AND` (it must not replace
    // the visibility fence), so look for it in the AND array.
    expect(
      projectCalls.some((a: any) => a?.where?.AND?.some((p: any) => p?.organizationId === 'org-1')),
    ).toBe(true);
  });

  it('throughput 404s on a client that is not in the active workspace', async () => {
    const { svc } = makeService(makeOrgTx(null));
    await expect(
      svc.getThroughput('ws1', admin, { organizationId: 'org-foreign' }),
    ).rejects.toMatchObject({
      status: 404,
    });
  });

  // PO-MCPSCOPE-FU-1: profitability had the same assertClientScopeInTx check
  // (reporting.service.ts:206) but no test pinned it. A client of another
  // workspace must 404 before any timeEntry aggregation runs.
  it('profitability 404s on a client that is not in the active workspace', async () => {
    const tx = makeOrgTx(null);
    const { svc } = makeService(tx);
    await expect(
      svc.getProfitability('ws1', admin, { organizationId: 'org-foreign' }),
    ).rejects.toMatchObject({
      status: 404,
      message: 'Organization not found',
    });
    // The miss is checked on the workspace-pinned tx, naming the workspace.
    expect(tx.organization.findFirst).toHaveBeenCalledWith({
      where: { id: 'org-foreign', workspaceId: 'ws1' },
      select: { id: true },
    });
    // Nothing downstream of the check ran.
    expect(tx.timeEntry.groupBy).not.toHaveBeenCalled();
    expect(tx.project.findMany).not.toHaveBeenCalled();
  });
});

describe('ReportingService.getPortfolio', () => {
  it('rolls up logged vs budget hours, billed vs budget amount, % complete, over-budget + totals', async () => {
    const tx = {
      project: {
        findMany: jest.fn(async () => [
          {
            id: 'p1',
            projectNumber: 'PROJ-1',
            title: 'A',
            status: ProjectStatus.IN_PROGRESS,
            clientName: 'Acme',
            budgetHours: '10',
            budgetAmount: '1000',
          },
        ]),
      },
      timeEntry: {
        groupBy: jest.fn(async (args: any) => {
          // logged-seconds call has no `billable` filter; billed-amount call does.
          if (args.where.billable === true) {
            return [{ projectId: 'p1', _sum: { billableAmount: '1500.00' } }];
          }
          // 14.4h logged = 51840s
          return [
            {
              projectId: 'p1',
              _sum: { roundingAppliedSeconds: 51840, durationSeconds: 51840 },
            },
          ];
        }),
      },
      task: {
        groupBy: jest.fn(async () => [
          { projectId: 'p1', status: TaskStatus.COMPLETED, _count: { _all: 3 } },
          { projectId: 'p1', status: TaskStatus.PENDING, _count: { _all: 1 } },
        ]),
      },
    };
    const { svc } = makeService(tx);

    const out = await svc.getPortfolio('ws1', admin);
    const row = out.projects[0];

    expect(row.loggedHours).toBe(14.4);
    expect(row.pctHours).toBe(144); // 14.4/10
    expect(row.billedAmount).toBe(1500);
    expect(row.pctAmount).toBe(150); // 1500/1000
    expect(row.tasksTotal).toBe(4);
    expect(row.tasksCompleted).toBe(3);
    expect(row.percentComplete).toBe(75);
    expect(row.overBudget).toBe(true);

    expect(out.totals.projects).toBe(1);
    expect(out.totals.activeProjects).toBe(1);
    expect(out.totals.tasksTotal).toBe(4);
    expect(out.totals.tasksCompleted).toBe(3);
    expect(out.totals.loggedHours).toBe(14.4);
    expect(out.totals.billedAmount).toBe(1500);
    expect(out.totals.overBudgetCount).toBe(1);
    expect(out.statusBreakdown).toEqual([{ label: ProjectStatus.IN_PROGRESS, value: 1 }]);
  });

  it('returns empty totals when the workspace has no visible projects', async () => {
    const tx = { project: { findMany: jest.fn(async () => []) } };
    const { svc } = makeService(tx);

    const out = await svc.getPortfolio('ws1', admin);
    expect(out.projects).toEqual([]);
    expect(out.totals.projects).toBe(0);
  });

  it('uses the active workspace membership scope for a staff workspace owner', async () => {
    const projectsFor = (workspacePrefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `${workspacePrefix}-p${index + 1}`,
        projectNumber: `${workspacePrefix.toUpperCase()}-${index + 1}`,
        title: `${workspacePrefix} project ${index + 1}`,
        status: ProjectStatus.IN_PROGRESS,
        clientName: 'Example Firm',
        budgetHours: null,
        budgetAmount: null,
      }));

    const txFor = (projects: any[]) => ({
      project: {
        findMany: jest.fn(async ({ where }: any) => (where?.assignedToId ? [] : projects)),
      },
      timeEntry: { groupBy: jest.fn(async () => []) },
      task: { groupBy: jest.fn(async () => []) },
    });

    const activeWorkspace = txFor(projectsFor('active', 4));
    const otherWorkspace = txFor(projectsFor('other', 1));
    const workspaceContext = {
      hasManagementRole: jest.fn(async () => true),
      runForUser: jest.fn(async (_u: any, fn: (t: any) => any, workspaceId: string) =>
        fn(workspaceId === 'ws-active' ? activeWorkspace : otherWorkspace),
      ),
    };
    const svc = new ReportingService({} as any, workspaceContext as any);
    const workspaceOwner = { id: 'staff-owner', role: UserRole.STAFF } as any;

    const activeReport = await svc.getPortfolio('ws-active', workspaceOwner);
    const otherReport = await svc.getPortfolio('ws-other', workspaceOwner);

    expect(activeReport.totals.projects).toBe(4);
    expect(otherReport.totals.projects).toBe(1);
    expect(workspaceContext.runForUser.mock.calls.map((call) => call[2])).toEqual([
      'ws-active',
      'ws-other',
    ]);
    expect(workspaceContext.hasManagementRole.mock.calls).toEqual([
      [workspaceOwner, 'ws-active'],
      [workspaceOwner, 'ws-other'],
    ]);
  });
});

describe('ReportingService.getProfitability', () => {
  it('computes billable (stored amount), cost basis, margin, and realization', async () => {
    const tx = {
      timeEntry: {
        groupBy: jest.fn(async (args: any) => {
          if (args.where.AND) {
            // billed slice
            return [{ projectId: 'p1', _sum: { billableAmount: '500.00' } }];
          }
          // billable slice: $1000 over 10h (36000s)
          return [
            {
              projectId: 'p1',
              _sum: {
                billableAmount: '1000.00',
                roundingAppliedSeconds: 36000,
                durationSeconds: 36000,
              },
            },
          ];
        }),
        // cost entries: $40/h cost over 10h = $400 cost basis
        findMany: jest.fn(async () => [
          {
            projectId: 'p1',
            costRateApplied: '40',
            roundingAppliedSeconds: 36000,
            durationSeconds: 36000,
          },
        ]),
      },
      project: {
        findMany: jest.fn(async () => [
          { id: 'p1', projectNumber: 'PROJ-1', title: 'A', clientName: 'Acme' },
        ]),
      },
    };
    const { svc } = makeService(tx);

    const out = await svc.getProfitability('ws1', admin, {});
    const row = out.projects[0];

    expect(row.billableAmount).toBe(1000);
    expect(row.billedAmount).toBe(500);
    expect(row.costBasis).toBe(400);
    expect(row.margin).toBe(600); // 1000 - 400
    expect(row.marginPct).toBe(60);
    expect(row.realization).toBe(50); // 500/1000

    expect(out.totals.billableAmount).toBe(1000);
    expect(out.totals.costBasis).toBe(400);
    expect(out.totals.margin).toBe(600);
    expect(out.totals.realization).toBe(50);
  });

  it('omits cost/margin for non-privileged (CLIENT) viewers', async () => {
    const findMany = jest.fn(async () => []);
    const tx = {
      timeEntry: {
        groupBy: jest.fn(async (args: any) =>
          args.where.billed === true
            ? []
            : [
                {
                  projectId: 'p1',
                  _sum: {
                    billableAmount: '200.00',
                    roundingAppliedSeconds: 3600,
                    durationSeconds: 3600,
                  },
                },
              ],
        ),
        findMany,
      },
      project: {
        findMany: jest.fn(async () => [
          { id: 'p1', projectNumber: 'PROJ-1', title: 'A', clientName: 'Acme' },
        ]),
      },
    };
    const { svc } = makeService(tx);

    const out = await svc.getProfitability('ws1', client, {});
    expect(out.projects[0].costBasis).toBeNull();
    expect(out.projects[0].margin).toBeNull();
    expect(out.totals.costBasis).toBeNull();
    // Cost entries are never even queried for a CLIENT.
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe('ReportingService.getThroughput', () => {
  it('buckets completed tasks/projects by ISO week and returns a task status breakdown', async () => {
    const tx = {
      task: {
        findMany: jest.fn(async () => [
          { completedAt: new Date('2026-01-05T00:00:00Z') }, // W02
          { completedAt: new Date('2026-01-06T00:00:00Z') }, // W02
          { completedAt: new Date('2026-01-13T00:00:00Z') }, // W03
        ]),
        groupBy: jest.fn(async () => [
          { status: TaskStatus.COMPLETED, _count: { _all: 3 } },
          { status: TaskStatus.PENDING, _count: { _all: 2 } },
        ]),
      },
      project: {
        findMany: jest.fn(async () => [{ completedAt: new Date('2026-01-05T00:00:00Z') }]),
      },
    };
    const { svc } = makeService(tx);

    const out = await svc.getThroughput('ws1', admin, {
      from: '2026-01-01',
      to: '2026-01-31',
    });

    expect(out.tasksCompleted.total).toBe(3);
    expect(out.tasksCompleted.series).toEqual([
      { label: '2026-W02', value: 2 },
      { label: '2026-W03', value: 1 },
    ]);
    expect(out.projectsCompleted.total).toBe(1);
    expect(out.tasksByStatus).toEqual([
      { label: TaskStatus.COMPLETED, value: 3 },
      { label: TaskStatus.PENDING, value: 2 },
    ]);
  });
});

describe('ReportingService.getThroughput: effective role', () => {
  function throughputTx() {
    return {
      task: {
        findMany: jest.fn(async (_args: any) => []),
        groupBy: jest.fn(async (_args: any) => []),
      },
      project: { findMany: jest.fn(async (_args: any) => []) },
    };
  }

  function makeStaffService(tx: any, managementRole: boolean) {
    const workspaceContext = {
      runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
      hasManagementRole: jest.fn(async () => managementRole),
    };
    return new ReportingService({} as any, workspaceContext as any);
  }

  const period = { from: '2026-01-01', to: '2026-01-31' };

  it('a workspace OWNER who is STAFF globally sees every task and project', async () => {
    const owner = { id: 'o1', role: UserRole.STAFF } as any;
    stampEffectiveRole(owner, WorkspaceRole.OWNER);
    const tx = throughputTx();
    const svc = makeStaffService(tx, true);

    await svc.getThroughput('ws1', owner, period);

    expect(tx.task.findMany.mock.calls[0][0].where.OR).toBeUndefined();
    expect(tx.task.groupBy.mock.calls[0][0].where.OR).toBeUndefined();
    expect(tx.project.findMany.mock.calls[0][0].where.assignedToId).toBeUndefined();
  });

  it('a plain STAFF member still sees only their own tasks and projects', async () => {
    const member = { id: 's1', role: UserRole.STAFF } as any;
    stampEffectiveRole(member, WorkspaceRole.MEMBER);
    const tx = throughputTx();
    const svc = makeStaffService(tx, false);

    await svc.getThroughput('ws1', member, period);

    expect(tx.task.findMany.mock.calls[0][0].where.OR).toEqual(
      expect.arrayContaining([{ assignedToId: 's1' }]),
    );
    expect(tx.project.findMany.mock.calls[0][0].where.assignedToId).toBe('s1');
  });
});

describe('ReportingService.getProfitability claims (MONEY-A r2 F1)', () => {
  it('does not count a claimed entry as billed', async () => {
    const groupBy = jest.fn(async () => []);
    const tx = {
      timeEntry: { groupBy, findMany: jest.fn(async () => []) },
      project: { findMany: jest.fn(async () => []) },
    };
    const { svc } = makeService(tx);
    await svc.getProfitability('ws1', admin, {});
    const billedCall = (groupBy.mock.calls as any[]).map((c) => c[0].where).find((w) => w.AND);
    expect(billedCall.billed).toBeUndefined();
    expect(JSON.stringify(billedCall.AND)).toContain(
      '"NOT":{"invoiceRef":{"startsWith":"claim:"}}',
    );
  });
});

describe('ReportingService.getProfitability with a client picked (r4 N1)', () => {
  // Flatten a where into its conjuncts: the where itself plus every AND child.
  const conjuncts = (w: any): any[] => [w, ...(w?.AND ?? []).flatMap(conjuncts)];

  it.each([
    ['ADMIN', admin],
    ['CLIENT', client],
  ])('%s: the billed slice keeps workspaceId and the client filter under AND', async (_r, who) => {
    const groupBy = jest.fn(async () => []);
    const tx = {
      organization: { findFirst: jest.fn(async () => ({ id: 'org-1' })) },
      timeEntry: { groupBy, findMany: jest.fn(async () => []) },
      project: { findMany: jest.fn(async () => []) },
    };
    const { svc } = makeService(tx);
    await svc.getProfitability('ws1', who, { organizationId: 'org-1' });
    const wheres = (groupBy.mock.calls as any[]).map((c) => c[0].where);
    // The billed slice is the one carrying the invoiced clause.
    const billed = wheres.find((w) => JSON.stringify(w).includes('"billed":true'));
    expect(billed).toBeDefined();
    const parts = conjuncts(billed);
    expect(parts.some((p) => p.workspaceId === 'ws1')).toBe(true);
    expect(parts.some((p) => p.project?.organizationId === 'org-1')).toBe(true);
    expect(parts.some((p) => p.billable === true)).toBe(true);
    if (who === client) {
      // The CLIENT contact fence survives alongside the pick.
      expect(parts.some((p) => p.project?.OR)).toBe(true);
    }
    // Every slice (billable, billed) keeps the pick and the workspace pin.
    for (const w of wheres) {
      expect(conjuncts(w).some((p) => p.workspaceId === 'ws1')).toBe(true);
      expect(conjuncts(w).some((p) => p.project?.organizationId === 'org-1')).toBe(true);
    }
  });
});
