import { TasksRecurrenceService } from './tasks-recurrence.service';

/**
 * F92 r2: the acceptance test from the review list. Written first and run
 * against the PRE-4d616d0 code (it passed there: the drift does not exist,
 * 4d616d0 is reverted). It stays as the regression pin.
 */

function makeService(opts: { templates?: any[]; latestInstance?: (args: any) => Promise<any> }) {
  const taskCreate = jest.fn(async (a: any) => ({ id: 'inst', ...a.data }));
  const taskFindFirst = jest.fn(async (args: any) => {
    if (args.orderBy) {
      return opts.latestInstance ? opts.latestInstance(args) : null;
    }
    return null;
  });
  const tx = {
    task: {
      findMany: jest.fn(async () => opts.templates ?? []),
      findFirst: taskFindFirst,
      create: taskCreate,
    },
    // PO-154-P3b: the assignee re-validation (assertAssigneeInWorkspace) does a
    // user lookup plus, when tenancy is enforced, a membership lookup on the tx.
    // The template's assignee is present and ACTIVE, so the instance keeps the
    // assignee and this spec proves what it proved before the re-validation.
    user: {
      findUnique: jest.fn(async (a: any) => ({ id: a.where.id, keycloakId: `kc-${a.where.id}` })),
    },
    membership: {
      findUnique: jest.fn(async () => ({ status: 'ACTIVE' })),
    },
  };
  const prisma = { workspace: { findMany: jest.fn(async () => [{ id: 'ws1' }]) } };
  const workspaceContext = {
    runInWorkspace: jest.fn(async (_ws: string, _uid: any, fn: (t: any) => any) => fn(tx)),
  };
  const configService = { get: (k: string, d: any) => process.env[k] ?? d } as any;
  const svc = new TasksRecurrenceService(prisma as any, workspaceContext as any, configService);
  return { svc, taskCreate };
}

const baseTemplate = {
  id: 'tmpl1',
  workspaceId: 'ws1',
  projectId: 'p1',
  title: 'Weekly report',
  description: 'do it',
  type: 'TASK',
  status: 'PENDING',
  priority: 'HIGH',
  assignedToId: 'u-assignee',
  estimatedHours: '2.50',
  createdById: 'u-creator',
  recurrenceRule: 'FREQ=WEEKLY;INTERVAL=1',
  recurrenceParentId: null,
  dueDate: new Date('2026-06-01T09:00:00.000Z'),
  metadata: { foo: 'bar' },
  createdAt: new Date('2026-05-01T00:00:00.000Z'),
};

describe('F92-recurrence-anchor (acceptance: a late completion keeps the grid)', () => {
  it('a late completion does not shift the next due date', async () => {
    // Weekly series starting Mon Jun 1. The Jun 8 instance was completed 3
    // days late (on Jun 11). The next instance must still be due Mon Jun 15,
    // the on-grid weekly step after the latest materialized occurrence.
    const { svc, taskCreate } = makeService({
      templates: [baseTemplate],
      latestInstance: async () => ({ dueDate: new Date('2026-06-08T09:00:00.000Z') }),
    });
    const created = await svc.materializeForWorkspace('ws1', new Date('2026-06-15T09:00:00.000Z'));
    expect(created).toBe(1);
    expect(taskCreate.mock.calls[0][0].data.dueDate.toISOString()).toBe('2026-06-15T09:00:00.000Z');
  });
});
