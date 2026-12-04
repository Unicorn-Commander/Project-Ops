import { TasksRecurrenceService } from './tasks-recurrence.service';
import { BUSINESS_TIME_ZONE } from '../common/time/business-time';

/**
 * Unit tests for the recurring-task materializer. `runInWorkspace` is stubbed to
 * invoke the callback with a fake tx, so the real method body runs without a DB.
 */

function makeService(opts: {
  templates?: any[];
  latestInstance?: (args: any) => Promise<any>;
  existingAtOccurrence?: (args: any) => Promise<any>;
  workspaces?: { id: string }[];
  env?: Record<string, string>;
  userFindUnique?: (args: any) => Promise<any>;
  membershipFindUnique?: (args: any) => Promise<any>;
}) {
  const taskCreate = jest.fn(async (a: any) => ({ id: 'inst', ...a.data }));

  // findFirst is used twice with different where-shapes: latest instance
  // (orderBy dueDate desc) and the idempotency probe (where.dueDate set).
  const taskFindFirst = jest.fn(async (args: any) => {
    if (args.orderBy) {
      return opts.latestInstance ? opts.latestInstance(args) : null;
    }
    return opts.existingAtOccurrence ? opts.existingAtOccurrence(args) : null;
  });

  const tx = {
    task: {
      findMany: jest.fn(async () => opts.templates ?? []),
      findFirst: taskFindFirst,
      create: taskCreate,
    },
    // PO-154-P3b: the assignee re-validation (assertAssigneeInWorkspace) does a
    // user lookup plus, when tenancy is enforced, a membership lookup on the tx.
    // Default: the assignee exists and is an ACTIVE member, so the instance
    // keeps the assignee (the existing copy-content test stays green).
    user: {
      findUnique: jest.fn(
        opts.userFindUnique ??
          (async (a: any) => ({ id: a.where.id, keycloakId: `kc-${a.where.id}` })),
      ),
    },
    membership: {
      findUnique: jest.fn(opts.membershipFindUnique ?? (async () => ({ status: 'ACTIVE' }))),
    },
  };

  const prisma = {
    workspace: {
      findMany: jest.fn(async () => opts.workspaces ?? [{ id: 'ws1' }]),
    },
  };

  const workspaceContext = {
    runInWorkspace: jest.fn(async (_ws: string, _uid: any, fn: (t: any) => any) => fn(tx)),
  };

  const configService = { get: (k: string, d: any) => opts.env?.[k] ?? d } as any;
  const svc = new TasksRecurrenceService(prisma as any, workspaceContext as any, configService);
  return { svc, tx, taskCreate, prisma, workspaceContext };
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

describe('TasksRecurrenceService.materializeForWorkspace', () => {
  it('spawns the next instance and copies template content (rule nulled)', async () => {
    const { svc, taskCreate } = makeService({ templates: [baseTemplate] });
    // Anchor = template.dueDate Jun 1; next weekly = Jun 8. now = Jun 8 → due.
    const created = await svc.materializeForWorkspace('ws1', new Date('2026-06-08T09:00:00.000Z'));

    expect(created).toBe(1);
    const data = taskCreate.mock.calls[0][0].data;
    expect(data.recurrenceParentId).toBe('tmpl1');
    expect(data.recurrenceRule).toBeNull();
    expect(data.dueDate.toISOString()).toBe('2026-06-08T09:00:00.000Z');
    expect(data.title).toBe('Weekly report');
    expect(data.projectId).toBe('p1');
    expect(data.priority).toBe('HIGH');
    expect(data.assignedToId).toBe('u-assignee');
    expect(data.estimatedHours).toBe('2.50');
    expect(data.createdById).toBe('u-creator');
    expect(data.workspaceId).toBe('ws1');
    expect(data.metadata).toEqual({ foo: 'bar' });
  });

  it('PO-154-P3b: keeps the assignee when they are still an active member (tenancy on)', async () => {
    const { svc, taskCreate, tx } = makeService({
      templates: [baseTemplate],
      env: { PROJECT_OPS_TENANCY_ENABLED: 'true' },
    });
    const created = await svc.materializeForWorkspace('ws1', new Date('2026-06-08T09:00:00.000Z'));
    expect(created).toBe(1);
    // The shared rule looked the assignee up and confirmed an ACTIVE membership.
    expect(tx.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'u-assignee' } }),
    );
    expect(tx.membership.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userKey_workspaceId: { userKey: 'kc-u-assignee', workspaceId: 'ws1' } },
      }),
    );
    const data = taskCreate.mock.calls[0][0].data;
    expect(data.assignedToId).toBe('u-assignee');
  });

  it('PO-154-P3b: creates the instance UNASSIGNED when the assignee left the workspace', async () => {
    const { svc, taskCreate, tx } = makeService({
      templates: [baseTemplate],
      env: { PROJECT_OPS_TENANCY_ENABLED: 'true' },
      // The membership row is gone (user removed from the workspace): not ACTIVE.
      membershipFindUnique: async () => null,
    });
    const created = await svc.materializeForWorkspace('ws1', new Date('2026-06-08T09:00:00.000Z'));
    expect(created).toBe(1);
    expect(tx.membership.findUnique).toHaveBeenCalledTimes(1);
    const data = taskCreate.mock.calls[0][0].data;
    // Not pointed at the (former) member; the rest of the template content is copied.
    expect(data.assignedToId).toBeNull();
    expect(data.title).toBe('Weekly report');
    expect(data.recurrenceParentId).toBe('tmpl1');
  });

  it('PO-154-P3b: a non-active (REVOKED) membership also yields an unassigned instance', async () => {
    const { svc, taskCreate } = makeService({
      templates: [baseTemplate],
      env: { PROJECT_OPS_TENANCY_ENABLED: 'true' },
      membershipFindUnique: async () => ({ status: 'REVOKED' }),
    });
    const created = await svc.materializeForWorkspace('ws1', new Date('2026-06-08T09:00:00.000Z'));
    expect(created).toBe(1);
    expect(taskCreate.mock.calls[0][0].data.assignedToId).toBeNull();
  });

  it('is idempotent: skips when an instance already exists at the occurrence', async () => {
    const { svc, taskCreate } = makeService({
      templates: [baseTemplate],
      existingAtOccurrence: async () => ({ id: 'already' }),
    });
    const created = await svc.materializeForWorkspace('ws1', new Date('2026-06-08T09:00:00.000Z'));
    expect(created).toBe(0);
    expect(taskCreate).not.toHaveBeenCalled();
  });

  it('anchors on the latest spawned instance, not the template dueDate', async () => {
    const { svc, taskCreate } = makeService({
      templates: [baseTemplate],
      latestInstance: async () => ({ dueDate: new Date('2026-06-08T09:00:00.000Z') }),
    });
    // Latest instance Jun 8 → next weekly Jun 15. now Jun 15 → due.
    const created = await svc.materializeForWorkspace('ws1', new Date('2026-06-15T09:00:00.000Z'));
    expect(created).toBe(1);
    expect(taskCreate.mock.calls[0][0].data.dueDate.toISOString()).toBe('2026-06-15T09:00:00.000Z');
  });

  it('does not spawn when the next occurrence is beyond the look-ahead horizon', async () => {
    const { svc, taskCreate } = makeService({ templates: [baseTemplate] });
    // Anchor Jun 1 → next Jun 8, but now is Jun 1 (a week away, > 1d horizon).
    const created = await svc.materializeForWorkspace('ws1', new Date('2026-06-01T09:00:00.000Z'));
    expect(created).toBe(0);
    expect(taskCreate).not.toHaveBeenCalled();
  });

  it('skips templates whose rule is unparseable/unsupported', async () => {
    const { svc, taskCreate } = makeService({
      templates: [{ ...baseTemplate, recurrenceRule: 'FREQ=YEARLY' }],
    });
    const created = await svc.materializeForWorkspace('ws1', new Date('2026-12-31T00:00:00.000Z'));
    expect(created).toBe(0);
    expect(taskCreate).not.toHaveBeenCalled();
  });
});

