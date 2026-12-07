import { UserRole, WorkspaceRole } from '@prisma/client';
import { DashboardService } from './dashboard.service';
import { stampEffectiveRole } from '../common/workspace/effective-role';

/**
 * Unit tests for DashboardService.getProjectBreakdown (audit fix).
 *
 * Replaces the frontend `?limit=1000` fetch-then-bucket pattern with a DB-side
 * `groupBy`. These tests assert the response shape ({ byStatus, byPriority }),
 * that the counts come from groupBy (not a row fetch), and that role narrowing
 * is applied (CLIENT only sees own-created projects).
 */

function makeService(groupByImpl: (args: any) => Promise<any[]>) {
  const groupBy = jest.fn(async (args: any) => groupByImpl(args));
  const tx = { project: { groupBy } };

  const workspaceContext = {
    runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
  };

  const svc = new DashboardService({} as any, workspaceContext as any);
  return { svc, groupBy };
}

const admin = { id: 'u1', role: UserRole.ADMIN, email: 'a@x.co' } as any;
const client = { id: 'c1', role: UserRole.CLIENT, email: 'c@x.co' } as any;
/** A customer org owner: STAFF globally, OWNER of the active workspace. */
const ownerStaff = (() => {
  const u = { id: 'o1', role: UserRole.STAFF, email: 'o@x.co' } as any;
  stampEffectiveRole(u, WorkspaceRole.OWNER);
  return u;
})();
const plainStaff = (() => {
  const u = { id: 's1', role: UserRole.STAFF, email: 's@x.co' } as any;
  stampEffectiveRole(u, WorkspaceRole.MEMBER);
  return u;
})();

describe('DashboardService — date-only upcoming bounds', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  function makeOverviewService() {
    const projectCount = jest.fn(async (..._args: any[]) => 0);
    const documentCount = jest.fn(async (..._args: any[]) => 0);
    const userCount = jest.fn(async (..._args: any[]) => 0);
    const tx = {
      project: { count: projectCount },
      document: { count: documentCount },
      user: { count: userCount },
      // admin/manager user count goes through the memberships join (bc94a66)
      membership: { findMany: jest.fn(async (..._args: any[]) => []) },
    };
    const workspaceContext = {
      runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
    };
    const svc = new DashboardService({} as any, workspaceContext as any);
    return { svc, projectCount };
  }

  it('keeps a project due today in the overview upcoming count', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-10-16T12:00:00.000Z')); // 08:00 ET
    const { svc, projectCount } = makeOverviewService();

    await svc.getOverview('ws1', admin);

    const upcoming = projectCount.mock.calls.find(([args]) => args.where?.dueDate);
    expect(upcoming?.[0].where.dueDate).toEqual({
      gte: new Date('2026-10-16T00:00:00.000Z'),
      lt: new Date('2026-10-24T00:00:00.000Z'),
    });
  });

  it('keeps a project due today in the upcoming due-date list', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-10-16T12:00:00.000Z')); // 08:00 ET
    const findMany = jest.fn(async (..._args: any[]) => []);
    const tx = { project: { findMany } };
    const workspaceContext = {
      runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
    };
    const svc = new DashboardService({} as any, workspaceContext as any);

    await svc.getUpcomingDueDates('ws1', 7, admin);

    expect(findMany.mock.calls[0][0].where.dueDate).toEqual({
      gte: new Date('2026-10-16T00:00:00.000Z'),
      lt: new Date('2026-10-24T00:00:00.000Z'),
    });
  });
});

