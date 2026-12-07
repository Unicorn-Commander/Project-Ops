import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { TasksService } from './tasks.service';
import { TaskDependencyType, TaskStatus, UserRole, WorkspaceRole } from '@prisma/client';
import { DependencyDirection } from './dto/create-task-dependency.dto';
import { TaskSortBy, TaskSortDir } from './dto/query-tasks.dto';
import { resolveField } from '../automations/automation-conditions';
import { createHash } from 'crypto';

/**
 * Unit tests for the Push B task features: subtasks, dependency cycle
 * prevention, list search/sort/window, and the `task.comment.created` emit.
 *
 * Mirrors the suite test style (see comments.service.spec.ts): the service is
 * constructed with hand-rolled mocks and `workspaceContext.runForUser` simply
 * invokes the callback with a fake tx, so we exercise the real method bodies
 * without a DB.
 */

const user = { id: 'u1', email: 'a@x.co', role: 'ADMIN' } as any;

function flattenAnd(where: any): any[] {
  return where?.AND ? where.AND.flatMap(flattenAnd) : [where];
}

/**
 * Build a service whose fake tx is backed by the supplied stubs.
 * `taskFindUnique` resolves task-existence reads; `depFindMany` drives the
 * cycle-walk (called with `{ where: { successorId: { in: [...] } } }`).
 */
function makeService(opts: {
  taskFindUnique?: (args: any) => Promise<any>;
  taskFindMany?: (args: any) => Promise<any[]>;
  taskCount?: () => Promise<number>;
  taskCreate?: (args: any) => Promise<any>;
  taskUpdate?: (args: any) => Promise<any>;
  userFindUnique?: (args: any) => Promise<any>;
  membershipFindUnique?: (args: any) => Promise<any>;
  membershipFindFirst?: (args: any) => Promise<any>;
  env?: Record<string, string>;
  taskCommentCreate?: (args: any) => Promise<any>;
  taskCommentFindUnique?: (args: any) => Promise<any>;
  taskCommentFindMany?: (args: any) => Promise<any[]>;
  taskCommentUpdate?: (args: any) => Promise<any>;
  taskCommentDelete?: (args: any) => Promise<any>;
  projectFindUnique?: (args: any) => Promise<any>;
  projectFindFirst?: (args: any) => Promise<any>;
  depFindMany?: (args: any) => Promise<any[]>;
  depFindUnique?: (args: any) => Promise<any>;
  depCreate?: (args: any) => Promise<any>;
  depDelete?: (args: any) => Promise<any>;
  validateValues?: (tx: any, ws: string, entity: string, incoming: any) => Promise<any>;
  hasManagementRole?: (user: any, workspaceId: string) => Promise<boolean>;
  projectCaller?: (user: any, workspaceId: string) => Promise<any>;
  queryRaw?: (like: string) => Promise<Array<{ id: string }>>;
  taskFindFirst?: (args: any) => Promise<any>;
  auditLog?: (args: any) => Promise<any>;
  orgFindFirst?: (args: any) => Promise<any>;
  prisma?: any;
}) {
  const tx: any = {
    // The MCP prefix resolver runs a parameterized LIKE through $queryRaw on
    // the workspace tx (RLS applies). Default: no prefix rows match.
    $queryRaw: jest.fn(opts.queryRaw ?? (async () => [] as Array<{ id: string }>)),
    // PO-CLIENT-PICK-1 B3: the client filter must name an org of this workspace.
    organization: {
      findFirst: jest.fn(opts.orgFindFirst ?? (async () => ({ id: 'org-1' }))),
    },
    project: {
      findUnique: jest.fn(opts.projectFindUnique ?? (async () => ({ id: 'p1' }))),
      findFirst: jest.fn(opts.projectFindFirst ?? (async () => null)),
    },
    user: {
      findUnique: jest.fn(opts.userFindUnique ?? (async () => ({ id: 'u-assignee' }))),
    },
    // Assignee membership of the request workspace. Default: an ACTIVE member.
    membership: {
      findUnique: jest.fn(opts.membershipFindUnique ?? (async () => ({ status: 'ACTIVE' }))),
      findFirst: jest.fn(opts.membershipFindFirst ?? (async () => ({ userKey: 'someone' }))),
    },
    task: {
      findUnique: jest.fn(opts.taskFindUnique ?? (async () => ({ id: 't' }))),
      findMany: jest.fn(opts.taskFindMany ?? (async () => [])),
      findFirst: jest.fn(
        opts.taskFindFirst ?? opts.taskFindUnique ?? (async () => ({ projectId: 'p1' })),
      ),
      count: jest.fn(opts.taskCount ?? (async () => 0)),
      create: jest.fn(opts.taskCreate ?? (async (a: any) => ({ id: 'new', ...a.data }))),
      update: jest.fn(opts.taskUpdate ?? (async (a: any) => ({ id: a.where.id, ...a.data }))),
    },
    taskComment: {
      create: jest.fn(
        opts.taskCommentCreate ?? (async () => ({ id: 'c1', content: 'hello', author: {} })),
      ),
      findUnique: jest.fn(
        opts.taskCommentFindUnique ?? (async () => ({ id: 'c1', authorId: 'u1', taskId: 'task1' })),
      ),
      findMany: jest.fn(opts.taskCommentFindMany ?? (async () => [])),
      update: jest.fn(
        opts.taskCommentUpdate ?? (async (a: any) => ({ id: a.where.id, ...a.data, author: {} })),
      ),
      delete: jest.fn(opts.taskCommentDelete ?? (async () => ({}))),
    },
    taskDependency: {
      findMany: jest.fn(opts.depFindMany ?? (async () => [])),
      findUnique: jest.fn(opts.depFindUnique ?? (async () => null)),
      findFirst: jest.fn(opts.depFindUnique ?? (async () => null)),
      create: jest.fn(opts.depCreate ?? (async (a: any) => ({ id: 'd1', ...a.data }))),
      delete: jest.fn(opts.depDelete ?? (async () => ({}))),
      deleteMany: jest.fn(opts.depDelete ?? (async () => ({ count: 1 }))),
    },
  };

  const workspaceContext: any = {
    runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
  };
  if (opts.hasManagementRole) {
    workspaceContext.hasManagementRole = jest.fn(opts.hasManagementRole);
  }
  if (opts.projectCaller) {
    workspaceContext.projectCaller = jest.fn(opts.projectCaller);
  }
  const emit = jest.fn();
  const audit = { log: jest.fn(opts.auditLog ?? (async () => null)) };
  const customFields = opts.validateValues
    ? { validateValues: jest.fn(opts.validateValues) }
    : undefined;

  const svc = new TasksService(
    (opts.prisma ?? {}) as any,
    workspaceContext as any,
    {} as any, // emailService
    { get: (k: string, d: any) => opts.env?.[k] ?? d } as any, // configService
    { emit } as any, // eventEmitter
    customFields as any, // CustomFieldsValidator (optional)
    audit as any, // AuditService (optional)
  );

  return { svc, tx, emit, customFields, audit, workspaceContext };
}