describe('TasksRecurrenceService.materializeDueRecurrences (cron entry)', () => {
  it('declares the business timezone on the cron decorator', () => {
    const metadata = Reflect.getMetadata(
      'SCHEDULE_CRON_OPTIONS',
      TasksRecurrenceService.prototype.materializeDueRecurrences,
    );

    expect(metadata).toEqual(expect.objectContaining({ timeZone: BUSINESS_TIME_ZONE }));
  });

  it('iterates active workspaces via the control-plane read', async () => {
    const { svc, prisma, workspaceContext } = makeService({
      workspaces: [{ id: 'wsA' }, { id: 'wsB' }],
      templates: [],
    });
    await svc.materializeDueRecurrences(new Date('2026-06-08T09:00:00.000Z'));
    expect(prisma.workspace.findMany).toHaveBeenCalledWith({
      where: { status: 'active' },
      select: { id: true },
    });
    expect(workspaceContext.runInWorkspace).toHaveBeenCalledTimes(2);
  });

  it('isolates a failing workspace and continues', async () => {
    const { svc, workspaceContext } = makeService({
      workspaces: [{ id: 'wsA' }, { id: 'wsB' }],
      templates: [],
    });
    // PO-SW-3b: the failing workspace now gets TWO attempts (retry in a new
    // tx); both fail, then the sweep moves on to wsB.
    (workspaceContext.runInWorkspace as jest.Mock)
      .mockRejectedValueOnce(new Error('boom'))
      .mockRejectedValueOnce(new Error('boom again'))
      .mockImplementationOnce(async (_ws: string, _uid: any, fn: (t: any) => any) =>
        fn({ task: { findMany: async () => [] } }),
      );
    // Should not throw despite wsA failing both times.
    await expect(
      svc.materializeDueRecurrences(new Date('2026-06-08T09:00:00.000Z')),
    ).resolves.toBeUndefined();
  });

  it('PO-SW-3b: retries a failed workspace pass once in a new transaction', async () => {
    const { svc, tx, workspaceContext } = makeService({
      workspaces: [{ id: 'wsA' }],
      templates: [baseTemplate],
    });
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
    const log = jest.spyOn((svc as any).logger, 'log').mockImplementation(() => undefined);
    // First pass (wsA) throws; the retry (same ws, fresh runInWorkspace) passes.
    (workspaceContext.runInWorkspace as jest.Mock)
      .mockRejectedValueOnce(new Error('connection reset by peer'))
      .mockImplementation(async (_ws: string, _uid: any, fn: (t: any) => any) => fn(tx));

    await expect(
      svc.materializeDueRecurrences(new Date('2026-06-08T09:00:00.000Z')),
    ).resolves.toBeUndefined();

    // One pass per attempt for wsA: initial + one retry in a NEW transaction.
    expect(workspaceContext.runInWorkspace).toHaveBeenCalledTimes(2);
    expect(workspaceContext.runInWorkspace).toHaveBeenNthCalledWith(
      1,
      'wsA',
      '',
      expect.any(Function),
    );
    expect(workspaceContext.runInWorkspace).toHaveBeenNthCalledWith(
      2,
      'wsA',
      '',
      expect.any(Function),
    );
    // WARN (redacted) on the first failure, then a successful second pass.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('ws=wsA');
    expect(warn.mock.calls[0][0]).toContain('connection reset by peer');
    // Summary counts mean "after retry": 1 spawned (the retry), 0 failures.
    expect(log).toHaveBeenCalledWith(
      'Recurrence sweep: 1 workspace(s), 1 instance(s) spawned, 0 failure(s)',
    );
  });

  it('PO-SW-3b: counts one failure (ERROR logged once) when the retry also throws', async () => {
    const { svc, tx, workspaceContext } = makeService({
      workspaces: [{ id: 'wsA' }, { id: 'wsB' }],
      templates: [baseTemplate],
    });
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);
    const log = jest.spyOn((svc as any).logger, 'log').mockImplementation(() => undefined);
    // wsA fails both attempts; wsB succeeds on its first pass.
    (workspaceContext.runInWorkspace as jest.Mock)
      .mockRejectedValueOnce(new Error('connection reset by peer'))
      .mockRejectedValueOnce(new Error('connection reset by peer'))
      .mockImplementation(async (_ws: string, _uid: any, fn: (t: any) => any) => fn(tx));

    await expect(
      svc.materializeDueRecurrences(new Date('2026-06-08T09:00:00.000Z')),
    ).resolves.toBeUndefined();

    // wsA: initial + retry (both failed); wsB: exactly one pass.
    expect(workspaceContext.runInWorkspace).toHaveBeenCalledTimes(3);
    // One failure counted; the existing ERROR line logged exactly once.
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toContain('Recurrence materialization failed for ws=wsA');
    expect(error.mock.calls[0][0]).toContain('connection reset by peer');
    expect(warn).toHaveBeenCalledTimes(1);
    // Summary: 1 spawned (wsB), 1 failure (wsA after retry).
    expect(log).toHaveBeenCalledWith(
      'Recurrence sweep: 2 workspace(s), 1 instance(s) spawned, 1 failure(s)',
    );
  });

  it('PO-SW-3b: a workspace that succeeds first time is passed exactly once', async () => {
    const { svc, workspaceContext } = makeService({
      workspaces: [{ id: 'wsA' }, { id: 'wsB' }],
      templates: [baseTemplate],
    });
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);

    await expect(
      svc.materializeDueRecurrences(new Date('2026-06-08T09:00:00.000Z')),
    ).resolves.toBeUndefined();

    expect(workspaceContext.runInWorkspace).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('ends the run cleanly (ERROR log) when the workspace list read fails (PO-SILENT-5)', async () => {
    const { svc, prisma, workspaceContext } = makeService({ workspaces: [] });
    const dbError = new Error('connection reset by peer');
    (prisma.workspace.findMany as jest.Mock).mockRejectedValueOnce(dbError);
    const error = jest.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);

    await expect(svc.materializeDueRecurrences()).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledWith(expect.stringContaining('could not list workspaces'));
    expect(error.mock.calls[0][0]).toContain('connection reset by peer');
    // The sweep stops before any per-workspace pass.
    expect(workspaceContext.runInWorkspace).not.toHaveBeenCalled();
  });
});