describe('DashboardService.getProjectBreakdown', () => {
  it('returns counts grouped by status and priority', async () => {
    const { svc, groupBy } = makeService(async (args) => {
      if (args.by[0] === 'status') {
        return [
          { status: 'NEW', _count: 3 },
          { status: 'COMPLETED', _count: 7 },
        ];
      }
      return [{ priority: 'HIGH', _count: 5 }];
    });

    const out = await svc.getProjectBreakdown('ws1', admin);

    expect(out).toEqual({
      byStatus: [
        { status: 'NEW', count: 3 },
        { status: 'COMPLETED', count: 7 },
      ],
      byPriority: [{ priority: 'HIGH', count: 5 }],
    });
    // counts come from groupBy (no findMany row pull), once per dimension
    expect(groupBy).toHaveBeenCalledTimes(2);
  });

  it('narrows by role for a CLIENT (own-created projects only)', async () => {
    const { svc, groupBy } = makeService(async () => []);

    await svc.getProjectBreakdown('ws1', client);

    // both groupBy calls carry the CLIENT role filter + pinned workspaceId
    for (const call of groupBy.mock.calls) {
      expect(call[0].where).toEqual({ createdById: 'c1', workspaceId: 'ws1' });
    }
  });

  it('applies no role filter for ADMIN', async () => {
    const { svc, groupBy } = makeService(async () => []);

    await svc.getProjectBreakdown('ws1', admin);

    for (const call of groupBy.mock.calls) {
      expect(call[0].where).toEqual({ workspaceId: 'ws1' });
    }
  });

  it('applies no role filter for a workspace OWNER who is STAFF globally (effective ADMIN)', async () => {
    const { svc, groupBy } = makeService(async () => []);

    await svc.getProjectBreakdown('ws1', ownerStaff);

    expect(groupBy).toHaveBeenCalledTimes(2);
    for (const call of groupBy.mock.calls) {
      expect(call[0].where).toEqual({ workspaceId: 'ws1' });
    }
  });

  it('still narrows a plain STAFF member to assigned projects', async () => {
    const { svc, groupBy } = makeService(async () => []);

    await svc.getProjectBreakdown('ws1', plainStaff);

    for (const call of groupBy.mock.calls) {
      expect(call[0].where).toEqual({ assignedToId: 's1', workspaceId: 'ws1' });
    }
  });
});

describe('DashboardService.getOverview: effective role', () => {
  function makeOverviewService() {
    const projectCount = jest.fn(async (..._args: any[]) => 0);
    const tx = {
      project: { count: projectCount },
      document: { count: jest.fn(async (..._args: any[]) => 0) },
      user: { count: jest.fn(async (..._args: any[]) => 0) },
      membership: { findMany: jest.fn(async (..._args: any[]) => []) },
    };
    const workspaceContext = {
      runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
    };
    const svc = new DashboardService({} as any, workspaceContext as any);
    return { svc, projectCount, tx };
  }

  it('gives a STAFF-global workspace OWNER the workspace totals, not only assigned items', async () => {
    const { svc, projectCount, tx } = makeOverviewService();

    await svc.getOverview('ws1', ownerStaff);

    expect(projectCount).toHaveBeenCalled();
    for (const [args] of projectCount.mock.calls) {
      expect(args.where?.assignedToId).toBeUndefined();
    }
    // The admin/manager-only user count ran for them too.
    expect(tx.membership.findMany).toHaveBeenCalled();
  });

  it('keeps a plain STAFF member on their assigned projects', async () => {
    const { svc, projectCount, tx } = makeOverviewService();

    await svc.getOverview('ws1', plainStaff);

    for (const [args] of projectCount.mock.calls) {
      expect(args.where?.assignedToId).toBe('s1');
    }
    expect(tx.membership.findMany).not.toHaveBeenCalled();
  });

  it('PO-REMOVE-5: the seat count queries ACTIVE members only (a REVOKED tombstone is not a seat)', async () => {
    const { svc, tx } = makeOverviewService();

    await svc.getOverview('ws1', ownerStaff);

    expect(tx.membership.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: 'ACTIVE' }) }),
    );
  });
});