describe('TasksService.create — workspace guard', () => {
  it.each([undefined, '', '   '])(
    'rejects workspace %p before membership or Prisma access',
    async (workspaceId) => {
      const prismaCall = jest.fn();
      const prisma = { $transaction: prismaCall, membership: { findFirst: prismaCall } };
      const { svc, workspaceContext } = makeService({
        prisma,
        projectCaller: async () => {
          throw new Error('membership lookup reached');
        },
      });

      await expect(
        svc.create(workspaceId as string, user, { projectId: 'p1', title: 'Task' } as any),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(workspaceContext.projectCaller).not.toHaveBeenCalled();
      expect(workspaceContext.runForUser).not.toHaveBeenCalled();
      expect(prismaCall).not.toHaveBeenCalled();
    },
  );
});

describe('TasksService.createInTx — subtask parent validation', () => {
  it('rejects a parent task that does not exist', async () => {
    // project resolves (default); parent lookup (tx.task.findUnique) returns null.
    const { svc, tx } = makeService({ taskFindUnique: async () => null });

    await expect(
      svc.createInTx(tx as any, 'ws1', user, {
        projectId: 'p1',
        title: 'child',
        parentTaskId: 'missing',
      } as any),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects a parent in a different project', async () => {
    const { svc, tx } = makeService({
      taskFindUnique: async () => ({ id: 'parent', projectId: 'OTHER' }),
    });

    await expect(
      svc.createInTx(tx as any, 'ws1', user, {
        projectId: 'p1',
        title: 'child',
        parentTaskId: 'parent',
      } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts a parent in the same project', async () => {
    const { svc, tx } = makeService({
      taskFindUnique: async () => ({ id: 'parent', projectId: 'p1' }),
    });

    await expect(
      svc.createInTx(tx as any, 'ws1', user, {
        projectId: 'p1',
        title: 'child',
        parentTaskId: 'parent',
      } as any),
    ).resolves.toBeDefined();
    expect(tx.task.create).toHaveBeenCalled();
  });
});

describe('TasksService acceptance pin', () => {
  const digest = (block: string) => createHash('sha256').update(block).digest('hex');
  const firstPin = digest('ACCEPTANCE: ship the report\nReview it with the team.');

  it('pins the normalized ACCEPTANCE paragraph on create and returns it on GET', async () => {
    let saved: any;
    const { svc } = makeService({
      taskCreate: async ({ data }) => (saved = { id: 't1', ...data }),
      taskFindUnique: async () => saved,
      depFindMany: async () => [],
    });
    const created = await svc.create('ws1', user, {
      projectId: 'p1',
      title: 'Review',
      description:
        'Context\n\nACCEPTANCE: ship the report\r\n  Review it with the team.  \r\n\r\nOther text',
      metadata: { acceptancePin: 'caller supplied', other: true },
    } as any);

    expect((created.metadata as any).acceptancePin).toBe(firstPin);
    expect((created.metadata as any).acceptancePinnedAt).toEqual(expect.any(String));
    expect((created.metadata as any).other).toBe(true);
    const fetched = await svc.findOne('ws1', user, 't1');
    expect((fetched.metadata as any).acceptancePin).toBe(firstPin);
  });

  it('leaves a task without an ACCEPTANCE paragraph unpinned', async () => {
    const { svc, tx } = makeService({});
    await svc.create('ws1', user, {
      projectId: 'p1',
      title: 'Review',
      description: 'No criteria yet',
      metadata: { acceptancePin: 'caller supplied' },
    } as any);
    expect((tx.task.create as jest.Mock).mock.calls[0][0].data.metadata).toBeUndefined();
  });

  it('keeps the pin and its timestamp when only other text changes', async () => {
    const metadata = { acceptancePin: firstPin, acceptancePinnedAt: '2026-01-01T00:00:00.000Z' };
    const { svc, tx, audit } = makeService({
      taskFindUnique: async () => ({
        id: 't1',
        projectId: 'p1',
        createdById: user.id,
        status: TaskStatus.PENDING,
        description: 'ACCEPTANCE: ship the report\nReview it with the team.',
        metadata,
      }),
      taskUpdate: async ({ data }) => ({
        id: 't1',
        projectId: 'p1',
        status: TaskStatus.PENDING,
        metadata,
        ...data,
      }),
    });
    const result = await svc.update(
      'ws1',
      user,
      't1',
      {
        description: 'New context\n\nACCEPTANCE: ship the report\nReview it with the team.',
        metadata: { other: true, acceptancePin: 'forged' },
      } as any,
      UserRole.ADMIN,
    );
    expect(result.metadata as any).toEqual({ other: true, ...metadata });
    expect(audit.log).not.toHaveBeenCalled();
    expect((tx.task.update as jest.Mock).mock.calls[0][0].data.metadata.acceptancePin).toBe(
      firstPin,
    );
  });

  it('updates the pin and writes a same-transaction audit row when acceptance changes', async () => {
    const metadata = { acceptancePin: firstPin, acceptancePinnedAt: '2026-01-01T00:00:00.000Z' };
    const { svc, tx, audit } = makeService({
      taskFindUnique: async () => ({
        id: 't1',
        projectId: 'p1',
        createdById: user.id,
        status: TaskStatus.PENDING,
        description: 'ACCEPTANCE: ship the report\nReview it with the team.',
        metadata,
      }),
      taskUpdate: async ({ data }) => ({
        id: 't1',
        projectId: 'p1',
        status: TaskStatus.PENDING,
        ...data,
      }),
    });
    const result = await svc.update(
      'ws1',
      user,
      't1',
      {
        description: 'ACCEPTANCE: ship the revised report',
      } as any,
      UserRole.ADMIN,
    );
    const nextPin = digest('ACCEPTANCE: ship the revised report');
    expect((result.metadata as any).acceptancePin).toBe(nextPin);
    expect((result.metadata as any).acceptancePinnedAt).not.toBe(metadata.acceptancePinnedAt);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws1',
        userId: user.id,
        resource: 'Task',
        resourceId: 't1',
        details: {
          event: 'acceptance_changed_after_creation',
          message: 'acceptance changed after creation',
          oldPin: firstPin,
          newPin: nextPin,
          editor: user.id,
        },
      }),
      tx,
    );
  });

  it('pins the block the first time it is given without calling it a change', async () => {
    const { svc, audit } = makeService({
      taskFindUnique: async () => ({
        id: 't1',
        projectId: 'p1',
        createdById: user.id,
        status: TaskStatus.PENDING,
        description: 'Draft only',
        metadata: null,
      }),
      taskUpdate: async ({ data }) => ({
        id: 't1',
        projectId: 'p1',
        status: TaskStatus.PENDING,
        ...data,
      }),
    });
    const result = await svc.update(
      'ws1',
      user,
      't1',
      {
        description: 'ACCEPTANCE: ship the report\nReview it with the team.',
      } as any,
      UserRole.ADMIN,
    );
    expect((result.metadata as any).acceptancePin).toBe(firstPin);
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('clears the pin and audits removal of an ACCEPTANCE paragraph', async () => {
    const { svc, tx, audit } = makeService({
      taskFindUnique: async () => ({
        id: 't1',
        projectId: 'p1',
        createdById: user.id,
        status: TaskStatus.PENDING,
        description: 'ACCEPTANCE: ship the report\nReview it with the team.',
        metadata: { acceptancePin: firstPin, acceptancePinnedAt: '2026-01-01T00:00:00.000Z' },
      }),
      taskUpdate: async ({ data }) => ({
        id: 't1',
        projectId: 'p1',
        status: TaskStatus.PENDING,
        ...data,
      }),
    });
    await svc.update('ws1', user, 't1', { description: 'Criteria removed' } as any, UserRole.ADMIN);
    expect((tx.task.update as jest.Mock).mock.calls[0][0].data.metadata).toBeDefined();
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        details: expect.objectContaining({ oldPin: firstPin, newPin: null }),
      }),
      tx,
    );
  });
});