describe('DashboardService — CLIENT-role masking on full-row project summaries', () => {
  const projectRow = () => ({
    id: 'p1',
    projectNumber: 'PROJ-1',
    title: 'Order Pad',
    metadata: {
      quote: {
        customer_ops_quote_id: 'q-1',
        number: 'Q-2026-0001',
        version: 1,
        share_url: 'https://customers.example.dev/q/tok',
        schedule_ids: ['sched-1'],
      },
    },
    defaultBillRate: '150.0000',
    budgetAmount: '4300.00',
    budgetHours: '40',
    billingNotes: 'Quote Q-2026-0001 v1',
  });

  function makeListService(findManyImpl: (args: any) => Promise<any[]>) {
    const findMany = jest.fn(async (args: any) => findManyImpl(args));
    const tx = { project: { findMany } };
    const workspaceContext = {
      runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
    };
    const svc = new DashboardService({} as any, workspaceContext as any);
    return { svc, findMany };
  }

  it('getRecentProjects strips commercial columns + quote ids for a CLIENT', async () => {
    const { svc, findMany } = makeListService(async () => [projectRow()]);
    const out: any = await svc.getRecentProjects(
      { project: { findMany } } as any,
      'ws1',
      10,
      client,
    );
    const p = out[0];
    expect(p).not.toHaveProperty('defaultBillRate');
    expect(p).not.toHaveProperty('budgetAmount');
    expect(p).not.toHaveProperty('budgetHours');
    expect(p).not.toHaveProperty('billingNotes');
    expect(JSON.stringify(p)).not.toContain('customer_ops_quote_id');
    expect(JSON.stringify(p)).not.toContain('sched-1');
  });

  it('getRecentProjects leaves full rows for an ADMIN', async () => {
    const { svc, findMany } = makeListService(async () => [projectRow()]);
    const out: any = await svc.getRecentProjects(
      { project: { findMany } } as any,
      'ws1',
      10,
      admin,
    );
    expect(out[0].defaultBillRate).toBe('150.0000');
    expect(out[0].metadata.quote.customer_ops_quote_id).toBe('q-1');
  });

  it('getUpcomingDueDates strips commercial columns + quote ids for a CLIENT', async () => {
    const { svc } = makeListService(async () => [projectRow()]);
    const out: any = await svc.getUpcomingDueDates('ws1', 7, client);
    const p = out[0];
    expect(p).not.toHaveProperty('defaultBillRate');
    expect(p).not.toHaveProperty('budgetAmount');
    expect(p).not.toHaveProperty('billingNotes');
    expect(JSON.stringify(p)).not.toContain('customer_ops_quote_id');
  });
});

describe('DashboardService.getMonthlyStats — business-month boundaries', () => {
  it('uses New York midnight through the next New York month start', async () => {
    const count = jest.fn(async (..._args: any[]) => 0);
    const tx = {
      project: { count },
      document: { count },
      comment: { count },
    };
    const workspaceContext = {
      runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
    };
    const service = new DashboardService({} as any, workspaceContext as any);

    await service.getMonthlyStats('ws1', admin, 2026, 10);

    for (const call of count.mock.calls) {
      const args: any = call[0];
      expect(args.where.workspaceId).toBe('ws1');
      const field = Object.keys(args.where).find((k) => k !== 'workspaceId') as string;
      expect(args.where[field]).toEqual({
        gte: new Date('2026-10-01T04:00:00.000Z'),
        lt: new Date('2026-11-01T04:00:00.000Z'),
      });
    }
  });
});

describe('PO-B93-3: dashboard services pin workspaceId in every where clause', () => {
  it('getRecentActivity pins workspaceId in the auditLog query', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const tx = { auditLog: { findMany } };
    const workspaceContext = {
      runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
    };
    const svc = new DashboardService({} as any, workspaceContext as any);

    await svc.getRecentActivity('ws1', admin, 20);

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: [
            { workspaceId: 'ws1' },
            { OR: [{ projectId: null }, { project: { workspaceId: 'ws1' } }] },
          ],
        },
      }),
    );
  });

  it('getUserActivity pins workspaceId in every count query', async () => {
    const projectCount = jest.fn().mockResolvedValue(0);
    const commentCount = jest.fn().mockResolvedValue(0);
    const documentCount = jest.fn().mockResolvedValue(0);
    const tx = {
      project: { count: projectCount },
      comment: { count: commentCount },
      document: { count: documentCount },
    };
    const workspaceContext = {
      runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
    };
    const svc = new DashboardService({} as any, workspaceContext as any);

    await svc.getUserActivity('ws1', admin);

    for (const mock of [projectCount, commentCount, documentCount]) {
      for (const call of mock.mock.calls) {
        expect((call[0] as any).where.workspaceId).toBe('ws1');
      }
    }
  });
});