describe('TasksService.findAll — search / window / sort', () => {
  it('builds an ILIKE OR over title+description and a due-date window', async () => {
    const { svc, tx } = makeService({});
    await svc.findAll('ws1', user, {
      search: 'design',
      dueAfter: '2026-01-01T00:00:00Z',
      dueBefore: '2026-12-31T00:00:00Z',
    });
    const args = (tx.task.findMany as jest.Mock).mock.calls[0][0];
    const parts = flattenAnd(args.where);
    expect(parts.find((part) => part.OR)?.OR).toEqual([
      { title: { contains: 'design', mode: 'insensitive' } },
      { description: { contains: 'design', mode: 'insensitive' } },
    ]);
    expect(parts.find((part) => part.dueDate)?.dueDate.gte).toEqual(
      new Date('2026-01-01T00:00:00Z'),
    );
    expect(parts.find((part) => part.dueDate)?.dueDate.lt).toEqual(
      new Date('2026-12-31T00:00:00Z'),
    );
  });

  it('honors explicit sortBy/sortDir with a stable id tiebreaker', async () => {
    const { svc, tx } = makeService({});
    await svc.findAll('ws1', user, {
      sortBy: TaskSortBy.dueDate,
      sortDir: TaskSortDir.asc,
    });
    const args = (tx.task.findMany as jest.Mock).mock.calls[0][0];
    expect(args.orderBy).toEqual([{ dueDate: 'asc' }, { id: 'asc' }]);
  });

  it('keeps the historical default order when no sort is given', async () => {
    const { svc, tx } = makeService({});
    await svc.findAll('ws1', user, {});
    const args = (tx.task.findMany as jest.Mock).mock.calls[0][0];
    expect(args.orderBy).toEqual([{ priority: 'desc' }, { dueDate: 'asc' }, { createdAt: 'desc' }]);
  });

  it('clamps an oversized take to 100 and filters by parentTaskId', async () => {
    const { svc, tx } = makeService({});
    await svc.findAll('ws1', user, { take: 100000, parentTaskId: 'parent-1' });
    const args = (tx.task.findMany as jest.Mock).mock.calls[0][0];
    expect(args.take).toBe(100);
    expect(flattenAnd(args.where)).toContainEqual({ parentTaskId: 'parent-1' });
    expect(args.include._count.select.subtasks).toEqual({ where: { workspaceId: 'ws1' } });
  });

  it('computes isBlocked for a page with one batched dependency query', async () => {
    const { svc, tx } = makeService({
      taskFindMany: async () => [{ id: 't1', title: 'Successor', status: TaskStatus.PENDING }],
      depFindMany: async (args: any) =>
        args.where?.successorId?.in
          ? [{ successorId: 't1', predecessor: { status: TaskStatus.PENDING } }]
          : [],
    });

    const result: any = await svc.findAll('ws1', user, {});

    expect(result.data[0].isBlocked).toBe(true);
    expect((tx.taskDependency.findMany as jest.Mock).mock.calls).toHaveLength(1);
  });

  describe('organizationId (PO-CLIENT-PICK-1 B1/B3)', () => {
    it('ANDs the client filter into the where without touching the guest fence', async () => {
      const { svc, tx } = makeService({});
      await svc.findAll('ws1', user, { organizationId: 'org-1' });
      const args = (tx.task.findMany as jest.Mock).mock.calls[0][0];
      expect(flattenAnd(args.where)).toContainEqual({ project: { organizationId: 'org-1' } });
      expect(flattenAnd(args.where)).toContainEqual({ workspaceId: 'ws1' });
      expect(flattenAnd(args.where)).toContainEqual({ project: { workspaceId: 'ws1' } });
      expect((tx.organization.findFirst as jest.Mock).mock.calls[0][0]).toEqual({
        where: { id: 'org-1', workspaceId: 'ws1' },
        select: { id: true },
      });
    });

    it('404s on a client that is not in the active workspace', async () => {
      const { svc } = makeService({ orgFindFirst: async () => null });
      await expect(
        svc.findAll('ws1', user, { organizationId: 'org-foreign' }),
      ).rejects.toMatchObject({ status: 404, message: 'Organization not found' });
    });

    it('my-tasks accepts the client filter, foreign id still 404s', async () => {
      const { svc, tx } = makeService({});
      await svc.getUserTasks('ws1', user, user.id, 'org-1');
      const args = (tx.task.findMany as jest.Mock).mock.calls[0][0];
      expect(args.where.assignedToId).toBe(user.id);
      // PO-RLSONLY-2E round 2: ONE merged project filter, workspace + org.
      expect(args.where.project).toEqual({ organizationId: 'org-1', workspaceId: 'ws1' });
      const foreign = makeService({ orgFindFirst: async () => null }).svc;
      await expect(foreign.getUserTasks('ws1', user, user.id, 'org-foreign')).rejects.toMatchObject(
        { status: 404 },
      );
    });

    it('overdue accepts the client filter', async () => {
      const { svc, tx } = makeService({});
      await svc.getOverdueTasks('ws1', user, 'org-1');
      const args = (tx.task.findMany as jest.Mock).mock.calls[0][0];
      // PO-RLSONLY-2E round 2: ONE merged project filter, workspace + org.
      expect(args.where.project).toEqual({ organizationId: 'org-1', workspaceId: 'ws1' });
      expect(args.where.dueDate).toBeDefined();
    });

    it('r2 F6: a guest keeps the project fence ANDed with the client filter', async () => {
      const guestFence = { members: { some: { userKey: 'kc-guest' } } };
      const guest = { id: 'u-guest', role: 'STAFF' } as any;
      const guestCaller = {
        id: 'u-guest',
        role: 'STAFF',
        userKey: 'kc-guest',
        workspaceRole: WorkspaceRole.GUEST,
        workspaceActive: true,
      };
      const { svc, tx } = makeService({
        projectCaller: async () => guestCaller,
      });
      await svc.findAll('ws1', guest, { organizationId: 'org-1' });
      const where = (tx.task.findMany as jest.Mock).mock.calls[0][0].where;
      // The guest fence must SURVIVE the client filter (both under AND). The
      // org filter merges into the (base) task row; the fence is its own AND
      // element. A regression to `where.project = { organizationId }` (dropping
      // the fence) fails this test.
      expect(where.project).toBeUndefined();
      expect(flattenAnd(where)).toContainEqual({ project: guestFence });
      expect(flattenAnd(where)).toContainEqual({ project: { organizationId: 'org-1' } });
    });

    it('r2 F6: my-tasks keeps a guest fence ANDed with the client filter', async () => {
      const guestFence = { members: { some: { userKey: 'kc-guest' } } };
      const guest = { id: 'u-guest', role: 'STAFF' } as any;
      const guestCaller = {
        id: 'u-guest',
        role: 'STAFF',
        userKey: 'kc-guest',
        workspaceRole: WorkspaceRole.GUEST,
        workspaceActive: true,
      };
      const { svc, tx } = makeService({
        projectCaller: async () => guestCaller,
      });
      await svc.getUserTasks('ws1', guest, guest.id, 'org-1');
      const where = (tx.task.findMany as jest.Mock).mock.calls[0][0].where;
      expect(where.project).toBeUndefined();
      expect(flattenAnd(where)).toContainEqual({ project: guestFence });
      expect(flattenAnd(where)).toContainEqual(
        expect.objectContaining({ project: { organizationId: 'org-1', workspaceId: 'ws1' } }),
      );
    });
  });

  it('returns openBlockers and isBlocked on REST task detail', async () => {
    const { svc } = makeService({
      taskFindUnique: async () => ({ id: 't1', title: 'Successor', status: TaskStatus.PENDING }),
      depFindMany: async (args: any) =>
        args.where?.successorId === 't1'
          ? [{ predecessor: { id: 'p1', title: 'Predecessor', status: TaskStatus.IN_PROGRESS } }]
          : [],
    });

    await expect(svc.findOne('ws1', user, 't1')).resolves.toMatchObject({
      isBlocked: true,
      openBlockers: [{ id: 'p1', title: 'Predecessor', status: TaskStatus.IN_PROGRESS }],
    });
  });
});

describe('TasksService.findOne — comment author shape', () => {
  it('selects only the minimal global user identity fields', async () => {
    const taskId = '11111111-1111-4111-8111-111111111111';
    const { svc, tx } = makeService({
      taskFindFirst: async () => ({ id: taskId, projectId: 'p1', comments: [] }),
    });

    await svc.findOne('ws1', user, taskId);

    expect((tx.task.findFirst as jest.Mock).mock.calls[0][0].include.comments).toEqual(
      expect.objectContaining({
        include: {
          author: {
            select: { id: true, email: true, firstName: true, lastName: true },
          },
        },
      }),
    );
  });
});

describe('TasksService.addDependency — cycle prevention', () => {
  it('rejects a self-dependency', async () => {
    const { svc } = makeService({
      taskFindUnique: async () => ({ id: 't1' }),
    });
    await expect(
      svc.addDependency('ws1', user, 't1', {
        taskId: 't1',
        direction: DependencyDirection.DEPENDS_ON,
      } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects an edge that would close a cycle', async () => {
    // Existing edge: A depends on B (predecessor B → successor A), i.e. for
    // successor A the predecessor is B. Now we try to make B depend on A
    // (DEPENDS_ON on URL task B, other = A → predecessor A → successor B).
    // Walk from predecessor A following successor→predecessors: A's parents...
    // we must reach successor B. Existing edges where successorId === A yield B.
    const { svc } = makeService({
      taskFindUnique: async () => ({ id: 'x' }),
      depFindMany: async (args: any) => {
        const ids: string[] = args.where.successorId.in;
        if (ids.includes('A')) return [{ predecessorId: 'B' }];
        return [];
      },
    });
    await expect(
      svc.addDependency('ws1', user, 'B', {
        taskId: 'A',
        direction: DependencyDirection.DEPENDS_ON,
      } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('allows a non-cyclic edge and stamps workspace + creator', async () => {
    const { svc, tx } = makeService({
      taskFindUnique: async () => ({ id: 'x' }),
      depFindMany: async () => [], // no existing edges → no cycle
    });
    await svc.addDependency('ws1', user, 'B', {
      taskId: 'A',
      direction: DependencyDirection.DEPENDS_ON,
      type: TaskDependencyType.START_TO_START,
    } as any);
    const createArgs = (tx.taskDependency.create as jest.Mock).mock.calls[0][0];
    // DEPENDS_ON: URL task B is successor, other A is predecessor.
    expect(createArgs.data.predecessorId).toBe('A');
    expect(createArgs.data.successorId).toBe('B');
    expect(createArgs.data.workspaceId).toBe('ws1');
    expect(createArgs.data.createdById).toBe('u1');
    expect(createArgs.data.type).toBe(TaskDependencyType.START_TO_START);
  });

  it('rejects an endpoint from another workspace', async () => {
    const { svc } = makeService({
      taskFindUnique: async (args: any) =>
        args.where.id === 'foreign'
          ? { id: 'foreign', workspaceId: 'ws-other' }
          : { id: 'local', workspaceId: 'ws1' },
    });

    await expect(
      svc.addDependency('ws1', user, 'local', {
        taskId: 'foreign',
        direction: DependencyDirection.DEPENDS_ON,
      } as any),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('maps BLOCKS direction to (predecessor=urlTask, successor=other)', async () => {
    const { svc, tx } = makeService({
      taskFindUnique: async () => ({ id: 'x' }),
      depFindMany: async () => [],
    });
    await svc.addDependency('ws1', user, 'B', {
      taskId: 'A',
      direction: DependencyDirection.BLOCKS,
    } as any);
    const createArgs = (tx.taskDependency.create as jest.Mock).mock.calls[0][0];
    expect(createArgs.data.predecessorId).toBe('B');
    expect(createArgs.data.successorId).toBe('A');
  });
});

describe('TasksService.removeDependency', () => {
  it('404s when the dependency is not attached to the URL task', async () => {
    const { svc } = makeService({
      depFindUnique: async () => ({
        id: 'd1',
        predecessorId: 'other1',
        successorId: 'other2',
      }),
    });
    await expect(svc.removeDependency('ws1', user, 'taskX', 'd1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('deletes when the dependency belongs to the URL task', async () => {
    const { svc, tx } = makeService({
      depFindUnique: async () => ({
        id: 'd1',
        predecessorId: 'taskX',
        successorId: 'other',
      }),
    });
    await svc.removeDependency('ws1', user, 'taskX', 'd1');
    expect(tx.taskDependency.deleteMany).toHaveBeenCalledWith({
      where: {
        id: 'd1',
        workspaceId: 'ws1',
        predecessor: { workspaceId: 'ws1' },
        successor: { workspaceId: 'ws1' },
      },
    });
  });
});

describe('TasksService.addComment — domain event', () => {
  it('emits task.comment.created with the expected payload after commit', async () => {
    const { svc, emit } = makeService({
      taskFindUnique: async () => ({ id: 'task1', assignedToId: 'u9', title: 'Ship it' }),
      taskCommentCreate: async () => ({
        id: 'comment1',
        content: 'hey @bob',
        author: { id: 'u1' },
      }),
    });

    await svc.addComment('ws1', user, 'task1', { content: 'hey @bob' } as any);

    expect(emit).toHaveBeenCalledWith('task.comment.created', {
      workspaceId: 'ws1',
      taskId: 'task1',
      commentId: 'comment1',
      authorId: 'u1',
      assignedToId: 'u9',
      title: 'Ship it',
      content: 'hey @bob',
    });
  });

  it('does NOT emit if the task is missing (create never runs)', async () => {
    const { svc, emit } = makeService({
      taskFindUnique: async () => null,
    });
    await expect(
      svc.addComment('ws1', user, 'missing', { content: 'x' } as any),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(emit).not.toHaveBeenCalled();
  });
});

describe('TasksService.updateComment / removeComment — ownership', () => {
  it('author can update their own comment', async () => {
    const { svc, tx } = makeService({
      taskCommentFindUnique: async () => ({ id: 'c1', authorId: 'u1', taskId: 't1' }),
      taskCommentUpdate: async (a: any) => ({
        id: 'c1',
        content: a.data.content,
        author: { id: 'u1' },
      }),
    });
    const author = { id: 'u1', role: UserRole.STAFF } as any;
    const out = await svc.updateComment('ws1', author, 'c1', 'edited');
    expect(out.content).toBe('edited');
    expect(tx.taskComment.update).toHaveBeenCalled();
  });

  it('non-author STAFF cannot update', async () => {
    const { svc } = makeService({
      taskCommentFindUnique: async () => ({ id: 'c1', authorId: 'other', taskId: 't1' }),
    });
    await expect(
      svc.updateComment('ws1', { id: 'u1', role: UserRole.STAFF } as any, 'c1', 'x'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('ADMIN can update any comment', async () => {
    const { svc } = makeService({
      taskCommentFindUnique: async () => ({ id: 'c1', authorId: 'other', taskId: 't1' }),
      taskCommentUpdate: async () => ({ id: 'c1', content: 'admin-edit', author: {} }),
    });
    const out = await svc.updateComment(
      'ws1',
      { id: 'admin', role: UserRole.ADMIN } as any,
      'c1',
      'admin-edit',
    );
    expect(out.content).toBe('admin-edit');
  });

  it("MANAGER can delete but not update others' comments", async () => {
    const { svc, tx } = makeService({
      taskCommentFindUnique: async () => ({ id: 'c1', authorId: 'other', taskId: 't1' }),
    });
    const manager = { id: 'm1', role: UserRole.MANAGER } as any;
    await expect(svc.updateComment('ws1', manager, 'c1', 'nope')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    const del = await svc.removeComment('ws1', manager, 'c1');
    expect(del).toEqual({ deleted: true, commentId: 'c1', taskId: 't1' });
    expect(tx.taskComment.delete).toHaveBeenCalledWith({ where: { id: 'c1', workspaceId: 'ws1' } });
  });

  it('non-author STAFF cannot delete', async () => {
    const { svc } = makeService({
      taskCommentFindUnique: async () => ({ id: 'c1', authorId: 'other', taskId: 't1' }),
    });
    await expect(
      svc.removeComment('ws1', { id: 'u1', role: UserRole.STAFF } as any, 'c1'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('404 when comment missing', async () => {
    const { svc } = makeService({
      taskCommentFindUnique: async () => null,
    });
    await expect(svc.updateComment('ws1', user, 'missing', 'x')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(svc.removeComment('ws1', user, 'missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Wave 2: domain events
// ───────────────────────────────────────────────────────────────────────────

function emittedPayload(emit: jest.Mock, name: string) {
  const call = emit.mock.calls.find((c) => c[0] === name);
  return call ? call[1] : undefined;
}

describe('TasksService.create — task.created / task.assigned events', () => {
  it('emits task.created after commit with the documented payload', async () => {
    const { svc, emit } = makeService({
      taskCreate: async () => ({ id: 'task1', projectId: 'p1', assignedToId: null }),
    });
    await svc.create('ws1', user, { projectId: 'p1', title: 'x' } as any);
    expect(emittedPayload(emit, 'task.created')).toEqual({
      workspaceId: 'ws1',
      taskId: 'task1',
      projectId: 'p1',
      actorId: 'u1',
      task: { id: 'task1', projectId: 'p1', assignedToId: null },
    });
    expect(emittedPayload(emit, 'task.assigned')).toBeUndefined();
  });

  it('also emits task.assigned when created with an assignee', async () => {
    const { svc, emit } = makeService({
      taskCreate: async () => ({ id: 'task1', projectId: 'p1', assignedToId: 'u9' }),
    });
    await svc.create('ws1', user, {
      projectId: 'p1',
      title: 'x',
      assignedToId: 'u9',
    } as any);
    expect(emittedPayload(emit, 'task.assigned')).toEqual({
      workspaceId: 'ws1',
      taskId: 'task1',
      assignedToId: 'u9',
      actorId: 'u1',
      task: { id: 'task1', projectId: 'p1', assignedToId: 'u9' },
    });
  });
});

describe('TasksService.createInTx — completedAt stamping on create', () => {
  it('stamps completedAt when a task is created with status COMPLETED', async () => {
    const { svc, tx } = makeService({});
    await svc.createInTx(tx as any, 'ws1', user, {
      projectId: 'p1',
      title: 'Done on arrival',
      status: TaskStatus.COMPLETED,
    } as any);
    expect((tx.task.create as jest.Mock).mock.calls[0][0].data.completedAt).toBeInstanceOf(Date);
  });

  it('leaves completedAt null when a task is created PENDING', async () => {
    const { svc, tx } = makeService({});
    await svc.createInTx(tx as any, 'ws1', user, {
      projectId: 'p1',
      title: 'Fresh',
      status: TaskStatus.PENDING,
    } as any);
    expect((tx.task.create as jest.Mock).mock.calls[0][0].data.completedAt).toBeNull();
  });
});

describe('TasksService.updateStatus — status_changed / completed events', () => {
  it('emits status_changed (and completed) when transitioning to COMPLETED', async () => {
    const { svc, emit } = makeService({
      taskFindUnique: async () => ({ id: 't1', status: 'IN_PROGRESS', projectId: 'p1' }),
      taskUpdate: async () => ({
        id: 't1',
        status: 'COMPLETED',
        projectId: 'p1',
        assignedToId: 'u9',
      }),
    });
    await svc.updateStatus('ws1', user, 't1', 'COMPLETED' as any);

    expect(emittedPayload(emit, 'task.status_changed')).toEqual({
      workspaceId: 'ws1',
      taskId: 't1',
      projectId: 'p1',
      fromStatus: 'IN_PROGRESS',
      toStatus: 'COMPLETED',
      actorId: 'u1',
      assignedToId: 'u9',
      task: { id: 't1', status: 'COMPLETED', projectId: 'p1', assignedToId: 'u9' },
    });
    expect(emittedPayload(emit, 'task.completed')).toEqual({
      workspaceId: 'ws1',
      taskId: 't1',
      projectId: 'p1',
      actorId: 'u1',
      task: { id: 't1', status: 'COMPLETED', projectId: 'p1', assignedToId: 'u9' },
    });
  });

  it('emits status_changed but NOT completed for a non-completed transition', async () => {
    const { svc, emit } = makeService({
      taskFindUnique: async () => ({ id: 't1', status: 'PENDING', projectId: 'p1' }),
      taskUpdate: async () => ({ id: 't1', status: 'IN_PROGRESS', projectId: 'p1' }),
    });
    await svc.updateStatus('ws1', user, 't1', 'IN_PROGRESS' as any);
    expect(emittedPayload(emit, 'task.status_changed')).toBeDefined();
    expect(emittedPayload(emit, 'task.completed')).toBeUndefined();
  });

  it('does NOT emit when the status is unchanged', async () => {
    const { svc, emit } = makeService({
      taskFindUnique: async () => ({ id: 't1', status: 'IN_PROGRESS', projectId: 'p1' }),
      taskUpdate: async () => ({ id: 't1', status: 'IN_PROGRESS', projectId: 'p1' }),
    });
    await svc.updateStatus('ws1', user, 't1', 'IN_PROGRESS' as any);
    expect(emit).not.toHaveBeenCalled();
  });
});

describe('TasksService dependency blocking and completion overrides', () => {
  const blocker = {
    predecessor: { id: 'pred-1', title: 'Finish the predecessor', status: TaskStatus.PENDING },
  };

  function blockedService(overrides: Parameters<typeof makeService>[0] = {}) {
    return makeService({
      taskFindUnique: async () => ({
        id: 't1',
        status: TaskStatus.IN_PROGRESS,
        projectId: 'p1',
        createdById: 'u1',
        assignedToId: null,
      }),
      taskUpdate: async (args: any) => ({
        id: 't1',
        projectId: 'p1',
        assignedToId: null,
        ...args.data,
      }),
      depFindMany: async (args: any) => (args.where?.successorId === 't1' ? [blocker] : []),
      ...overrides,
    });
  }

  it('returns 409 with the open blockers instead of completing', async () => {
    const { svc, tx } = blockedService();

    let error: any;
    try {
      await svc.updateStatus('ws1', user, 't1', TaskStatus.COMPLETED);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getStatus()).toBe(409);
    expect(error.getResponse()).toMatchObject({
      openBlockers: [{ id: 'pred-1', title: 'Finish the predecessor', status: TaskStatus.PENDING }],
    });
    expect(tx.task.update).not.toHaveBeenCalled();
  });

  it('does not treat a CANCELLED predecessor as an open blocker', async () => {
    const { svc, tx } = blockedService({
      depFindMany: async (args: any) =>
        args.where?.successorId === 't1'
          ? [{ predecessor: { id: 'pred-1', title: 'Cancelled', status: TaskStatus.CANCELLED } }]
          : [],
    });

    await expect(svc.updateStatus('ws1', user, 't1', TaskStatus.COMPLETED)).resolves.toBeDefined();
    expect(tx.task.update).toHaveBeenCalled();
  });

  it('allows a workspace MANAGER override and audits the named blockers', async () => {
    const manager = { ...user, role: UserRole.MANAGER } as any;
    const { svc, audit } = blockedService({
      hasManagementRole: async () => true,
    });

    await svc.updateStatus('ws1', manager, 't1', TaskStatus.COMPLETED, true);

    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws1',
        userId: manager.id,
        resource: 'Task',
        resourceId: 't1',
        details: expect.objectContaining({
          event: 'dependency_completion_override',
          blockers: [{ id: 'pred-1', title: 'Finish the predecessor', status: TaskStatus.PENDING }],
        }),
      }),
    );
  });

  it('refuses an override from a workspace MEMBER', async () => {
    const member = { ...user, role: UserRole.STAFF } as any;
    const { svc, tx } = blockedService({
      hasManagementRole: async () => false,
    });

    await expect(
      svc.updateStatus('ws1', member, 't1', TaskStatus.COMPLETED, true),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(tx.task.update).not.toHaveBeenCalled();
  });

  it('applies the same gate to the generic REST update path', async () => {
    const { svc, tx } = blockedService();
    await expect(
      svc.update('ws1', user, 't1', { status: TaskStatus.COMPLETED } as any, UserRole.ADMIN),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.task.update).not.toHaveBeenCalled();
  });

  it('applies the same gate to markComplete', async () => {
    const { svc, tx } = blockedService();
    await expect(svc.markComplete('ws1', user, 't1')).rejects.toBeInstanceOf(ConflictException);
    expect(tx.task.update).not.toHaveBeenCalled();
  });
});

describe('TasksService.markComplete — completed event', () => {
  it('emits status_changed + completed when not already completed', async () => {
    const { svc, emit } = makeService({
      taskFindUnique: async () => ({ id: 't1', status: 'PENDING', projectId: 'p1' }),
      taskUpdate: async () => ({ id: 't1', status: 'COMPLETED', projectId: 'p1' }),
    });
    await svc.markComplete('ws1', user, 't1');
    expect(emittedPayload(emit, 'task.status_changed')?.toStatus).toBe('COMPLETED');
    expect(emittedPayload(emit, 'task.completed')).toBeDefined();
  });

  it('does NOT re-emit when the task was already COMPLETED', async () => {
    const { svc, emit } = makeService({
      taskFindUnique: async () => ({ id: 't1', status: 'COMPLETED', projectId: 'p1' }),
      taskUpdate: async () => ({ id: 't1', status: 'COMPLETED', projectId: 'p1' }),
    });
    await svc.markComplete('ws1', user, 't1');
    expect(emit).not.toHaveBeenCalled();
  });
});

describe('TasksService.assignTask — task.assigned event', () => {
  it('emits task.assigned when the assignee changes', async () => {
    const { svc, emit } = makeService({
      taskFindUnique: async () => ({ id: 't1', assignedToId: null }),
      taskUpdate: async () => ({
        id: 't1',
        assignedToId: 'u9',
        project: {},
        assignedTo: { email: null },
        createdBy: null,
      }),
    });
    await svc.assignTask('ws1', user, 't1', 'u9');
    expect(emittedPayload(emit, 'task.assigned')).toEqual({
      workspaceId: 'ws1',
      taskId: 't1',
      assignedToId: 'u9',
      actorId: 'u1',
      task: expect.objectContaining({ id: 't1', assignedToId: 'u9' }),
    });
  });

  it('does NOT emit when re-assigning to the same user', async () => {
    const { svc, emit } = makeService({
      taskFindUnique: async () => ({ id: 't1', assignedToId: 'u9' }),
      taskUpdate: async () => ({
        id: 't1',
        assignedToId: 'u9',
        project: {},
        assignedTo: { email: null },
        createdBy: null,
      }),
    });
    await svc.assignTask('ws1', user, 't1', 'u9');
    expect(emittedPayload(emit, 'task.assigned')).toBeUndefined();
  });
});

describe('TasksService.update — events + assignee change', () => {
  it('emits status_changed + completed and stamps completedAt on transition', async () => {
    const { svc, emit, tx } = makeService({
      taskFindUnique: async () => ({
        id: 't1',
        status: 'IN_PROGRESS',
        projectId: 'p1',
        createdById: 'u1',
        assignedToId: 'u1',
      }),
      taskUpdate: async (a: any) => ({ id: 't1', status: 'COMPLETED', projectId: 'p1', ...a.data }),
    });
    await svc.update('ws1', user, 't1', { status: 'COMPLETED' } as any, 'ADMIN' as any);
    expect(emittedPayload(emit, 'task.status_changed')?.fromStatus).toBe('IN_PROGRESS');
    expect(emittedPayload(emit, 'task.completed')).toBeDefined();
    // completedAt stamped when transitioning into COMPLETED.
    expect((tx.task.update as jest.Mock).mock.calls[0][0].data.completedAt).toBeInstanceOf(Date);
  });

  it('emits task.assigned when update changes the assignee', async () => {
    const { svc, emit } = makeService({
      taskFindUnique: async () => ({
        id: 't1',
        status: 'PENDING',
        projectId: 'p1',
        createdById: 'u1',
        assignedToId: null,
      }),
      taskUpdate: async (a: any) => ({ id: 't1', status: 'PENDING', projectId: 'p1', ...a.data }),
    });
    await svc.update('ws1', user, 't1', { assignedToId: 'u9' } as any, 'ADMIN' as any);
    expect(emittedPayload(emit, 'task.assigned')?.assignedToId).toBe('u9');
  });
});

describe('TasksService.update — PO-FENCE-1b cross-project move clears parentTaskId', () => {
  const taskWithParent = {
    id: 't1',
    status: 'IN_PROGRESS',
    projectId: 'p1',
    createdById: 'u1',
    assignedToId: 'u1',
    parentTaskId: 'parent-1',
  };

  it('clears parentTaskId when a task is moved to another project', async () => {
    const { svc, tx } = makeService({
      taskFindUnique: async () => taskWithParent,
      projectFindFirst: async (args: any) => (args.where?.id === 'p2' ? { id: 'p2' } : null),
    });
    await svc.update('ws1', user, 't1', { projectId: 'p2' } as any, 'ADMIN' as any);
    expect(tx.task.findFirst).toHaveBeenCalledWith({
      where: { id: 'parent-1', workspaceId: 'ws1' },
      select: { projectId: true },
    });
    expect((tx.task.update as jest.Mock).mock.calls[0][0].data.parentTaskId).toBeNull();
  });

  it('keeps parentTaskId when the update is not a project move', async () => {
    const { svc, tx } = makeService({
      taskFindUnique: async () => taskWithParent,
    });
    await svc.update('ws1', user, 't1', { title: 'New title' } as any, 'ADMIN' as any);
    const data = (tx.task.update as jest.Mock).mock.calls[0][0].data;
    expect(data.parentTaskId).toBeUndefined();
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Wave 2: custom-field values merged into metadata.customFields
// ───────────────────────────────────────────────────────────────────────────

describe('TasksService — customFields validation + merge', () => {
  it('validates via CustomFieldsService and merges into metadata.customFields on create', async () => {
    const { svc, tx, customFields } = makeService({
      validateValues: async (_tx, _ws, _entity, incoming) => ({ ...incoming, normalized: true }),
    });
    await svc.create('ws1', user, {
      projectId: 'p1',
      title: 'x',
      metadata: { existing: 1 },
      customFields: { tier: 'gold' },
    } as any);

    expect(customFields!.validateValues).toHaveBeenCalledWith(tx, 'ws1', 'TASK', { tier: 'gold' });
    const data = (tx.task.create as jest.Mock).mock.calls[0][0].data;
    // Preserves other metadata keys, nests normalized values under customFields,
    // and does NOT leak the raw `customFields` DTO key into the Prisma data.
    expect(data.metadata).toEqual({
      existing: 1,
      customFields: { tier: 'gold', normalized: true },
    });
    expect(data.customFields).toBeUndefined();
  });

  it('throws BadRequest if customFields given but no CustomFieldsService is wired', async () => {
    const { svc } = makeService({}); // no validateValues → service undefined
    await expect(
      svc.create('ws1', user, {
        projectId: 'p1',
        title: 'x',
        customFields: { tier: 'gold' },
      } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('leaves metadata untouched when customFields is absent', async () => {
    const { svc, tx } = makeService({});
    await svc.create('ws1', user, {
      projectId: 'p1',
      title: 'x',
      metadata: { a: 1 },
    } as any);
    expect((tx.task.create as jest.Mock).mock.calls[0][0].data.metadata).toEqual({ a: 1 });
  });
});

describe('TasksService — CLIENT-role quote metadata masking', () => {
  const client = { id: 'c1', email: 'client@x.co', role: UserRole.CLIENT } as any;
  const staff = { id: 'u1', email: 'a@x.co', role: UserRole.ADMIN } as any;
  const TASK_META = {
    quote: {
      customer_ops_quote_id: 'q-1',
      customer_ops_line_id: 'line-9',
      number: 'Q-2026-0001',
      version: 1,
      line_kind: 'milestone',
      position: 2,
      weeks: 3,
      option_group: 'hosting',
    },
    customFields: { score: 1 },
  };

  it('findOne strips quote foreign ids from metadata for a CLIENT caller', async () => {
    const { svc } = makeService({
      taskFindUnique: async () => ({ id: 't1', metadata: TASK_META }),
    });
    const out: any = await svc.findOne('ws1', client, 't1');
    expect(out.metadata.quote).toEqual({
      number: 'Q-2026-0001',
      version: 1,
      line_kind: 'milestone',
      position: 2,
      weeks: 3,
    });
    expect(JSON.stringify(out)).not.toContain('customer_ops_quote_id');
    expect(JSON.stringify(out)).not.toContain('customer_ops_line_id');
  });

  it('findOne leaves metadata intact for a STAFF caller', async () => {
    const { svc } = makeService({
      taskFindUnique: async () => ({ id: 't1', metadata: TASK_META }),
    });
    const out: any = await svc.findOne('ws1', staff, 't1');
    expect(out.metadata).toEqual(TASK_META);
  });

  it('findAll masks every task in the page for a CLIENT caller', async () => {
    const { svc } = makeService({
      taskFindMany: async () => [
        { id: 't1', metadata: TASK_META },
        { id: 't2', metadata: TASK_META },
      ],
      taskCount: async () => 2,
    });
    const out: any = await svc.findAll('ws1', client, {});
    for (const t of out.data) {
      expect(t.metadata.quote.customer_ops_quote_id).toBeUndefined();
      expect(t.metadata.quote.customer_ops_line_id).toBeUndefined();
    }
  });

  it('getProjectTasks masks every task for a CLIENT caller', async () => {
    const { svc } = makeService({
      taskFindMany: async () => [{ id: 't1', metadata: TASK_META }],
    });
    const out: any = await svc.getProjectTasks('ws1', client, 'p1');
    expect(out[0].metadata.quote.customer_ops_quote_id).toBeUndefined();
    expect(out[0].metadata.quote.customer_ops_line_id).toBeUndefined();
  });

  it('getUserTasks masks every task for a CLIENT caller (my-tasks + user/:userId)', async () => {
    const { svc } = makeService({
      taskFindMany: async () => [{ id: 't1', metadata: TASK_META }],
    });
    const out: any = await svc.getUserTasks('ws1', client, 'c1');
    expect(out[0].metadata.quote.customer_ops_quote_id).toBeUndefined();
    expect(out[0].metadata.quote.customer_ops_line_id).toBeUndefined();
  });

  it('getUserTasks leaves metadata intact for a STAFF caller', async () => {
    const { svc } = makeService({
      taskFindMany: async () => [{ id: 't1', metadata: TASK_META }],
    });
    const out: any = await svc.getUserTasks('ws1', staff, 'c1');
    expect(out[0].metadata).toEqual(TASK_META);
  });

  it('getOverdueTasks masks every task for a CLIENT caller', async () => {
    const { svc } = makeService({
      taskFindMany: async () => [{ id: 't1', metadata: TASK_META }],
    });
    const out: any = await svc.getOverdueTasks('ws1', client);
    expect(out[0].metadata.quote.customer_ops_quote_id).toBeUndefined();
    expect(out[0].metadata.quote.customer_ops_line_id).toBeUndefined();
  });

  it('getSubtasks masks every subtask for a CLIENT caller', async () => {
    const { svc } = makeService({
      taskFindUnique: async () => ({ id: 'parent' }),
      taskFindMany: async () => [{ id: 't1', metadata: TASK_META }],
    });
    const out: any = await svc.getSubtasks('ws1', client, 'parent');
    expect(out[0].metadata.quote.customer_ops_quote_id).toBeUndefined();
    expect(out[0].metadata.quote.customer_ops_line_id).toBeUndefined();
  });
});

describe('TasksService.getUserTasks — ownership', () => {
  const client = { id: 'c1', role: UserRole.CLIENT } as any;
  const staff = { id: 'u1', role: UserRole.STAFF } as any;

  it("CLIENT cannot enumerate another user's tasks", async () => {
    const { svc } = makeService({ taskFindMany: async () => [] });
    await expect(svc.getUserTasks('ws1', client, 'c2')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('CLIENT can enumerate their own tasks', async () => {
    const { svc } = makeService({ taskFindMany: async () => [] });
    await expect(svc.getUserTasks('ws1', client, 'c1')).resolves.toEqual([]);
  });

  it("STAFF can enumerate another user's tasks", async () => {
    const { svc } = makeService({ taskFindMany: async () => [] });
    await expect(svc.getUserTasks('ws1', staff, 'c2')).resolves.toEqual([]);
  });
});

describe('TasksService.getOverdueTasks — business-date cutoff', () => {
  it('does not mark an Oct 16 date-only task overdue during Oct 16 in New York', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-10-16T12:00:00.000Z'));
    try {
      const { svc, tx } = makeService({ taskFindMany: async () => [] });

      await svc.getOverdueTasks('ws1', user);

      const args = (tx.task.findMany as jest.Mock).mock.calls[0][0];
      expect(args.where.dueDate).toEqual({ lt: new Date('2026-10-16T00:00:00.000Z') });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('TasksService.findAll — business-date filters', () => {
  it('uses UTC-midnight storage bounds for bare due-date filters', async () => {
    const { svc, tx } = makeService({ taskFindMany: async () => [] });

    await svc.findAll('ws1', user, {
      dueAfter: '2026-10-16',
    });
    await svc.findAll('ws1', user, { dueBefore: '2026-10-16' });

    const findMany = tx.task.findMany as jest.Mock;
    expect(flattenAnd(findMany.mock.calls[0][0].where).find((part) => part.dueDate)).toEqual({
      dueDate: { gte: new Date('2026-10-16T00:00:00.000Z') },
    });
    expect(flattenAnd(findMany.mock.calls[1][0].where).find((part) => part.dueDate)).toEqual({
      dueDate: { lt: new Date('2026-10-16T00:00:00.000Z') },
    });
  });
});

describe('TasksService write routes — safe selects + CLIENT masking', () => {
  const client = { id: 'c1', role: UserRole.CLIENT } as any;
  const TASK_META = {
    quote: { customer_ops_quote_id: 'q-1', customer_ops_line_id: 'line-9', number: 'Q-1' },
  };
  const SAFE_USER_SELECT = {
    select: { id: true, email: true, firstName: true, lastName: true, role: true },
  };
  const SAFE_PROJECT_SELECT = {
    select: { id: true, projectNumber: true, title: true, status: true, priority: true },
  };

  it('updateStatus returns safe selects (no full user/project row)', async () => {
    const { svc, tx } = makeService({
      taskFindUnique: async () => ({ id: 't1', status: 'PENDING', projectId: 'p1' }),
      taskUpdate: async () => ({ id: 't1', status: 'IN_PROGRESS', projectId: 'p1' }),
    });
    await svc.updateStatus('ws1', user, 't1', 'IN_PROGRESS' as any);
    const args = (tx.task.update as jest.Mock).mock.calls[0][0];
    expect(args.include.project).toEqual(SAFE_PROJECT_SELECT);
    expect(args.include.assignedTo).toEqual(SAFE_USER_SELECT);
    expect(args.include.createdBy).toEqual(SAFE_USER_SELECT);
  });

  it('markComplete returns safe selects (no full user/project row)', async () => {
    const { svc, tx } = makeService({
      taskFindUnique: async () => ({ id: 't1', status: 'PENDING', projectId: 'p1' }),
      taskUpdate: async () => ({ id: 't1', status: 'COMPLETED', projectId: 'p1' }),
    });
    await svc.markComplete('ws1', user, 't1');
    const args = (tx.task.update as jest.Mock).mock.calls[0][0];
    expect(args.include.project).toEqual(SAFE_PROJECT_SELECT);
    expect(args.include.assignedTo).toEqual(SAFE_USER_SELECT);
    expect(args.include.createdBy).toEqual(SAFE_USER_SELECT);
  });

  it('assignTask returns safe selects (no full user/project row)', async () => {
    const { svc, tx } = makeService({
      taskFindUnique: async () => ({ id: 't1', assignedToId: null }),
      taskUpdate: async () => ({ id: 't1', assignedToId: 'u9' }),
    });
    await svc.assignTask('ws1', user, 't1', 'u9');
    const args = (tx.task.update as jest.Mock).mock.calls[0][0];
    expect(args.include.project).toEqual(SAFE_PROJECT_SELECT);
    expect(args.include.assignedTo).toEqual(SAFE_USER_SELECT);
    expect(args.include.createdBy).toEqual(SAFE_USER_SELECT);
  });

  it('updateStatus masks metadata for a CLIENT caller', async () => {
    const { svc } = makeService({
      taskFindUnique: async () => ({ id: 't1', status: 'PENDING', projectId: 'p1' }),
      taskUpdate: async () => ({
        id: 't1',
        status: 'IN_PROGRESS',
        projectId: 'p1',
        metadata: TASK_META,
      }),
    });
    const out: any = await svc.updateStatus('ws1', client, 't1', 'IN_PROGRESS' as any);
    expect(out.metadata.quote.customer_ops_quote_id).toBeUndefined();
    expect(out.metadata.quote.customer_ops_line_id).toBeUndefined();
  });

  it('update masks metadata for a CLIENT caller (creator)', async () => {
    const { svc } = makeService({
      taskFindUnique: async () => ({
        id: 't1',
        status: 'PENDING',
        projectId: 'p1',
        createdById: 'c1',
        assignedToId: null,
      }),
      taskUpdate: async (a: any) => ({
        id: 't1',
        status: 'PENDING',
        projectId: 'p1',
        metadata: TASK_META,
        ...a.data,
      }),
    });
    const out: any = await svc.update('ws1', client, 't1', { title: 'x' } as any, UserRole.CLIENT);
    expect(out.metadata.quote.customer_ops_quote_id).toBeUndefined();
    expect(out.metadata.quote.customer_ops_line_id).toBeUndefined();
  });
});

describe('TasksService write events — automation-rule fields resolve', () => {
  const staff = { id: 'u1', role: UserRole.STAFF } as any;

  const taskEventFixture = () => ({
    id: 't1',
    projectId: 'p1',
    status: 'IN_PROGRESS',
    project: { id: 'p1', projectNumber: 'PN-1', title: 'P', status: 'ACTIVE', priority: 'HIGH' },
    createdBy: { id: 'u1', email: 'a@x.co', firstName: 'A', lastName: 'S', role: 'STAFF' },
    assignedTo: { id: 'u2', email: 'b@x.co', firstName: 'B', lastName: 'T', role: 'STAFF' },
  });

  it('task.status_changed carries task.project.status/priority and task.createdBy/assignedTo.role', async () => {
    const { svc, emit } = makeService({
      taskFindUnique: async () => ({ id: 't1', status: 'PENDING', projectId: 'p1' }),
      taskUpdate: async () => taskEventFixture(),
    });

    await svc.updateStatus('ws1', staff, 't1', 'IN_PROGRESS' as any);

    const evt = emit.mock.calls.find((c) => c[0] === 'task.status_changed')?.[1];
    expect(evt).toBeDefined();
    expect(resolveField(evt, 'task.project.status')).toBe('ACTIVE');
    expect(resolveField(evt, 'task.project.priority')).toBe('HIGH');
    expect(resolveField(evt, 'task.createdBy.role')).toBe('STAFF');
    expect(resolveField(evt, 'task.assignedTo.role')).toBe('STAFF');
  });

  it('task.assigned carries task.project.status and task.createdBy.role', async () => {
    const { svc, emit } = makeService({
      taskFindUnique: async () => ({ id: 't1', assignedToId: null }),
      taskUpdate: async () => ({ ...taskEventFixture(), assignedToId: 'u2' }),
    });

    await svc.assignTask('ws1', staff, 't1', 'u2');

    const evt = emit.mock.calls.find((c) => c[0] === 'task.assigned')?.[1];
    expect(evt).toBeDefined();
    expect(resolveField(evt, 'task.project.status')).toBe('ACTIVE');
    expect(resolveField(evt, 'task.createdBy.role')).toBe('STAFF');
  });
});

describe('TasksService.findOne — 8-char id prefix (REST parity with MCP get_task)', () => {
  // Fictional UUIDs only.
  const FULL = '10d4736f-aaaa-4aaa-8aaa-111111111111';
  const OTHER_FULL = '10d4736f-bbbb-4bbb-8bbb-222222222222';
  const PREFIX = '10d4736f';

  const row = (id: string) => ({
    id,
    title: 'Fictional Task',
    status: TaskStatus.PENDING,
    metadata: {},
  });

  const findUniqueByFullId = async (args: any) => {
    const id = args.where.id ?? args.where.AND?.find((part: any) => part.id)?.id;
    return id === FULL ? row(FULL) : null;
  };

  it('unique 8-char prefix returns the same body as the full id', async () => {
    const { svc, tx } = makeService({
      queryRaw: async () => [{ id: FULL }],
      taskFindMany: async () => [{ id: FULL }],
      taskFindUnique: findUniqueByFullId,
    });

    const byPrefix: any = await svc.findOne('ws1', user, PREFIX);
    const byFull: any = await svc.findOne('ws1', user, FULL);
    expect(byPrefix).toEqual(byFull);
    expect(byPrefix.id).toBe(FULL);
    // The prefix query is parameterized and runs on the workspace tx.
    const queryRaw = tx.$queryRaw as jest.Mock;
    expect(queryRaw).toHaveBeenCalled();
    expect(queryRaw.mock.calls[0][1]).toBe(`${PREFIX}%`);
    // The row lookup uses the RESOLVED full id, never the raw prefix.
    const findFirst = tx.task.findFirst as jest.Mock;
    const prefixCall = findFirst.mock.calls.find((c) => c[0].where.AND?.[0]?.id === PREFIX);
    expect(prefixCall).toBeUndefined();
    expect(findFirst.mock.calls.some((c) => c[0].where.AND?.[0]?.id === FULL)).toBe(true);
  });

  it('prefix of a task in ANOTHER workspace is 404 with no existence leak', async () => {
    // RLS on the workspace tx hides the other workspace's row from the prefix
    // query, so the caller gets the same 404 as for a nonexistent id and no
    // row lookup ever happens.
    const { svc, tx } = makeService({
      queryRaw: async () => [],
      taskFindMany: async () => [],
      taskFindUnique: async () => null,
    });

    await expect(svc.findOne('ws1', user, PREFIX)).rejects.toThrow(NotFoundException);
    expect(tx.task.findFirst as jest.Mock).not.toHaveBeenCalled();
  });

  it('ambiguous prefix is refused with the MCP ambiguity message', async () => {
    const { svc, tx } = makeService({
      queryRaw: async () => [{ id: FULL }, { id: OTHER_FULL }],
      taskFindMany: async () => [{ id: FULL }, { id: OTHER_FULL }],
      taskFindUnique: findUniqueByFullId,
    });

    await expect(svc.findOne('ws1', user, PREFIX)).rejects.toThrow(ConflictException);
    await expect(svc.findOne('ws1', user, PREFIX)).rejects.toThrow(
      /ambiguous id prefix "10d4736f": 2 matches, give more characters/,
    );
    expect(tx.task.findFirst as jest.Mock).not.toHaveBeenCalled();
  });

  it('7-char hex is not a prefix: unchanged exact-id 404, no prefix query', async () => {
    const { svc, tx } = makeService({ taskFindUnique: async () => null });
    await expect(svc.findOne('ws1', user, 'abcdef0')).rejects.toThrow(
      `Task with ID abcdef0 not found`,
    );
    expect(tx.$queryRaw as jest.Mock).not.toHaveBeenCalled();
    expect((tx.task.findFirst as jest.Mock).mock.calls[0][0].where.AND[0].id).toBe('abcdef0');
  });

  it('full UUID behaves exactly as today: no prefix query', async () => {
    const { svc, tx } = makeService({ taskFindUnique: findUniqueByFullId });
    const out: any = await svc.findOne('ws1', user, FULL);
    expect(out.id).toBe(FULL);
    expect(tx.$queryRaw as jest.Mock).not.toHaveBeenCalled();
    expect((tx.task.findFirst as jest.Mock).mock.calls[0][0].where.AND[0].id).toBe(FULL);
  });

  it('prefix matches only tasks the caller can see (guest fence applied)', async () => {
    const guest = { id: 'g1', email: 'g@example.com', role: UserRole.STAFF } as any;
    const { svc, tx } = makeService({
      projectCaller: async () => ({
        id: 'g1',
        role: UserRole.STAFF,
        userKey: 'g1',
        workspaceRole: WorkspaceRole.GUEST,
        workspaceActive: true,
      }),
      queryRaw: async () => [{ id: FULL }, { id: OTHER_FULL }],
      // The fence drops the task that is not on one of the guest's projects.
      taskFindMany: async () => [{ id: FULL }],
      taskFindUnique: findUniqueByFullId,
    });

    const out: any = await svc.findOne('ws1', guest, PREFIX);
    expect(out.id).toBe(FULL);
    const findMany = tx.task.findMany as jest.Mock;
    const where = findMany.mock.calls[0][0].where;
    expect(where.id).toEqual({ in: [FULL, OTHER_FULL] });
    expect(flattenAnd(where)).toContainEqual(
      expect.objectContaining({ project: { workspaceId: 'ws1' } }),
    );
    expect(flattenAnd(where)).toContainEqual({
      project: { members: { some: { userKey: 'g1' } } },
    });
  });
});

/**
 * AUD-PO-3: the assignee must be an ACTIVE member of the request workspace,
 * checked against the stored membership row (memberships has no RLS, so the
 * query names the workspace), not the global users table alone.
 */
describe('TasksService assignee membership (AUD-PO-3)', () => {
  // A user who exists, but whose only membership is in workspace ws-other.
  const outsider = { id: 'u-out', keycloakId: 'kc-out' };
  const memberships: Record<string, { status: string }> = {
    'kc-in|ws1': { status: 'ACTIVE' },
    'kc-out|ws-other': { status: 'ACTIVE' },
    'kc-gone|ws1': { status: 'SUSPENDED' },
    // PO-REMOVE-5: a removal tombstone is not a member either.
    'kc-removed|ws1': { status: 'REVOKED' },
  };
  const users: Record<string, any> = {
    'u-in': { id: 'u-in', keycloakId: 'kc-in' },
    'u-out': outsider,
    'u-gone': { id: 'u-gone', keycloakId: 'kc-gone' },
    'u-removed': { id: 'u-removed', keycloakId: 'kc-removed' },
  };
  const tenancyOn = { PROJECT_OPS_TENANCY_ENABLED: 'true' };
  const fixture = () =>
    makeService({
      env: tenancyOn,
      taskFindUnique: async () => ({ id: 't1', projectId: 'p1', assignedToId: null }),
      userFindUnique: async ({ where }: any) => users[where.id] ?? null,
      membershipFindUnique: async ({ where }: any) => {
        const { userKey, workspaceId } = where.userKey_workspaceId;
        return memberships[`${userKey}|${workspaceId}`] ?? null;
      },
    });

  it('create: a user from another workspace is refused with 404 and nothing is written', async () => {
    const { svc, tx } = fixture();
    await expect(
      svc.create('ws1', user, { projectId: 'p1', title: 'T', assignedToId: 'u-out' } as any),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(tx.membership.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userKey_workspaceId: { userKey: 'kc-out', workspaceId: 'ws1' } },
      }),
    );
    expect(tx.task.create).not.toHaveBeenCalled();
  });

  it('assign: a user from another workspace is refused with 404 and nothing is written', async () => {
    const { svc, tx } = fixture();
    await expect(svc.assignTask('ws1', user, 't1', 'u-out')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(tx.task.update).not.toHaveBeenCalled();
  });

  it('update: a user from another workspace is refused with 404 and nothing is written', async () => {
    const { svc, tx } = fixture();
    await expect(
      svc.update('ws1', user, 't1', { assignedToId: 'u-out' } as any, 'ADMIN' as any),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(tx.task.update).not.toHaveBeenCalled();
  });

  it('update: re-sending the unchanged assignee saves after their membership row is gone (F1)', async () => {
    const { svc, tx } = makeService({
      env: tenancyOn,
      taskFindUnique: async () => ({ id: 't1', projectId: 'p1', assignedToId: 'u-out' }),
      userFindUnique: async () => outsider,
      membershipFindUnique: async () => null,
    });
    await svc.update(
      'ws1',
      user,
      't1',
      { assignedToId: 'u-out', title: 'Renamed' } as any,
      'ADMIN' as any,
    );
    expect(tx.membership.findUnique).not.toHaveBeenCalled();
    expect(tx.task.update).toHaveBeenCalledTimes(1);
  });

  it('refuses a member whose membership is not ACTIVE', async () => {
    const { svc } = fixture();
    await expect(svc.assignTask('ws1', user, 't1', 'u-gone')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('PO-REMOVE-5: refuses an assignee whose only row is a REVOKED tombstone', async () => {
    const { svc, tx } = fixture();
    await expect(svc.assignTask('ws1', user, 't1', 'u-removed')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(tx.task.update).not.toHaveBeenCalled();
  });

  it('accepts an ACTIVE member of the request workspace on all three routes', async () => {
    const { svc, tx } = fixture();
    await svc.create('ws1', user, { projectId: 'p1', title: 'T', assignedToId: 'u-in' } as any);
    await svc.assignTask('ws1', user, 't1', 'u-in');
    await svc.update('ws1', user, 't1', { assignedToId: 'u-in' } as any, 'ADMIN' as any);
    expect(tx.task.create).toHaveBeenCalledTimes(1);
    expect(tx.task.update).toHaveBeenCalledTimes(2);
  });

  it('tenancy off: a STAFF user with no membership row can be assigned, no membership query (F2)', async () => {
    const { svc, tx } = makeService({
      taskFindUnique: async () => ({ id: 't1', projectId: 'p1', assignedToId: null }),
      userFindUnique: async () => ({ id: 'u-staff', keycloakId: 'kc-staff', role: 'STAFF' }),
      membershipFindUnique: async () => null,
      // Self-host bootstrap always creates an OWNER row in the workspace.
      membershipFindFirst: async () => ({ userKey: 'kc-owner' }),
    });
    await svc.assignTask('ws1', user, 't1', 'u-staff');
    expect(tx.membership.findUnique).not.toHaveBeenCalled();
    expect(tx.membership.findFirst).not.toHaveBeenCalled();
    expect(tx.task.update).toHaveBeenCalledTimes(1);
  });
});
