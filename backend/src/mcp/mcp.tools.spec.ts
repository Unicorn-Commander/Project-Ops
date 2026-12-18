/**
 * Targeted RBAC tests for the MCP layer.
 *
 * These cover the load-bearing access-control surfaces:
 *
 *   - buildVisibilityFilter: the Prisma `where` fragment that scopes every
 *     project-related list query to what the calling user is allowed to see.
 *   - assertCanWrite: the role gate at the top of every write tool.
 *
 * Both are pure functions of (user) — no DB, no mocks needed. A regression
 * here would silently widen access; that's the bug class these tests exist
 * to prevent.
 */

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Readable } from 'stream';
import { TaskStatus, User, UserRole, WorkspaceRole } from '@prisma/client';
import { MCP_CONTENT_EXTRACT_LIMIT } from '../documents/document-keys';
import { MCP_TOOL_SCOPE_MAP } from '../auth/pat/pat.constants';
import {
  ProjectOpsTools,
  buildVisibilityFilter,
  classifyMcpId,
  normalizeProjectStatus,
  normalizeTaskPriority,
  normalizeTaskStatus,
  normalizeTaskType,
  parsePdfWithTimeout,
  PDF_PARSE_MAX_PAGES,
  withProjectQuote,
  CLIENT_MASKED_PROJECT_FIELDS,
} from './mcp.tools';
import { ProjectCaller } from '../common/workspace/project-visibility';
import { ProjectsService } from '../projects/projects.service';
import { ReportingService } from '../reporting/reporting.service';
import { ToolError } from './tool-error';

const baseUser = (overrides: Partial<User>): User =>
  ({
    id: 'user-id',
    email: 'user@example.com',
    username: 'user',
    firstName: 'Test',
    lastName: 'User',
    role: UserRole.STAFF,
    keycloakId: null,
    isActive: true,
    lastLoginAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    password: null,
    forcePasswordChange: false,
    ...overrides,
  }) as User;

describe('ProjectOpsTools per-call visibility', () => {
  it('keeps interleaved calls for one user in their own workspaces with RLS bypassed', async () => {
    const user = baseUser({ role: UserRole.ADMIN });
    let releaseFirst!: () => void;
    const firstMayRead = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstEntered!: () => void;
    const firstInTx = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    let call = 0;
    const rows = [
      { id: 'project-a', workspaceId: 'workspace-a' },
      { id: 'project-b', workspaceId: 'workspace-b' },
    ];
    const tx = {
      project: {
        findMany: jest.fn(async ({ where }: any) =>
          rows.filter((row) => row.workspaceId === where.workspaceId),
        ),
      },
    };
    const workspace = {
      resolveAuthorized: jest.fn(async () => (++call === 1 ? 'workspace-a' : 'workspace-b')),
      projectCaller: jest.fn(async () => null),
      runForUser: jest.fn(
        async (_user: User, fn: (tx: any) => Promise<any>, workspaceId: string) => {
          if (workspaceId === 'workspace-a') {
            firstEntered();
            await firstMayRead;
          }
          return fn(tx);
        },
      ),
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} } as any,
      {} as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    const first = tools.listMyProjects(user, {});
    await firstInTx;
    const second = await tools.listMyProjects(user, {});
    releaseFirst();
    const initial = await first;
    expect(initial.projects.map((row: any) => row.id)).toEqual(['project-a']);
    expect(second.projects.map((row: any) => row.id)).toEqual(['project-b']);
  });
});

describe('ProjectOpsTools client scope transaction', () => {
  it('checks the picked client on the same transaction that reads projects', async () => {
    const transactions: Array<{
      organization: { findFirst: jest.Mock };
      project: { findMany: jest.Mock };
    }> = [];
    const workspace = {
      resolveAuthorized: jest.fn(async () => 'workspace-a'),
      runForUser: jest.fn(async (_user: User, fn: (tx: any) => Promise<any>) => {
        const tx = {
          organization: { findFirst: jest.fn(async () => ({ id: 'org-a' })) },
          project: { findMany: jest.fn(async () => []) },
        };
        transactions.push(tx);
        return fn(tx);
      }),
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} } as any,
      {} as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    await tools.listMyProjects(baseUser({ role: UserRole.ADMIN }), { organizationId: 'org-a' });
    expect(transactions).toHaveLength(1);
    expect(transactions[0].organization.findFirst).toHaveBeenCalledTimes(1);
    expect(transactions[0].project.findMany).toHaveBeenCalledTimes(1);
  });
});

// PO-MCPSCOPE-FU-1: list_my_projects and search_projects pin the picked client
// with assertMcpClientScope inside the read tx (mcp.tools.ts:1305, :1863);
// nothing tested the foreign-id miss. Pattern copied from the list_my_tasks
// foreign-id test below ("narrows by organizationId and 404s on a foreign id").
describe('ProjectOpsTools — PO-MCPSCOPE-FU-1 foreign organizationId 404s project list/search', () => {
  const WS_ID = 'ws-1';
  const LOCAL = '550e8400-e29b-41d4-a716-446655440000';
  const FOREIGN = '6ba7b810-9dad-41d1-80b4-00c04fd430c8';

  function makeTools(orgRow: any) {
    const projectFindMany = jest.fn(async () => []);
    const orgFindFirst = jest.fn(async () => orgRow);
    const tx = {
      project: { findMany: projectFindMany, create: jest.fn() },
      organization: { findFirst: orgFindFirst },
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS_ID),
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    return { tools, projectFindMany, orgFindFirst, create: tx.project.create };
  }

  it('checks the organization in the addressed workspace before creating a project', async () => {
    const staff = baseUser({});
    const input = { title: 'Launch', clientName: 'Example' };
    const foreign = makeTools(null);
    await expect(
      foreign.tools.createProject(staff, { ...input, organizationId: FOREIGN }),
    ).rejects.toThrow(/Organization.*not found/);
    expect(foreign.orgFindFirst).toHaveBeenCalledWith({
      where: { id: FOREIGN, workspaceId: WS_ID },
      select: { id: true },
    });
    expect(foreign.create).not.toHaveBeenCalled();

    const local = makeTools({ id: LOCAL });
    local.create.mockResolvedValue({ projectNumber: 'P-00001' });
    await local.tools.createProject(staff, { ...input, organizationId: LOCAL });
    expect(local.create.mock.calls[0][0].data.organizationId).toBe(LOCAL);
  });

  it('list_my_projects narrows by a local organizationId and 404s on a foreign id', async () => {
    const local = makeTools({ id: LOCAL, workspaceId: WS_ID });
    await local.tools.listMyProjects(baseUser({ role: UserRole.ADMIN, id: 'admin-1' }), {
      organizationId: LOCAL,
    });
    expect((local.projectFindMany.mock.calls[0] as any[])[0].where).toMatchObject({
      workspaceId: WS_ID,
      organizationId: LOCAL,
    });

    const foreign = makeTools(null);
    await expect(
      foreign.tools.listMyProjects(baseUser({ role: UserRole.ADMIN, id: 'admin-1' }), {
        organizationId: FOREIGN,
      }),
    ).rejects.toMatchObject({ status: 404, message: 'Organization not found' });
    // The miss 404s before any project row is read, on a lookup that names
    // the active workspace.
    expect(foreign.projectFindMany).not.toHaveBeenCalled();
    expect(foreign.orgFindFirst).toHaveBeenCalledWith({
      where: { id: FOREIGN, workspaceId: WS_ID },
      select: { id: true },
    });
  });

  it('search_projects narrows by a local organizationId and 404s on a foreign id', async () => {
    const local = makeTools({ id: LOCAL, workspaceId: WS_ID });
    await local.tools.searchProjects(baseUser({ role: UserRole.ADMIN, id: 'admin-1' }), {
      query: 'acme',
      organizationId: LOCAL,
    });
    const where = (local.projectFindMany.mock.calls[0] as any[])[0].where;
    expect(where.AND[1]).toMatchObject({ organizationId: LOCAL });

    const foreign = makeTools(null);
    await expect(
      foreign.tools.searchProjects(baseUser({ role: UserRole.ADMIN, id: 'admin-1' }), {
        query: 'acme',
        organizationId: FOREIGN,
      }),
    ).rejects.toMatchObject({ status: 404, message: 'Organization not found' });
    expect(foreign.projectFindMany).not.toHaveBeenCalled();
    expect(foreign.orgFindFirst).toHaveBeenCalledWith({
      where: { id: FOREIGN, workspaceId: WS_ID },
      select: { id: true },
    });
  });
});

describe('buildVisibilityFilter', () => {
  it('returns no scope (sees everything) for ADMIN', () => {
    const filter = buildVisibilityFilter(baseUser({ role: UserRole.ADMIN }));
    expect(filter).toEqual({});
  });

  it('returns no scope (sees everything) for MANAGER', () => {
    const filter = buildVisibilityFilter(baseUser({ role: UserRole.MANAGER }));
    expect(filter).toEqual({});
  });

  it('limits STAFF to projects they own or are assigned to', () => {
    const filter = buildVisibilityFilter(baseUser({ id: 'staff-1', role: UserRole.STAFF }));
    expect(filter).toEqual({
      OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }],
    });
  });

  it('limits CLIENT to projects they are the contact for', () => {
    const filter = buildVisibilityFilter(baseUser({ id: 'client-1', role: UserRole.CLIENT }));
    expect(filter).toEqual({
      OR: [{ contactId: 'client-1' }, { contact: { userId: 'client-1' } }],
    });
  });

  it('does NOT leak STAFF visibility shape to CLIENT — filter shapes differ', () => {
    // Cheap regression check: if someone collapses both branches by accident,
    // both roles would suddenly see by-assignee projects, which would be
    // a privilege escalation for CLIENT users.
    const staffFilter = buildVisibilityFilter(baseUser({ id: 'u1', role: UserRole.STAFF }));
    const clientFilter = buildVisibilityFilter(baseUser({ id: 'u1', role: UserRole.CLIENT }));
    expect(staffFilter).not.toEqual(clientFilter);
  });
});

describe('normalizeProjectStatus — forgiving status filter', () => {
  it('returns undefined for empty / missing input (no filter)', () => {
    expect(normalizeProjectStatus(undefined)).toBeUndefined();
    expect(normalizeProjectStatus('')).toBeUndefined();
    expect(normalizeProjectStatus('   ')).toBeUndefined();
  });

  it('case-normalizes valid values so lowercase / mixed-case just work', () => {
    expect(normalizeProjectStatus('new')).toBe('NEW');
    expect(normalizeProjectStatus('in_progress')).toBe('IN_PROGRESS');
    expect(normalizeProjectStatus('  Completed ')).toBe('COMPLETED');
  });

  it('throws a self-correcting error listing valid values for unknown input', () => {
    // This is the exact failure the live agent loop hit: it passed "active",
    // which is not a ProjectStatus, and Prisma surfaced an opaque 500. Now the
    // tool rejects early with the valid set so the agent can retry.
    expect(() => normalizeProjectStatus('active')).toThrow(
      /Invalid status "active"\. Valid values: NEW, IN_PROGRESS, UNDER_REVIEW, COMPLETED, ARCHIVED\./,
    );
  });
});

describe('ProjectOpsTools.getProject — project-number-in-id forgiveness', () => {
  const WS_ID = 'ws-1';

  function makeTools(findFirst: jest.Mock, depFindMany: jest.Mock = jest.fn(async () => [])) {
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) =>
        fn({ project: { findFirst }, taskDependency: { findMany: depFindMany } }, WS_ID),
    } as any;
    return new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
  }

  it('matches the given key against EITHER id or projectNumber, ANDed with visibility', async () => {
    const findFirst = jest.fn(async () => ({ id: 'p1', projectNumber: 'P-00110' }));
    const tools = makeTools(findFirst);

    // Agent put the human project number in the `id` field — should still resolve.
    await tools.getProject(baseUser({ role: UserRole.STAFF, id: 'staff-1' }), {
      id: 'P-00110',
    });

    const where = (findFirst.mock.calls[0] as any[])[0].where;
    // visibility OR is preserved (not clobbered) and the key matches either column.
    expect(where.AND).toEqual([
      { OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }], workspaceId: WS_ID },
      { OR: [{ id: 'P-00110' }, { projectNumber: 'P-00110' }] },
    ]);
  });

  it('still requires id or projectNumber', async () => {
    const findFirst = jest.fn();
    const tools = makeTools(findFirst);
    await expect(tools.getProject(baseUser({ role: UserRole.STAFF }), {})).rejects.toThrow(
      /Either id or projectNumber/,
    );
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('adds a batched isBlocked flag to recent project tasks', async () => {
    const findFirst = jest.fn(async () => ({
      id: 'p1',
      projectNumber: 'P-00110',
      tasks: [{ id: 't1', title: 'Successor', status: TaskStatus.PENDING }],
    }));
    const depFindMany = jest.fn(async () => [
      { successorId: 't1', predecessor: { status: TaskStatus.IN_PROGRESS } },
    ]);
    const tools = makeTools(findFirst, depFindMany);

    const result: any = await tools.getProject(baseUser({ role: UserRole.STAFF }), {
      id: 'P-00110',
    });

    expect(result.tasks[0].isBlocked).toBe(true);
    expect(depFindMany).toHaveBeenCalledTimes(1);
  });
});

describe('ProjectOpsTools.assertCanWrite', () => {
  // We don't exercise any DB-touching code, just the gate, so a stub
  // PrismaService / MinioService is enough.
  const tools = new ProjectOpsTools({} as any, {} as any, { log: () => {}, warn: () => {} }, {
    nextProjectNumber: async () => 'P-00001',
  } as any);

  it.each([UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF])('allows %s to write', (role) => {
    expect(() => tools.assertCanWrite(baseUser({ role }))).not.toThrow();
  });

  it('rejects CLIENT writes', () => {
    expect(() => tools.assertCanWrite(baseUser({ role: UserRole.CLIENT }))).toThrow(
      /Read-only role/,
    );
  });
});

describe('ProjectOpsTools.cloneProject', () => {
  it('delegates to ProjectsService with the request-addressed source workspace', async () => {
    const clone = jest.fn(async () => ({ project: { id: 'clone-1' } }));
    const projects = { clone } as any;
    const workspace = { resolveAuthorized: jest.fn(async () => 'workspace-a') } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      projects,
      undefined,
      undefined,
      null,
      workspace,
      undefined,
      undefined,
      undefined,
      'workspace-a',
      undefined,
    );
    const user = baseUser({ role: UserRole.STAFF });

    await tools.cloneProject(user, {
      projectId: 'fictional-roadmap',
      targetWorkspaceId: 'workspace-b',
      dueDateMode: 'shift',
      startDate: '2026-11-16',
    });

    expect(clone).toHaveBeenCalledWith(
      user,
      'fictional-roadmap',
      expect.objectContaining({ targetWorkspaceId: 'workspace-b', dueDateMode: 'shift' }),
      'workspace-a',
    );
  });
});

describe('ProjectOpsTools.listMyTasks — filters + pagination window', () => {
  const WS_ID = 'ws-1';

  const task = (id: string) => ({
    id,
    title: `Task ${id}`,
    status: TaskStatus.PENDING,
    priority: 'HIGH',
    dueDate: null,
    type: 'TASK',
    project: { id: 'project-1', projectNumber: 'P-00110', title: 'Fictional Project' },
  });

  function makeTools(overrides?: {
    taskFindMany?: jest.Mock;
    taskCount?: jest.Mock;
    depFindMany?: jest.Mock;
    orgFindFirst?: jest.Mock;
    caller?: any;
  }) {
    const taskFindMany = overrides?.taskFindMany ?? jest.fn(async () => []);
    const taskCount = overrides?.taskCount ?? jest.fn(async () => 0);
    const depFindMany = overrides?.depFindMany ?? jest.fn(async () => []);
    const orgFindFirst =
      overrides?.orgFindFirst ?? jest.fn(async ({ where }: any) => ({ id: where.id }));
    const tx = {
      task: { findMany: taskFindMany, count: taskCount },
      taskDependency: { findMany: depFindMany },
      organization: { findFirst: orgFindFirst },
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS_ID),
    } as any;
    if (overrides?.caller) workspace.projectCaller = jest.fn(async () => overrides.caller);
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    return { tools, taskFindMany, taskCount, depFindMany };
  }

  it('keeps total stable across pages and batches isBlocked per page', async () => {
    const rows = [task('task-1'), task('task-2')];
    const taskFindMany = jest.fn(async ({ skip, take }: { skip: number; take: number }) =>
      rows.slice(skip, skip + take),
    );
    const taskCount = jest.fn(async () => rows.length);
    const depFindMany = jest.fn(async ({ where }: any) => [
      {
        successorId: where.successorId.in[0],
        predecessor: { status: TaskStatus.IN_PROGRESS },
      },
    ]);
    const {
      tools,
      taskFindMany: findMany,
      taskCount: count,
      depFindMany: dependencies,
    } = makeTools({
      taskFindMany,
      taskCount,
      depFindMany,
    });
    const user = baseUser({ id: 'staff-1', role: UserRole.STAFF });

    const firstPage = await tools.listMyTasks(user, { limit: 1, offset: 0 });
    const secondPage = await tools.listMyTasks(user, { limit: 1, offset: 1 });

    expect(firstPage).toMatchObject({ count: 1, total: 2, offset: 0, limit: 1 });
    expect(secondPage).toMatchObject({ count: 1, total: 2, offset: 1, limit: 1 });
    expect(firstPage.tasks[0].id).toBe('task-1');
    expect(secondPage.tasks[0].id).toBe('task-2');
    expect(firstPage.tasks[0].isBlocked).toBe(true);
    expect(secondPage.tasks[0].isBlocked).toBe(true);
    expect(findMany.mock.calls.map(([args]) => ({ skip: args.skip, take: args.take }))).toEqual([
      { skip: 0, take: 1 },
      { skip: 1, take: 1 },
    ]);
    expect(count).toHaveBeenCalledTimes(2);
    expect(dependencies).toHaveBeenCalledTimes(2);
  });

  it('returns an empty page with total when offset is beyond the matches', async () => {
    const taskFindMany = jest.fn(async () => []);
    const taskCount = jest.fn(async () => 3);
    const depFindMany = jest.fn();
    const { tools } = makeTools({ taskFindMany, taskCount, depFindMany });

    const result = await tools.listMyTasks(baseUser({ id: 'staff-1' }), {
      limit: 2,
      offset: 10,
    });

    expect(result).toEqual({ tasks: [], count: 0, total: 3, offset: 10, limit: 2 });
    expect((taskFindMany.mock.calls[0] as any[])[0]).toMatchObject({ skip: 10, take: 2 });
    // PO-MCP-LIST-1: no explicit status → closed states are excluded.
    expect(taskCount).toHaveBeenCalledWith({
      where: {
        assignedToId: 'staff-1',
        workspaceId: WS_ID,
        status: { notIn: [TaskStatus.COMPLETED, TaskStatus.CANCELLED] },
        // PO-CDX30-C2 r4 R4-S2: the returned project must be local too.
        AND: [{ project: { workspaceId: WS_ID } }],
      },
    });
    expect(depFindMany).not.toHaveBeenCalled();
  });

  // PO-CDX30-C2 r4 R4-1: the assignee id is global. A table holding the same
  // user's task in a FOREIGN workspace answers it whenever the query carries no
  // workspace predicate; with the predicate it is neither listed nor counted.
  it('PO-CDX30-C2 r4 R4-1: a task assigned to the same user in a foreign workspace is not listed and not counted', async () => {
    const rows = [
      { ...task('task-local'), workspaceId: WS_ID, assignedToId: 'staff-1' },
      { ...task('task-foreign'), workspaceId: 'ws-foreign', assignedToId: 'staff-1' },
    ];
    const matches = (where: any) =>
      rows.filter(
        (row) =>
          row.assignedToId === where.assignedToId &&
          (where.workspaceId === undefined || row.workspaceId === where.workspaceId),
      );
    const taskFindMany = jest.fn(async ({ where, skip, take }: any) =>
      matches(where)
        .slice(skip, skip + take)
        .map(({ workspaceId: _ws, assignedToId: _a, ...row }) => row),
    );
    const taskCount = jest.fn(async ({ where }: any) => matches(where).length);
    const { tools } = makeTools({ taskFindMany, taskCount });

    for (const args of [{}, { status: TaskStatus.PENDING }]) {
      const result = await tools.listMyTasks(baseUser({ id: 'staff-1' }), args);
      expect(result.tasks.map((t: any) => t.id)).toEqual(['task-local']);
      expect(result.total).toBe(1);
    }
    for (const [args] of [...taskFindMany.mock.calls, ...taskCount.mock.calls] as any[]) {
      expect(args.where.workspaceId).toBe(WS_ID);
    }
  });

  // PO-CLIENT-PICK-1 B5: a client (organization) filter narrows list_my_tasks
  // without touching the assignee scope; a foreign id 404s the call.
  it('narrows by organizationId and 404s on a foreign id', async () => {
    const org = '550e8400-e29b-41d4-a716-446655440000';
    const { tools, taskFindMany, taskCount } = makeTools({
      taskFindMany: jest.fn(async () => []),
      taskCount: jest.fn(async () => 0),
    });
    await tools.listMyTasks(baseUser({ id: 'staff-1' }), { organizationId: org });
    expect((taskFindMany.mock.calls[0] as any[])[0].where).toMatchObject({
      assignedToId: 'staff-1',
      project: { organizationId: org },
    });
    expect(taskCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ project: { organizationId: org } }),
      }),
    );
    expect(makeTools().taskFindMany).not.toHaveBeenCalled();

    const foreign = makeTools({
      taskFindMany: jest.fn(async () => []),
      orgFindFirst: jest.fn(async () => null),
    });
    await expect(
      foreign.tools.listMyTasks(baseUser({ id: 'staff-1' }), {
        organizationId: '6ba7b810-9dad-41d1-80b4-00c04fd430c8',
      }),
    ).rejects.toMatchObject({ status: 404, message: 'Organization not found' });
    expect(foreign.taskFindMany).not.toHaveBeenCalled();
  });

  it('r2 F6: a guest keeps the project fence ANDed with the client filter', async () => {
    const guestFence = { members: { some: { userKey: 'kc-guest' } } };
    const { tools, taskFindMany } = makeTools({
      caller: {
        id: 'staff-1',
        role: UserRole.STAFF,
        userKey: 'kc-guest',
        workspaceRole: WorkspaceRole.GUEST,
        workspaceActive: true,
      },
    });
    await tools.listMyTasks(baseUser({ id: 'staff-1', role: UserRole.STAFF }), {
      organizationId: '550e8400-e29b-41d4-a716-446655440000',
    });
    const where = (taskFindMany.mock.calls[0] as any[])[0].where;
    // A guest's client filter lives INSIDE the project relation (fence AND org),
    // never replacing it — a regression to `project: { organizationId }` drops
    // the guest's own-project scope and fails this test.
    expect(where.project).toEqual({
      AND: [guestFence, { organizationId: '550e8400-e29b-41d4-a716-446655440000' }],
    });
  });

  // PO-MCP-LIST-1: with no explicit status, list_my_tasks must not return
  // finished work; COMPLETED and CANCELLED are excluded by default. An
  // explicit status argument still wins (including "show me completed").
  it('PO-MCP-LIST-1: no status excludes COMPLETED and CANCELLED by default', async () => {
    const { tools, taskFindMany, taskCount } = makeTools({
      taskFindMany: jest.fn(async () => []),
      taskCount: jest.fn(async () => 0),
    });
    await tools.listMyTasks(baseUser({ id: 'staff-1' }), {});

    const where = (taskFindMany.mock.calls[0] as any[])[0].where;
    expect(where).toMatchObject({
      assignedToId: 'staff-1',
      status: { notIn: [TaskStatus.COMPLETED, TaskStatus.CANCELLED] },
    });
    expect(taskCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { notIn: [TaskStatus.COMPLETED, TaskStatus.CANCELLED] },
        }),
      }),
    );
  });

  it('PO-MCP-LIST-1: an explicit status argument wins over the default exclusion', async () => {
    for (const status of [
      TaskStatus.COMPLETED,
      TaskStatus.CANCELLED,
      TaskStatus.PENDING,
    ] as const) {
      const { tools, taskFindMany } = makeTools({
        taskFindMany: jest.fn(async () => []),
        taskCount: jest.fn(async () => 0),
      });
      await tools.listMyTasks(baseUser({ id: 'staff-1' }), { status });

      const where = (taskFindMany.mock.calls[0] as any[])[0].where;
      expect(where).toMatchObject({ assignedToId: 'staff-1', status });
      expect(where.status).not.toHaveProperty('notIn');
    }
  });
});

describe('ProjectOpsTools — Wave 2 role gates', () => {
  // Each Wave 2 service is a jest stub; we assert the role GATE fires (or
  // doesn't) and, when it passes, that the tool delegates to the right service
  // with the resolved workspace. The workspace stub mirrors the addTaskComment
  // spec: resolveAuthorized hands back the active workspace.
  const WS_ID = 'ws-1';

  function makeTools(overrides?: {
    reporting?: any;
    capacity?: any;
    automations?: any;
    customFields?: any;
    approvals?: any;
  }) {
    const reporting = overrides?.reporting ?? {
      getPortfolio: jest.fn(async () => ({ ok: 'portfolio' })),
      getProfitability: jest.fn(async () => ({ ok: 'profitability' })),
      getThroughput: jest.fn(async () => ({ ok: 'throughput' })),
    };
    const capacity = overrides?.capacity ?? {
      getTeamCapacity: jest.fn(async () => ({ ok: 'team' })),
      getMyCapacity: jest.fn(async () => ({ ok: 'me' })),
    };
    const automations = overrides?.automations ?? {
      findAll: jest.fn(async () => [{ id: 'r1' }]),
      create: jest.fn(async () => ({ id: 'r1' })),
      update: jest.fn(async () => ({ id: 'r1', enabled: false })),
      remove: jest.fn(async () => ({ message: 'deleted' })),
    };
    const customFields = overrides?.customFields ?? {
      findAllForEntity: jest.fn(async () => [{ id: 'cf1', key: 'k' }]),
      validateValues: jest.fn(async () => ({ k: 'v' })),
    };
    const approvals = overrides?.approvals ?? {
      listForProject: jest.fn(async () => ({ data: [], total: 0 })),
      request: jest.fn(async () => ({ id: 'a1' })),
    };
    const workspace = {
      resolveAuthorized: jest.fn(async () => WS_ID),
    } as any;
    const wave2 = { reporting, capacity, automations, customFields, approvals };
    const tools = new ProjectOpsTools(
      {} as any,
      // prisma
      {} as any,
      // minio
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      // triage
      undefined,
      // tt
      null,
      // bearerToken
      workspace,
      undefined,
      // events
      wave2 as any,
    );
    return { tools, reporting, capacity, automations, customFields, approvals };
  }

  const admin = baseUser({ role: UserRole.ADMIN });
  const manager = baseUser({ role: UserRole.MANAGER });
  const staff = baseUser({ role: UserRole.STAFF });
  const client = baseUser({ role: UserRole.CLIENT });

  it('get_profitability_report is MANAGER/ADMIN only', async () => {
    const { tools, reporting } = makeTools();
    await expect(tools.getProfitabilityReport(staff, {})).rejects.toThrow(/ADMIN or MANAGER/);
    await expect(tools.getProfitabilityReport(client, {})).rejects.toThrow(/ADMIN or MANAGER/);
    expect(reporting.getProfitability).not.toHaveBeenCalled();

    await tools.getProfitabilityReport(manager, { from: 'f', to: 't' });
    expect(reporting.getProfitability).toHaveBeenCalledWith(WS_ID, manager, {
      from: 'f',
      to: 't',
      organizationId: undefined,
    });
  });

  // ReportingService checks the picked client inside its read transaction.
  // PO-MCPSCOPE-FU-1: the foreign-id 404 assertion dropped by PO-MCPSCOPE-1 b
  // is restored here — at the MCP boundary, through the REAL ReportingService
  // (the check now lives there), and the MCP layer still never runs its own
  // organization lookup.
  it('reporting tools pass organizationId to the service that owns the read, a foreign id 404s', async () => {
    const orgTx = (orgRow: any, reportingDep: any = reporting) => {
      const tx = { organization: { findFirst: jest.fn(async () => orgRow) } };
      const ws = {
        resolveAuthorized: jest.fn(async () => WS_ID),
        runForUser: jest.fn(async (_u: any, fn: (t: any, ws: string) => any) => fn(tx, WS_ID)),
      } as any;
      const tools = new ProjectOpsTools(
        {} as any,
        {} as any,
        { log: () => {}, warn: () => {} },
        { nextProjectNumber: async () => 'P-00001' } as any,
        undefined,
        undefined,
        null,
        ws,
        undefined,
        { reporting: reportingDep } as any,
      );
      return { tools, tx };
    };
    const reporting = {
      getPortfolio: jest.fn(async () => ({ ok: 'portfolio' })),
      getProfitability: jest.fn(async () => ({ ok: 'profitability' })),
      getThroughput: jest.fn(async () => ({ ok: 'throughput' })),
    };
    const org = '550e8400-e29b-41d4-a716-446655440000';
    const { tools, tx } = orgTx({ id: org });
    await tools.getPortfolioReport(staff, { organizationId: org });
    expect(reporting.getPortfolio).toHaveBeenCalledWith(WS_ID, staff, org);
    await tools.getThroughputReport(manager, { organizationId: org });
    expect(reporting.getThroughput).toHaveBeenCalledWith(WS_ID, manager, {
      from: undefined,
      to: undefined,
      organizationId: org,
    });
    expect(tx.organization.findFirst).not.toHaveBeenCalled();

    // Foreign pick: every reporting tool 404s at the MCP boundary because the
    // real ReportingService checks the pick on its own read tx (miss row =
    // null organization) before aggregating anything.
    const foreignOrg = '6ba7b810-9dad-41d1-80b4-00c04fd430c8';
    const foreignOrgTx = {
      organization: { findFirst: jest.fn(async () => null) },
      project: { findMany: jest.fn(async () => []) },
      timeEntry: {
        groupBy: jest.fn(async () => []),
        findMany: jest.fn(async () => []),
        aggregate: jest.fn(async () => ({ _sum: { billableAmount: '0' } })),
      },
      task: {
        findMany: jest.fn(async () => []),
        groupBy: jest.fn(async () => []),
        count: jest.fn(async () => 0),
      },
    };
    const realReporting = new ReportingService(
      {} as any,
      {
        runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(foreignOrgTx)),
        hasManagementRole: jest.fn(async () => false),
      } as any,
    );
    const foreign = orgTx({ id: org }, realReporting);
    await expect(
      foreign.tools.getPortfolioReport(staff, { organizationId: foreignOrg }),
    ).rejects.toMatchObject({ status: 404, message: 'Organization not found' });
    await expect(
      foreign.tools.getProfitabilityReport(manager, { organizationId: foreignOrg }),
    ).rejects.toMatchObject({ status: 404, message: 'Organization not found' });
    await expect(
      foreign.tools.getThroughputReport(manager, { organizationId: foreignOrg }),
    ).rejects.toMatchObject({ status: 404, message: 'Organization not found' });
    // The MCP layer never checks the pick itself — the service owns the read.
    expect(foreign.tx.organization.findFirst).not.toHaveBeenCalled();
  });

  it('get_portfolio_report + get_throughput_report are readable by any member', async () => {
    const { tools, reporting } = makeTools();
    await tools.getPortfolioReport(staff, {} as any);
    await tools.getThroughputReport(client, {});
    expect(reporting.getPortfolio).toHaveBeenCalledWith(WS_ID, staff, undefined);
    expect(reporting.getThroughput).toHaveBeenCalledWith(WS_ID, client, {
      from: undefined,
      to: undefined,
      organizationId: undefined,
    });
  });

  it('get_team_capacity is MANAGER/ADMIN only; get_my_capacity is any member', async () => {
    const { tools, capacity } = makeTools();
    await expect(tools.getTeamCapacity(staff, {})).rejects.toThrow(/ADMIN or MANAGER/);
    expect(capacity.getTeamCapacity).not.toHaveBeenCalled();

    await tools.getTeamCapacity(admin, { from: 'f', to: 't' });
    expect(capacity.getTeamCapacity).toHaveBeenCalledWith(WS_ID, admin, 'f', 't');

    await tools.getMyCapacity(staff, {});
    expect(capacity.getMyCapacity).toHaveBeenCalledWith(WS_ID, staff, undefined, undefined);
  });

  it('automation write tools (create/set-enabled/delete) are MANAGER/ADMIN only', async () => {
    const { tools, automations } = makeTools();
    await expect(
      tools.createAutomation(staff, {
        name: 'r',
        trigger: 'TASK_CREATED',
        actions: [{ type: 'notify', params: { userId: 'u' } }],
      }),
    ).rejects.toThrow(/ADMIN or MANAGER/);
    await expect(tools.setAutomationEnabled(staff, { id: 'r1', enabled: false })).rejects.toThrow(
      /ADMIN or MANAGER/,
    );
    await expect(tools.deleteAutomation(client, { id: 'r1' })).rejects.toThrow(/ADMIN or MANAGER/);
    expect(automations.create).not.toHaveBeenCalled();
    expect(automations.update).not.toHaveBeenCalled();
    expect(automations.remove).not.toHaveBeenCalled();
  });

  it('create_automation rejects an unknown trigger and an empty actions array', async () => {
    const { tools, automations } = makeTools();
    await expect(
      tools.createAutomation(admin, {
        name: 'r',
        trigger: 'NOT_A_TRIGGER',
        actions: [{ type: 'notify', params: {} }],
      }),
    ).rejects.toThrow(/Invalid trigger/);
    await expect(
      tools.createAutomation(admin, { name: 'r', trigger: 'TASK_CREATED', actions: [] }),
    ).rejects.toThrow(/actions is required/);
    expect(automations.create).not.toHaveBeenCalled();
  });

  it('create_automation forwards the rule shape to AutomationsService.create', async () => {
    const { tools, automations } = makeTools();
    await tools.createAutomation(manager, {
      name: 'auto',
      trigger: 'TASK_CREATED',
      conditions: [{ field: 'priority', op: 'eq', value: 'URGENT' }],
      actions: [{ type: 'notify', params: { userId: 'u' } }],
      enabled: true,
    });
    expect(automations.create).toHaveBeenCalledWith(
      WS_ID,
      manager,
      expect.objectContaining({
        name: 'auto',
        trigger: 'TASK_CREATED',
        enabled: true,
        conditions: [{ field: 'priority', op: 'eq', value: 'URGENT' }],
        actions: [{ type: 'notify', params: { userId: 'u' } }],
      }),
    );
  });

  it('list_custom_fields rejects an invalid entity and forwards a valid one', async () => {
    const { tools, customFields } = makeTools();
    await expect(tools.listCustomFields(staff, { entity: 'NOPE' })).rejects.toThrow(
      /Invalid entity/,
    );
    await tools.listCustomFields(staff, { entity: 'TASK' });
    expect(customFields.findAllForEntity).toHaveBeenCalledWith(WS_ID, staff, 'TASK');
  });

  it('approval tools are staff-gated (CLIENT cannot)', async () => {
    const { tools, approvals } = makeTools();
    await expect(tools.listProjectApprovals(client, { projectId: 'p1' })).rejects.toThrow(
      /Read-only role/,
    );
    await expect(
      tools.requestApproval(client, { entityType: 'DOCUMENT', entityId: 'd1' }),
    ).rejects.toThrow(/Read-only role/);
    expect(approvals.listForProject).not.toHaveBeenCalled();
    expect(approvals.request).not.toHaveBeenCalled();

    await tools.listProjectApprovals(staff, { projectId: 'p1' });
    expect(approvals.listForProject).toHaveBeenCalledWith(WS_ID, staff, 'p1');
  });

  it('request_approval rejects an invalid entityType and forwards a valid request', async () => {
    const { tools, approvals } = makeTools();
    await expect(
      tools.requestApproval(staff, { entityType: 'NOPE', entityId: 'd1' }),
    ).rejects.toThrow(/Invalid entityType/);
    await tools.requestApproval(staff, {
      entityType: 'DOCUMENT',
      entityId: 'd1',
      projectId: 'p1',
      note: 'please review',
    });
    expect(approvals.request).toHaveBeenCalledWith(
      WS_ID,
      staff,
      expect.objectContaining({
        entityType: 'DOCUMENT',
        entityId: 'd1',
        projectId: 'p1',
        note: 'please review',
      }),
    );
  });
});

describe('ProjectOpsTools — custom-field VALUE pass-through on create_task', () => {
  // Pins that create_task validates customFields against the workspace TASK
  // definitions ON THE SAME tx and folds the result into metadata.customFields,
  // mirroring TasksService.resolveMetadataWithCustomFields. recurrenceRule +
  // estimatedHours pass straight through as columns.
  const WS_ID = 'ws-1';

  it('validates customFields on the tx and stores them under metadata.customFields', async () => {
    const validateValues = jest.fn(async () => ({ priority_score: 8 }));
    const taskCreate = jest.fn(async (arg: any) => ({ id: 't1', ...arg.data }));
    const tx = {
      project: { findFirst: async () => ({ id: 'p1', projectNumber: 'P-00001' }) },
      task: { create: taskCreate },
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS_ID),
    } as any;
    const wave2 = { customFields: { validateValues } } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
      undefined,
      wave2,
    );

    await tools.createTask(baseUser({ role: UserRole.STAFF }), {
      projectId: 'p1',
      title: 'T',
      customFields: { priority_score: 8 },
      recurrenceRule: 'FREQ=WEEKLY;INTERVAL=1',
      estimatedHours: 4.5,
    });

    // validateValues called with (tx, workspaceId, 'TASK', incoming).
    expect(validateValues).toHaveBeenCalledWith(tx, WS_ID, 'TASK', { priority_score: 8 });
    const data = taskCreate.mock.calls[0][0].data;
    expect(data.metadata).toEqual({ customFields: { priority_score: 8 } });
    expect(data.recurrenceRule).toBe('FREQ=WEEKLY;INTERVAL=1');
    expect(data.estimatedHours).toBe(4.5);
  });

  it('does NOT touch metadata/validator when customFields is omitted', async () => {
    const validateValues = jest.fn();
    const taskCreate = jest.fn(async (arg: any) => ({ id: 't1', ...arg.data }));
    const tx = {
      project: { findFirst: async () => ({ id: 'p1', projectNumber: 'P-00001' }) },
      task: { create: taskCreate },
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS_ID),
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
      undefined,
      { customFields: { validateValues } } as any,
    );

    await tools.createTask(baseUser({ role: UserRole.STAFF }), { projectId: 'p1', title: 'T' });
    expect(validateValues).not.toHaveBeenCalled();
    expect(taskCreate.mock.calls[0][0].data.metadata).toBeUndefined();
  });
});

describe('ProjectOpsTools.addTaskComment — domain event', () => {
  // Minimal WorkspaceContextService stub: resolveAuthorized hands back the
  // active workspace, runForUser runs the callback against a fake tx (no DB).
  // This pins the MCP path's `task.comment.created` emit so MCP-posted task
  // comments fan out @mentions identically to the REST TasksService.addComment.
  const WS_ID = 'ws-1';

  function makeTools(overrides?: {
    taskFindFirst?: () => Promise<any>;
    taskCommentCreate?: () => Promise<any>;
  }) {
    const emit = jest.fn();
    const events = { emit } as any;
    const tx = {
      task: {
        findFirst: overrides?.taskFindFirst ?? (async () => ({ id: 'task1', projectId: 'p1' })),
      },
      taskComment: {
        create:
          overrides?.taskCommentCreate ??
          (async () => ({
            id: 'comment1',
            content: 'hey @bob',
            createdAt: new Date(),
            author: { firstName: 'A', lastName: 'B' },
          })),
      },
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_user: User, fn: (t: any) => Promise<any>) => fn(tx),
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      // prisma (unused — runForUser stub supplies tx)
      {} as any,
      // minio
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      // triage
      undefined,
      // tt
      null,
      // bearerToken
      workspace,
      events,
    );
    return { tools, emit };
  }

  const user = baseUser({ id: 'u1', role: UserRole.STAFF });

  it('emits task.comment.created with the expected payload after commit', async () => {
    const { tools, emit } = makeTools();

    await tools.addTaskComment(user, { taskId: 'task1', content: 'hey @bob' });

    // Byte-for-byte the same event + payload shape TasksService.addComment emits.
    expect(emit).toHaveBeenCalledWith('task.comment.created', {
      workspaceId: WS_ID,
      taskId: 'task1',
      commentId: 'comment1',
      authorId: 'u1',
      content: 'hey @bob',
    });
  });

  it('does NOT emit if the task is missing (create never runs)', async () => {
    const { tools, emit } = makeTools({ taskFindFirst: async () => null });

    await expect(tools.addTaskComment(user, { taskId: 'missing', content: 'x' })).rejects.toThrow(
      /Task not found/,
    );
    expect(emit).not.toHaveBeenCalled();
  });
});

describe('ProjectOpsTools — agent-surface gap tools', () => {
  // Tools added to close the gaps the agent-readiness eval exposed:
  // create_custom_field, issue_invoice, archive_project, and the member tools.
  // We assert each tool's OWN gate + validation + delegation; the deeper RBAC
  // (CustomFieldsService conflict handling, the billable rollup, the
  // WorkspacesService OWNER/last-owner rules) is the delegated service's
  // contract and is covered by those services' own tests.
  const WS = 'ws-gap';

  function makeGapTools() {
    const workspace = { resolveAuthorized: jest.fn(async () => WS) } as any;
    const customFields = { create: jest.fn(async () => ({ id: 'cf-new', key: 'risk_level' })) };
    const rollup = {
      createBillableDraft: jest.fn(async () => ({ status: 'SENT', invoiceId: 'inv-1' })),
    };
    const tt = { timer: {}, timeEntry: {}, timesheet: {}, reports: {}, rollup, workspace } as any;
    const workspaceAdmin = {
      listMembers: jest.fn(async () => ({ members: [{ userKey: 'u-1' }] })),
      addMember: jest.fn(async () => ({ status: 'invited', inviteUrl: 'https://x/invite' })),
      updateMemberRole: jest.fn(async () => ({ userKey: 'u-1', role: 'MANAGER' })),
      removeMember: jest.fn(async () => ({ removed: true })),
    };
    const wave2 = { reporting: {}, capacity: {}, automations: {}, customFields, approvals: {} };
    const tools = new ProjectOpsTools(
      {} as any,
      // prisma
      {} as any,
      // minio
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      // triage
      tt,
      // tt (issue_invoice → createBillableDraft)
      null,
      // bearerToken
      workspace,
      undefined,
      // events
      wave2 as any,
      workspaceAdmin as any,
    );
    return { tools, customFields, rollup, workspaceAdmin };
  }

  const admin = baseUser({ role: UserRole.ADMIN });
  const staff = baseUser({ role: UserRole.STAFF });
  const client = baseUser({ role: UserRole.CLIENT });

  it('create_custom_field rejects CLIENT and validates entity + type', async () => {
    const { tools, customFields } = makeGapTools();
    await expect(
      tools.createCustomField(client, { entity: 'TASK', label: 'L', type: 'TEXT' }),
    ).rejects.toThrow(/Read-only role/);
    await expect(
      tools.createCustomField(staff, { entity: 'NOPE', label: 'L', type: 'TEXT' }),
    ).rejects.toThrow(/Invalid entity/);
    await expect(
      tools.createCustomField(staff, { entity: 'PROJECT', label: 'L', type: 'NOPE' }),
    ).rejects.toThrow(/Invalid type/);
    expect(customFields.create).not.toHaveBeenCalled();
  });

  it('create_custom_field forwards a valid definition to CustomFieldsService.create', async () => {
    const { tools, customFields } = makeGapTools();
    await tools.createCustomField(staff, {
      entity: 'PROJECT',
      label: 'Risk Level',
      type: 'SELECT',
      options: ['low', 'high'],
    });
    expect(customFields.create).toHaveBeenCalledWith(
      WS,
      staff,
      expect.objectContaining({
        entity: 'PROJECT',
        label: 'Risk Level',
        type: 'SELECT',
        options: ['low', 'high'],
      }),
    );
  });

  it('issue_invoice delegates to createBillableDraft with issue=true', async () => {
    const { tools, rollup } = makeGapTools();
    await tools.issueInvoice(admin, { projectId: 'p-1', groupBy: 'TASK' });
    expect(rollup.createBillableDraft).toHaveBeenCalledTimes(1);
    const billArgs = rollup.createBillableDraft.mock.calls[0] as any[];
    expect(billArgs[2]).toEqual(
      expect.objectContaining({ projectId: 'p-1', groupBy: 'TASK', issue: true }),
    );
  });

  it('PO-MSD2-3: sync_invoice_status without a bearer is a tool error, not synced:0', async () => {
    const { tools, rollup } = makeGapTools();
    (rollup as any).syncInvoiceStatuses = jest.fn(async () => ({ synced: 0 }));
    const run = tools.syncInvoiceStatus(admin, {});
    await expect(run).rejects.toBeInstanceOf(ToolError);
    await expect(run).rejects.toThrow(
      'Invoice status sync needs a bearer token; invoice statuses were not updated',
    );
    expect((rollup as any).syncInvoiceStatuses).not.toHaveBeenCalled();
  });

  it('archive_project rejects CLIENT and requires an identifier (gate fires pre-DB)', async () => {
    const { tools } = makeGapTools();
    await expect(tools.archiveProject(client, { projectNumber: 'P-1' })).rejects.toThrow(
      /Read-only role/,
    );
    await expect(tools.archiveProject(staff, {})).rejects.toThrow(/Either id or projectNumber/);
  });

  it('list_members delegates to WorkspacesService with the active workspace', async () => {
    const { tools, workspaceAdmin } = makeGapTools();
    await tools.listMembers(admin, {} as any);
    expect(workspaceAdmin.listMembers).toHaveBeenCalledWith(admin, WS);
  });

  it('invite_member requires email, validates role, then forwards to addMember', async () => {
    const { tools, workspaceAdmin } = makeGapTools();
    await expect(tools.inviteMember(admin, { email: '' })).rejects.toThrow(/email/);
    await expect(tools.inviteMember(admin, { email: 'a@b.com', role: 'WIZARD' })).rejects.toThrow(
      /Invalid role/,
    );
    expect(workspaceAdmin.addMember).not.toHaveBeenCalled();
    await tools.inviteMember(admin, { email: 'a@b.com', role: 'MANAGER' });
    expect(workspaceAdmin.addMember).toHaveBeenCalledWith(
      admin,
      WS,
      expect.objectContaining({ email: 'a@b.com', role: 'MANAGER' }),
    );
  });

  it('update_member_role requires userKey + valid role, then forwards', async () => {
    const { tools, workspaceAdmin } = makeGapTools();
    await expect(tools.updateMemberRole(admin, { userKey: '', role: 'MANAGER' })).rejects.toThrow(
      /userKey/,
    );
    await expect(tools.updateMemberRole(admin, { userKey: 'u-1', role: 'WIZARD' })).rejects.toThrow(
      /Invalid role/,
    );
    expect(workspaceAdmin.updateMemberRole).not.toHaveBeenCalled();
    await tools.updateMemberRole(admin, { userKey: 'u-1', role: 'OWNER' });
    expect(workspaceAdmin.updateMemberRole).toHaveBeenCalledWith(admin, WS, 'u-1', 'OWNER');
  });

  it('remove_member requires userKey, then forwards', async () => {
    const { tools, workspaceAdmin } = makeGapTools();
    await expect(tools.removeMember(admin, { userKey: '' })).rejects.toThrow(/userKey/);
    await tools.removeMember(admin, { userKey: 'u-1' });
    expect(workspaceAdmin.removeMember).toHaveBeenCalledWith(admin, WS, 'u-1');
  });

  it('submit_candidate_action_items resolves workspace via resolveAuthorized (not env default)', async () => {
    // Partner-user parity: claimless callers must land on DEFAULT MEMBERSHIP,
    // never DEFAULT_WORKSPACE_ID. Pins the membership-aware chokepoint.
    const resolveAuthorized = jest.fn(async () => 'ws-partner-default');
    const ingestCandidates = jest.fn(async () => ({ created: 1, skipped: 0, proposals: [] }));
    const triage = { ingestCandidates } as any;
    const workspace = { resolveAuthorized } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      triage,
      undefined,
      null,
      workspace,
    );
    const staffUser = baseUser({ role: UserRole.STAFF });
    await tools.submitCandidateActionItems(staffUser, {
      items: [{ text: 'Ship MCP parity docs' }],
      sourceType: 'MANUAL',
    });
    // Second arg = the request-addressed (X-Workspace-Id) workspace; null here
    // because none was threaded in — claim/default-membership resolution.
    expect(resolveAuthorized).toHaveBeenCalledWith(staffUser, null);
    expect(ingestCandidates).toHaveBeenCalledWith(
      'ws-partner-default',
      staffUser,
      expect.arrayContaining([expect.objectContaining({ text: 'Ship MCP parity docs' })]),
    );
  });

  it('submit_candidate_action_items maps sourceRef through to the ingest (PO-TRIAGE-CTX-R9)', async () => {
    const ingestCandidates = jest.fn(async () => ({ created: 1, skipped: 0, proposals: [] }));
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      { ingestCandidates } as any,
      undefined,
      null,
      { resolveAuthorized: jest.fn(async () => 'ws-1') } as any,
    );
    const staffUser = baseUser({ role: UserRole.STAFF });
    const ref = { meetingTitle: 'Weekly sync', meetingDate: '2026-12-01' };
    await tools.submitCandidateActionItems(staffUser, {
      items: [{ text: 'a', sourceRef: ref }, { text: 'b' }],
    });
    const items = (ingestCandidates.mock.calls[0] as any[])[2];
    expect(items[0].sourceRef).toEqual(ref);
    expect(items[1].sourceRef).toBeUndefined();
  });

  it('member tools fail loudly when WorkspacesService is not wired', async () => {
    const workspace = { resolveAuthorized: jest.fn(async () => WS) } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
      undefined,
      undefined,
      // workspaceAdmin omitted
    );
    await expect(tools.listMembers(admin, {} as any)).rejects.toThrow(
      /Workspace administration is not enabled/,
    );
  });
});

describe('ProjectOpsTools — triage review tools', () => {
  const WS = 'ws-triage';

  function makeTools(triage: any) {
    const workspace = { resolveAuthorized: jest.fn(async () => WS) } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      triage,
      undefined,
      null,
      workspace,
    );
    return { tools, workspace };
  }

  it('lists proposals through the workspace-aware triage service', async () => {
    const listProposals = jest.fn(async () => [
      { id: 'proposal-1', sourceRef: { meetingTitle: 'Weekly sync' } },
    ]);
    const { tools, workspace } = makeTools({ listProposals });
    const user = baseUser({ role: UserRole.STAFF });

    await tools.listTriageProposals(user, { status: 'PENDING', limit: 25, offset: 5 });

    expect(workspace.resolveAuthorized).toHaveBeenCalledWith(user, null);
    expect(listProposals).toHaveBeenCalledWith(WS, user, {
      status: 'PENDING',
      limit: 25,
      offset: 5,
    });
  });

  it('refuses to list proposals for a CLIENT before touching the service', async () => {
    const listProposals = jest.fn(async () => []);
    const { tools, workspace } = makeTools({ listProposals });

    await expect(
      tools.listTriageProposals(baseUser({ role: UserRole.CLIENT }), {}),
    ).rejects.toThrow(/not available to client accounts/);

    expect(workspace.resolveAuthorized).not.toHaveBeenCalled();
    expect(listProposals).not.toHaveBeenCalled();
  });

  it('rules proposals through the shared service and gates CLIENT writes', async () => {
    const applyDecisions = jest.fn(async () => [{ id: 'proposal-1', ok: true, taskId: 'task-1' }]);
    const { tools } = makeTools({ applyDecisions });
    const staff = baseUser({ role: UserRole.STAFF });
    const decisions = [
      {
        proposalId: 'proposal-1',
        action: 'approve',
        targetProjectId: 'project-1',
      },
    ] as any;

    await expect(
      tools.ruleTriageProposals(baseUser({ role: UserRole.CLIENT }), { decisions }),
    ).rejects.toThrow(/Read-only role/);
    await tools.ruleTriageProposals(staff, { decisions });

    expect(applyDecisions).toHaveBeenCalledWith('ws-triage', staff, decisions);
  });

  it('returns a clear error when triage is not wired', async () => {
    const { tools } = makeTools(undefined);
    await expect(tools.listTriageProposals(baseUser({ role: UserRole.STAFF }), {})).rejects.toThrow(
      /Triage is not enabled/,
    );
  });
});

describe('ProjectOpsTools.updateBillingFields', () => {
  function setup() {
    const update = jest.fn(async () => ({ id: 'p1' }));
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ billingAmount: '25.00' }]),
      project: {
        create: jest.fn().mockResolvedValue({ id: 'p1' }),
        findFirst: jest.fn(async () => ({
          id: 'p1',
          projectNumber: 'P-1',
          billingAmount: '25.00',
          flatFeeAmount: '1250.00',
          flatFeeInvoicedAt: new Date('2026-09-30T12:00:00Z'),
        })),
        update,
      },
    };
    const workspace = {
      resolveAuthorized: jest.fn(async () => 'ws-1'),
      runForUser: jest.fn(async (_user: any, fn: (scopedTx: any) => any) => fn(tx)),
    };
    const audit = { log: jest.fn() };
    const projects = new ProjectsService({} as any, audit as any, workspace as any, {} as any);
    jest.spyOn(projects, 'nextProjectNumber').mockResolvedValue('P-1');
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      projects,
      undefined,
      undefined,
      null,
      workspace as any,
    );

    return { tools, update, audit, tx, find: tx.project.findFirst };
  }

  it('audits only supplied billing links on generic project creation and update', async () => {
    const { tools, tx, audit } = setup();
    const admin = baseUser({ role: UserRole.ADMIN });
    const customerOpsCustomerId = '550e8400-e29b-41d4-a716-446655440000';
    const target = {
      workspaceId: 'ws-1',
      userId: admin.id,
      projectId: 'p1',
      resource: 'Project',
      resourceId: 'p1',
    };
    await tools.createProject(admin, {
      title: 'Launch',
      clientName: 'Example',
      customerOpsCustomerId,
    });
    expect(audit.log).toHaveBeenCalledWith(
      { ...target, action: 'CREATE', details: { customerOpsCustomerId } },
      tx,
    );
    await tools.updateProject(admin, { id: 'p1', title: 'Start', contactOpsContactId: null });
    expect(audit.log).toHaveBeenCalledWith(
      { ...target, action: 'UPDATE', details: { contactOpsContactId: null } },
      tx,
    );
    await tools.updateProject(admin, { id: 'p1', title: 'Finish' });
    expect(audit.log).toHaveBeenCalledTimes(2);
  });

  it.each([
    { customerOpsCustomerId: '550e8400-e29b-41d4-a716-446655440000' },
    { contactOpsContactId: null },
  ])('blocks STAFF from setting or clearing billing links %j', async (links) => {
    const { tools, find } = setup();
    const staff = baseUser({});
    await expect(
      tools.createProject(staff, { title: 'Launch', clientName: 'Example', ...links }),
    ).rejects.toThrow(/ADMIN or MANAGER/);
    await expect(tools.updateProject(staff, { id: 'p1', ...links })).rejects.toThrow(
      /ADMIN or MANAGER/,
    );
    expect(find).not.toHaveBeenCalled();
  });

  it.each([
    { amountPaid: -1 },
    { amountPaid: 0.001 },
    { amountPaid: 100_000_000 },
    { amountPaid: 25.01 },
    { billingAmount: 5, amountPaid: 6 },
  ])('refuses invalid MCP payment %j', async (payment) => {
    const { tools, update } = setup();
    await expect(
      tools.updateBillingFields(baseUser({ role: UserRole.ADMIN }), { id: 'p1', ...payment }),
    ).rejects.toThrow(/payment amount/);
    expect(update).not.toHaveBeenCalled();
  });

  it('uses the resulting payment for total edits and permits unrelated legacy edits', async () => {
    const { tools, tx, update } = setup();
    const admin = baseUser({ role: UserRole.ADMIN });
    tx.$queryRaw.mockResolvedValue([{ billingAmount: '10.00', amountPaid: '12.00' }]);
    await expect(tools.updateBillingFields(admin, { id: 'p1', billingAmount: 9 })).rejects.toThrow(
      /payment amount/,
    );
    expect(update).not.toHaveBeenCalled();
    await tools.updateBillingFields(admin, { id: 'p1', paymentStatus: 'PAID' });
    await tools.updateBillingFields(admin, { id: 'p1', billingAmount: 9, amountPaid: 9 });
    await tools.updateBillingFields(admin, { id: 'p1', billingAmount: 0, amountPaid: null });
    expect(update).toHaveBeenCalledTimes(3);
  });

  it('checks the locked total when a refresh lowered it after lookup', async () => {
    const { tools, tx, update, audit } = setup();
    tx.$queryRaw.mockResolvedValue([{ billingAmount: '5.00' }]);
    await expect(
      tools.updateBillingFields(baseUser({ role: UserRole.ADMIN }), { id: 'p1', amountPaid: 10 }),
    ).rejects.toThrow(/payment amount/);
    expect(tx.$queryRaw).toHaveBeenCalledWith(expect.anything(), 'p1', 'ws-1');
    expect(update).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('persists the MCP payment audit in the project transaction and propagates failures', async () => {
    const { tools, tx, audit } = setup();
    audit.log.mockRejectedValue(new Error('audit failed'));
    const admin = baseUser({ role: UserRole.ADMIN });
    await expect(tools.updateBillingFields(admin, { id: 'p1', amountPaid: 10 })).rejects.toThrow(
      'audit failed',
    );
    expect(tx.project.update).toHaveBeenCalledTimes(1);
    expect(audit.log).toHaveBeenCalledWith(
      {
        workspaceId: 'ws-1',
        userId: admin.id,
        action: 'UPDATE',
        resource: 'Project',
        projectId: 'p1',
        resourceId: 'p1',
        details: { amountPaid: 10 },
      },
      tx,
    );
  });

  it('MA4-2: refuses a sub-cent invoice total before the payment comparison', async () => {
    const { tools, tx, find, update } = setup();
    await expect(
      tools.updateBillingFields(baseUser({ role: UserRole.ADMIN }), {
        id: 'p1',
        billingAmount: 49.999,
      }),
    ).rejects.toThrow(/billingAmount/);
    expect(find).not.toHaveBeenCalled();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses an unknown paymentStatus before looking up the project', async () => {
    const { tools, find, update } = setup();
    await expect(
      tools.updateBillingFields(baseUser({ role: UserRole.ADMIN }), {
        id: 'p1',
        paymentStatus: 'UNKNOWN',
      }),
    ).rejects.toThrow(/paymentStatus/);
    expect(find).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses impossible payment dates before updating', async () => {
    const { tools, update } = setup();
    await expect(
      tools.updateBillingFields(baseUser({ role: UserRole.ADMIN }), {
        id: 'p1',
        paymentReceivedDate: '2026-02-29T00:00:00Z',
      }),
    ).rejects.toThrow(ToolError);
    expect(update).not.toHaveBeenCalled();
  });

  it('rejects an empty billing patch before the update', async () => {
    const { tools, update } = setup();
    await expect(
      tools.updateBillingFields(baseUser({ role: UserRole.ADMIN }), { id: 'p1' }),
    ).rejects.toThrow(/at least one/);
    expect(update).not.toHaveBeenCalled();
  });

  it('denies a STAFF caller even with billing scope before looking up the project', async () => {
    const { tools, update, find } = setup();
    expect(MCP_TOOL_SCOPE_MAP.update_billing_fields).toBe('write:billing');
    await expect(
      tools.updateBillingFields(baseUser({ role: UserRole.STAFF }), {
        id: 'p1',
        paymentStatus: 'PAID',
        amountPaid: 0,
      }),
    ).rejects.toThrow(/ADMIN or MANAGER/);
    expect(find).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it.each([UserRole.ADMIN, UserRole.MANAGER])('allows %s to record a payment', async (role) => {
    const { tools, update } = setup();
    const payment = { paymentStatus: 'PAID', amountPaid: 25 };
    await tools.updateBillingFields(baseUser({ role }), { id: 'p1', ...payment });
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'p1', workspaceId: 'ws-1' }, data: payment }),
    );
  });

  it('rejects changing an invoiced project flat fee inside the workspace tx', async () => {
    const { tools, update } = setup();
    await expect(
      tools.updateBillingFields(baseUser({ role: UserRole.ADMIN }), {
        id: 'p1',
        flatFeeAmount: 1251,
      }),
    ).rejects.toThrow(/already invoiced/);
    expect(update).not.toHaveBeenCalled();
  });
});

describe('normalizeTaskStatus / normalizeTaskPriority — forgiving filters', () => {
  it('returns undefined for empty / missing input (no filter)', () => {
    expect(normalizeTaskStatus(undefined)).toBeUndefined();
    expect(normalizeTaskStatus('')).toBeUndefined();
    expect(normalizeTaskPriority(undefined)).toBeUndefined();
    expect(normalizeTaskPriority('   ')).toBeUndefined();
  });

  it('case-normalizes valid TaskStatus values', () => {
    expect(normalizeTaskStatus('pending')).toBe('PENDING');
    expect(normalizeTaskStatus('in_progress')).toBe('IN_PROGRESS');
    expect(normalizeTaskStatus('  Completed ')).toBe('COMPLETED');
    expect(normalizeTaskStatus('backlog')).toBe('BACKLOG');
    expect(normalizeTaskStatus(' Backlog ')).toBe('BACKLOG');
  });

  it('case-normalizes valid TaskPriority values', () => {
    expect(normalizeTaskPriority('high')).toBe('HIGH');
    expect(normalizeTaskPriority('URGENT')).toBe('URGENT');
  });

  it('throws self-correcting errors for unknown status/priority', () => {
    expect(() => normalizeTaskStatus('active')).toThrow(
      /Invalid task status "active"\. Valid values: PENDING, IN_PROGRESS, WAITING_FOR_CLIENT, COMPLETED, CANCELLED, BACKLOG\./,
    );
    expect(() => normalizeTaskPriority('critical')).toThrow(
      /Invalid task priority "critical"\. Valid values: LOW, MEDIUM, HIGH, URGENT\./,
    );
  });

  it('case-normalizes valid task types and rejects unknown values cleanly', () => {
    expect(normalizeTaskType('review')).toBe('REVIEW');
    expect(() => normalizeTaskType('DEPLOYMENT')).toThrow(
      /Invalid task type "DEPLOYMENT"\. Valid values: TASK, MILESTONE, DELIVERABLE, REVIEW, MEETING, RESEARCH, OTHER\./,
    );
  });

  it('write handlers reject invalid enum values before touching Prisma', async () => {
    const tools = new ProjectOpsTools({} as any, {} as any, { log: () => {}, warn: () => {} }, {
      nextProjectNumber: async () => 'P-00001',
    } as any);
    const staff = baseUser({ role: UserRole.STAFF });

    await expect(
      tools.createTask(staff, { projectId: 'p1', title: 'T', type: 'BUG' }),
    ).rejects.toThrow(
      /Invalid task type "BUG"\. Valid values: TASK, MILESTONE, DELIVERABLE, REVIEW, MEETING, RESEARCH, OTHER\./,
    );
    await expect(tools.updateTask(staff, { taskId: 't1', priority: 'CRITICAL' })).rejects.toThrow(
      /Invalid task priority "CRITICAL"\. Valid values: LOW, MEDIUM, HIGH, URGENT\./,
    );
    await expect(tools.updateTaskStatus(staff, { taskId: 't1', status: 'ACTIVE' })).rejects.toThrow(
      /Invalid task status "ACTIVE"\. Valid values: PENDING, IN_PROGRESS, WAITING_FOR_CLIENT, COMPLETED, CANCELLED, BACKLOG\./,
    );
  });
});

describe('ProjectOpsTools.getTask — full detail + visibility', () => {
  const WS_ID = 'ws-1';

  function makeTools(overrides?: { taskFindFirst?: jest.Mock; depFindMany?: jest.Mock }) {
    const taskFindFirst =
      overrides?.taskFindFirst ??
      jest.fn(async () => ({
        id: 't1',
        title: 'Ship MCP',
        description: 'full body',
        type: 'TASK',
        status: 'IN_PROGRESS',
        priority: 'HIGH',
        dueDate: null,
        completedAt: null,
        parentTaskId: null,
        recurrenceRule: null,
        estimatedHours: 4,
        metadata: { customFields: { score: 1 } },
        billable: null,
        createdAt: new Date('2026-01-01'),
        updatedAt: new Date('2026-01-02'),
        project: {
          id: 'p1',
          projectNumber: 'P-00110',
          title: 'Project Ops',
          status: 'IN_PROGRESS',
          priority: 'HIGH',
        },
        createdBy: {
          id: 'u1',
          email: 'a@x.com',
          firstName: 'A',
          lastName: 'B',
          role: UserRole.STAFF,
        },
        assignedTo: {
          id: 'u2',
          email: 'b@x.com',
          firstName: 'B',
          lastName: 'C',
          role: UserRole.STAFF,
        },
        parentTask: null,
        _count: { comments: 3, subtasks: 1 },
      }));
    const depFindMany =
      overrides?.depFindMany ??
      jest
        .fn()
        // first call: dependsOn; second: blocks
        .mockResolvedValueOnce([
          {
            id: 'd1',
            type: 'FINISH_TO_START',
            createdAt: new Date(),
            predecessor: {
              id: 'pred1',
              title: 'Predecessor',
              status: 'PENDING',
              priority: 'MEDIUM',
              projectId: 'p1',
            },
          },
        ])
        .mockResolvedValueOnce([]);
    const tx = {
      task: { findFirst: taskFindFirst },
      taskDependency: { findMany: depFindMany },
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS_ID),
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    return { tools, taskFindFirst, depFindMany };
  }

  it('requires taskId', async () => {
    const { tools, taskFindFirst } = makeTools();
    await expect(tools.getTask(baseUser({ role: UserRole.STAFF }), { taskId: '' })).rejects.toThrow(
      /taskId is required/,
    );
    expect(taskFindFirst).not.toHaveBeenCalled();
  });

  it('scopes the lookup by visibility filter on the parent project', async () => {
    const { tools, taskFindFirst } = makeTools();
    const user = baseUser({ id: 'staff-1', role: UserRole.STAFF });
    const result = await tools.getTask(user, { taskId: 't1' });

    const where = (taskFindFirst.mock.calls[0] as any[])[0].where;
    expect(where.id).toBe('t1');
    expect(where.workspaceId).toBe(WS_ID);
    expect(where.project).toEqual({
      OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }],
      workspaceId: WS_ID,
    });
    // Flattened counters + dependency graph for agents.
    expect(result.commentsCount).toBe(3);
    expect(result.subtasksCount).toBe(1);
    expect(result.dependencies.dependsOn).toHaveLength(1);
    expect(result.dependencies.blocks).toEqual([]);
    expect(result.isBlocked).toBe(true);
    expect(result.openBlockers).toEqual([
      { id: 'pred1', title: 'Predecessor', status: TaskStatus.PENDING },
    ]);
    expect(result.description).toBe('full body');
    expect(result.project.projectNumber).toBe('P-00110');
    expect(result.assignedTo?.id).toBe('u2');
    // Raw Prisma _count bag is not leaked.
    expect((result as any)._count).toBeUndefined();
  });

  it('throws when the task is missing or not visible', async () => {
    const { tools } = makeTools({
      taskFindFirst: jest.fn(async () => null),
      depFindMany: jest.fn(),
    });
    await expect(
      tools.getTask(baseUser({ role: UserRole.STAFF }), { taskId: 'missing' }),
    ).rejects.toThrow(/Task not found or you don't have access/);
  });

  it('strips quote foreign ids from metadata for a CLIENT caller', async () => {
    const { tools } = makeTools({
      taskFindFirst: jest.fn(async () => ({
        id: 't1',
        title: 'Ship MCP',
        metadata: {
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
        },
        project: { id: 'p1' },
        _count: { comments: 0, subtasks: 0 },
      })),
      depFindMany: jest.fn().mockResolvedValue([]),
    });
    const result: any = await tools.getTask(baseUser({ role: UserRole.CLIENT }), { taskId: 't1' });
    expect(result.metadata.quote).toEqual({
      number: 'Q-2026-0001',
      version: 1,
      line_kind: 'milestone',
      position: 2,
      weeks: 3,
    });
    const wire = JSON.stringify(result);
    expect(wire).not.toContain('customer_ops_quote_id');
    expect(wire).not.toContain('customer_ops_line_id');
    expect(wire).not.toContain('option_group');
  });
});

describe('ProjectOpsTools.listProjectTasks — filters + pagination window', () => {
  const WS_ID = 'ws-1';

  function makeTools(overrides?: {
    projectFindFirst?: jest.Mock;
    taskFindMany?: jest.Mock;
    taskCount?: jest.Mock;
  }) {
    const projectFindFirst =
      overrides?.projectFindFirst ??
      jest.fn(async () => ({
        id: 'p1',
        projectNumber: 'P-00110',
        title: 'Project Ops',
        status: 'IN_PROGRESS',
      }));
    const taskFindMany =
      overrides?.taskFindMany ??
      jest.fn(async () => [
        {
          id: 't1',
          title: 'A',
          description: null,
          type: 'TASK',
          status: 'PENDING',
          priority: 'HIGH',
          dueDate: null,
          completedAt: null,
          estimatedHours: null,
          parentTaskId: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          assignedTo: null,
          createdBy: { id: 'u1', firstName: 'A', lastName: 'B', email: 'a@x.com' },
          _count: { comments: 0, subtasks: 0 },
        },
      ]);
    const taskCount = overrides?.taskCount ?? jest.fn(async () => 42);
    const tx = {
      project: { findFirst: projectFindFirst },
      task: { findMany: taskFindMany, count: taskCount },
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS_ID),
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    return { tools, projectFindFirst, taskFindMany, taskCount };
  }

  it('requires projectId or projectNumber', async () => {
    const { tools, projectFindFirst } = makeTools();
    await expect(tools.listProjectTasks(baseUser({ role: UserRole.STAFF }), {})).rejects.toThrow(
      /Either projectId or projectNumber/,
    );
    expect(projectFindFirst).not.toHaveBeenCalled();
  });

  it('matches project key against EITHER id or projectNumber (dual-key)', async () => {
    const { tools, projectFindFirst, taskFindMany, taskCount } = makeTools();
    const user = baseUser({ id: 'staff-1', role: UserRole.STAFF });

    const result = await tools.listProjectTasks(user, {
      projectNumber: 'P-00110',
      status: 'pending',
      priority: 'high',
      limit: 10,
      offset: 5,
    });

    const projWhere = (projectFindFirst.mock.calls[0] as any[])[0].where;
    expect(projWhere.AND).toEqual([
      { OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }], workspaceId: WS_ID },
      { OR: [{ id: 'P-00110' }, { projectNumber: 'P-00110' }] },
    ]);

    const taskArgs = (taskFindMany.mock.calls[0] as any[])[0];
    expect(taskArgs.where).toEqual({
      projectId: 'p1',
      // PO-CDX30-C2 r4 R4-S1: every branch carries the workspace.
      workspaceId: WS_ID,
      status: 'PENDING',
      priority: 'HIGH',
    });
    expect(taskArgs.skip).toBe(5);
    expect(taskArgs.take).toBe(10);
    expect(taskArgs.orderBy).toEqual([
      { priority: 'desc' },
      { dueDate: 'asc' },
      { createdAt: 'desc' },
    ]);
    expect(taskCount).toHaveBeenCalledWith({ where: taskArgs.where });

    // Explicit window echoed in the response for agents.
    expect(result).toMatchObject({
      project: { id: 'p1', projectNumber: 'P-00110' },
      count: 1,
      total: 42,
      offset: 5,
      limit: 10,
    });
    expect(result.tasks[0].commentsCount).toBe(0);
    expect((result.tasks[0] as any)._count).toBeUndefined();
  });

  it('defaults limit=25 offset=0 and caps limit at 100', async () => {
    const { tools, taskFindMany } = makeTools();
    await tools.listProjectTasks(baseUser({ role: UserRole.ADMIN }), {
      projectId: 'p1',
      limit: 999,
      offset: -3,
    });
    const taskArgs = (taskFindMany.mock.calls[0] as any[])[0];
    expect(taskArgs.take).toBe(100);
    expect(taskArgs.skip).toBe(0);
  });

  it('returns an empty page with total when offset is beyond the matches', async () => {
    const taskFindMany = jest.fn(async () => []);
    const taskCount = jest.fn(async () => 2);
    const { tools } = makeTools({ taskFindMany, taskCount });

    const result = await tools.listProjectTasks(baseUser({ role: UserRole.ADMIN }), {
      projectId: 'p1',
      limit: 2,
      offset: 10,
    });

    expect(result).toMatchObject({ tasks: [], count: 0, total: 2, offset: 10, limit: 2 });
    expect((taskFindMany.mock.calls[0] as any[])[0]).toMatchObject({ skip: 10, take: 2 });
  });

  it('filters project tasks by BACKLOG when asked', async () => {
    const { tools, taskFindMany } = makeTools();
    await tools.listProjectTasks(baseUser({ role: UserRole.STAFF }), {
      projectId: 'p1',
      status: 'backlog',
    });
    expect((taskFindMany.mock.calls[0] as any[])[0].where).toEqual({
      projectId: 'p1',
      workspaceId: WS_ID,
      status: 'BACKLOG',
    });
  });

  it('open-work reads leave BACKLOG out and keep the existing open statuses', async () => {
    const { tools, taskFindMany } = makeTools();
    await tools.listProjectTasks(baseUser({ role: UserRole.STAFF }), { projectId: 'p1' }, true);
    expect((taskFindMany.mock.calls[0] as any[])[0].where.status).toEqual({
      notIn: ['COMPLETED', 'CANCELLED', 'BACKLOG'],
    });
    expect((taskFindMany.mock.calls[0] as any[])[0].where.status.notIn).not.toEqual(
      expect.arrayContaining(['PENDING', 'IN_PROGRESS', 'WAITING_FOR_CLIENT']),
    );
  });

  it('rejects unknown status before hitting the DB', async () => {
    const { tools, projectFindFirst } = makeTools();
    await expect(
      tools.listProjectTasks(baseUser({ role: UserRole.STAFF }), {
        projectId: 'p1',
        status: 'active',
      }),
    ).rejects.toThrow(/Invalid task status "active"/);
    expect(projectFindFirst).not.toHaveBeenCalled();
  });

  it('throws when the project is missing or not visible', async () => {
    const { tools } = makeTools({
      projectFindFirst: jest.fn(async () => null),
    });
    await expect(
      tools.listProjectTasks(baseUser({ role: UserRole.STAFF }), {
        projectId: 'missing',
      }),
    ).rejects.toThrow(/Project not found or you don't have access/);
  });

  it('nulls a parentTaskId whose parent is outside the workspace', async () => {
    const taskFindMany = jest.fn(async () => [
      {
        id: 'child-1',
        title: 'Child',
        description: null,
        type: 'TASK',
        status: 'PENDING',
        priority: 'HIGH',
        dueDate: null,
        completedAt: null,
        estimatedHours: null,
        parentTaskId: 'foreign-parent',
        parentTask: { workspaceId: 'ws-foreign' },
        createdAt: new Date(),
        updatedAt: new Date(),
        assignedTo: null,
        createdBy: null,
        _count: { comments: 0, subtasks: 0 },
      },
    ]);
    const { tools } = makeTools({ taskFindMany });

    const result = await tools.listProjectTasks(baseUser({ role: UserRole.ADMIN }), {
      projectId: 'p1',
    });

    expect(result.tasks[0].parentTaskId).toBeNull();
    expect((taskFindMany.mock.calls as any[][])[0][0].select.parentTask).toEqual({
      select: { workspaceId: true },
    });
  });
});

describe('ProjectOpsTools.getRecentActivity — child rows carry the workspace', () => {
  const WS_ID = 'ws-1';

  it('scopes both comments and tasks by their own workspace', async () => {
    const commentFindMany = jest.fn(async () => []);
    const taskFindMany = jest.fn(async () => []);
    const tx = {
      comment: { findMany: commentFindMany },
      task: { findMany: taskFindMany },
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS_ID),
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );

    await tools.getRecentActivity(baseUser({ id: 'staff-1', role: UserRole.STAFF }), {});

    expect((commentFindMany.mock.calls as any[][])[0][0].where).toEqual({
      workspaceId: WS_ID,
      project: {
        OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }],
        workspaceId: WS_ID,
      },
    });
    expect((taskFindMany.mock.calls as any[][])[0][0].where).toEqual({
      workspaceId: WS_ID,
      project: {
        OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }],
        workspaceId: WS_ID,
      },
    });
  });
});

describe('ProjectOpsTools dependency enforcement', () => {
  const WS_ID = 'ws-1';

  function makeTools(overrides?: {
    taskFindFirst?: jest.Mock;
    taskUpdate?: jest.Mock;
    depFindMany?: jest.Mock;
    depFindUnique?: jest.Mock;
    hasManagementRole?: jest.Mock;
  }) {
    const taskFindFirst =
      overrides?.taskFindFirst ??
      jest.fn(async () => ({
        id: 't1',
        workspaceId: WS_ID,
        projectId: 'p1',
        status: TaskStatus.IN_PROGRESS,
      }));
    const taskUpdate =
      overrides?.taskUpdate ??
      jest.fn(async (args: any) => ({
        id: 't1',
        projectId: 'p1',
        title: 'Successor',
        ...args.data,
      }));
    const depFindMany = overrides?.depFindMany ?? jest.fn(async () => []);
    const depFindUnique =
      overrides?.depFindUnique ??
      jest.fn(async () => ({
        id: 'dep-1',
        workspaceId: WS_ID,
        predecessorId: 'pred-1',
        successorId: 't1',
      }));
    const taskDependency = {
      findMany: depFindMany,
      findUnique: depFindUnique,
      create: jest.fn(async (args: any) => ({ id: 'dep-1', ...args.data })),
      delete: jest.fn(async () => undefined),
    };
    const tx = {
      task: { findFirst: taskFindFirst, update: taskUpdate },
      taskDependency,
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS_ID),
      hasManagementRole: overrides?.hasManagementRole ?? jest.fn(async () => false),
    } as any;
    const audit = { log: jest.fn(async () => null) };
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
      undefined,
      undefined,
      undefined,
      undefined,
      audit as any,
    );
    return { tools, tx, taskFindFirst, taskUpdate, depFindMany, audit, workspace };
  }

  it('rejects self-dependencies and cycles', async () => {
    const self = makeTools();
    await expect(
      self.tools.addTaskDependency(baseUser({ role: UserRole.STAFF }), {
        taskId: 't1',
        dependsOnTaskId: 't1',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    const cycle = makeTools({
      taskFindFirst: jest.fn(async (args: any) => ({
        id: args.where.id,
        workspaceId: WS_ID,
        projectId: 'p1',
        status: TaskStatus.PENDING,
      })),
      depFindMany: jest.fn(async (args: any) =>
        args.where?.successorId?.in?.includes('A') ? [{ predecessorId: 'B' }] : [],
      ),
    });
    await expect(
      cycle.tools.addTaskDependency(baseUser({ role: UserRole.STAFF }), {
        taskId: 'B',
        dependsOnTaskId: 'A',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a cross-workspace dependency endpoint', async () => {
    const tools = makeTools({
      taskFindFirst: jest.fn(async (args: any) => ({
        id: args.where.id,
        workspaceId: args.where.id === 'foreign' ? 'ws-other' : WS_ID,
        projectId: 'p1',
        status: TaskStatus.PENDING,
      })),
    });

    await expect(
      tools.tools.addTaskDependency(baseUser({ role: UserRole.STAFF }), {
        taskId: 't1',
        dependsOnTaskId: 'foreign',
      }),
    ).rejects.toThrow(/Task not found or no access/);
  });

  it('patches a task to BACKLOG and does not stamp completedAt', async () => {
    const tools = makeTools();
    const updated = await tools.tools.updateTaskStatus(baseUser({ role: UserRole.STAFF }), {
      taskId: 't1',
      status: 'backlog',
    });
    expect(tools.taskUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: 'BACKLOG', completedAt: null },
      }),
    );
    expect(updated.status).toBe('BACKLOG');
  });

  it('still patches an existing status to PENDING', async () => {
    const tools = makeTools();
    await tools.tools.updateTaskStatus(baseUser({ role: UserRole.STAFF }), {
      taskId: 't1',
      status: 'PENDING',
    });
    expect(tools.taskUpdate.mock.calls[0][0].data.status).toBe('PENDING');
  });

  it('returns 409 with open blockers from update_task_status', async () => {
    const tools = makeTools({
      depFindMany: jest.fn(async (args: any) =>
        args.where?.successorId === 't1'
          ? [
              {
                predecessor: {
                  id: 'pred-1',
                  title: 'Finish predecessor',
                  status: TaskStatus.IN_PROGRESS,
                },
              },
            ]
          : [],
      ),
    });

    let error: any;
    try {
      await tools.tools.updateTaskStatus(baseUser({ role: UserRole.STAFF }), {
        taskId: 't1',
        status: TaskStatus.COMPLETED,
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getStatus()).toBe(409);
    expect(error.getResponse()).toMatchObject({
      openBlockers: [{ id: 'pred-1', title: 'Finish predecessor', status: TaskStatus.IN_PROGRESS }],
    });
    expect(tools.taskUpdate).not.toHaveBeenCalled();
  });

  it('allows a MANAGER override and audits blockers, but refuses a MEMBER', async () => {
    const blockers = jest.fn(async (args: any) =>
      args.where?.successorId === 't1'
        ? [{ predecessor: { id: 'pred-1', title: 'Open', status: TaskStatus.PENDING } }]
        : [],
    );
    const managerTools = makeTools({
      depFindMany: blockers,
      hasManagementRole: jest.fn(async () => true),
    });
    const manager = baseUser({ role: UserRole.MANAGER });
    await managerTools.tools.updateTaskStatus(manager, {
      taskId: 't1',
      status: TaskStatus.COMPLETED,
      force: true,
    });
    expect(managerTools.audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        details: expect.objectContaining({
          blockers: [{ id: 'pred-1', title: 'Open', status: TaskStatus.PENDING }],
        }),
      }),
    );

    const memberTools = makeTools({
      depFindMany: blockers,
      hasManagementRole: jest.fn(async () => false),
    });
    await expect(
      memberTools.tools.updateTaskStatus(baseUser({ role: UserRole.STAFF }), {
        taskId: 't1',
        status: TaskStatus.COMPLETED,
        overrideDependencies: true,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(memberTools.taskUpdate).not.toHaveBeenCalled();
  });

  it('does not block completion when the FINISH_TO_START predecessor is CANCELLED', async () => {
    const tools = makeTools({
      depFindMany: jest.fn(async (args: any) =>
        args.where?.successorId === 't1'
          ? [{ predecessor: { id: 'pred-1', title: 'Cancelled', status: TaskStatus.CANCELLED } }]
          : [],
      ),
    });
    await expect(
      tools.tools.updateTaskStatus(baseUser({ role: UserRole.STAFF }), {
        taskId: 't1',
        status: TaskStatus.COMPLETED,
      }),
    ).resolves.toMatchObject({ status: TaskStatus.COMPLETED });
  });

  it('applies the completion gate to update_task too', async () => {
    const tools = makeTools({
      depFindMany: jest.fn(async (args: any) =>
        args.where?.successorId === 't1'
          ? [{ predecessor: { id: 'pred-1', title: 'Open', status: TaskStatus.PENDING } }]
          : [],
      ),
    });
    await expect(
      tools.tools.updateTask(baseUser({ role: UserRole.STAFF }), {
        taskId: 't1',
        status: TaskStatus.COMPLETED,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('removes a dependency only when both endpoints are visible in the workspace', async () => {
    const tools = makeTools();
    await expect(
      tools.tools.removeTaskDependency(baseUser({ role: UserRole.STAFF }), {
        dependencyId: 'dep-1',
      }),
    ).resolves.toEqual({ deleted: true, dependencyId: 'dep-1' });
    expect(tools.tx.taskDependency.delete).toHaveBeenCalledWith({ where: { id: 'dep-1' } });
  });
});

describe('ProjectOpsTools.createTask — parentTaskId subtask validation', () => {
  // Mirrors TasksService.createInTx: parent must resolve under the workspace
  // tx (cross-workspace → not found) and must share the same project.
  const WS_ID = 'ws-1';

  function makeTools(overrides?: {
    parent?: { id: string; projectId: string } | null;
    projectId?: string;
  }) {
    const taskCreate = jest.fn(async (arg: any) => ({
      id: 'child-1',
      parentTaskId: arg.data.parentTaskId ?? null,
      ...arg.data,
      project: { projectNumber: 'P-00001', title: 'Proj' },
    }));
    const taskFindFirst = jest.fn(async () =>
      overrides && 'parent' in overrides ? overrides.parent : { id: 'parent-1', projectId: 'p1' },
    );
    const tx = {
      project: {
        findFirst: async () => ({
          id: overrides?.projectId ?? 'p1',
          projectNumber: 'P-00001',
        }),
      },
      task: { create: taskCreate, findFirst: taskFindFirst },
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS_ID),
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    return { tools, taskCreate, taskFindFirst };
  }

  it('rejects a missing parent task', async () => {
    const { tools, taskCreate, taskFindFirst } = makeTools({ parent: null });
    await expect(
      tools.createTask(baseUser({ role: UserRole.STAFF }), {
        projectId: 'p1',
        title: 'Child',
        parentTaskId: 'missing',
      }),
    ).rejects.toThrow(/Parent task with ID missing not found/);
    expect(taskFindFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: 'missing', workspaceId: WS_ID }),
      select: { id: true, projectId: true },
    });
    expect(taskCreate).not.toHaveBeenCalled();
  });

  it('rejects a parent in a different project', async () => {
    const { tools, taskCreate } = makeTools({
      parent: { id: 'parent-1', projectId: 'OTHER' },
    });
    await expect(
      tools.createTask(baseUser({ role: UserRole.STAFF }), {
        projectId: 'p1',
        title: 'Child',
        parentTaskId: 'parent-1',
      }),
    ).rejects.toThrow(/Parent task must belong to the same project as the subtask/);
    expect(taskCreate).not.toHaveBeenCalled();
  });

  it('accepts a same-project parent and persists parentTaskId', async () => {
    const { tools, taskCreate } = makeTools({
      parent: { id: 'parent-1', projectId: 'p1' },
    });
    const result = await tools.createTask(baseUser({ role: UserRole.STAFF }), {
      projectId: 'p1',
      title: 'Child',
      parentTaskId: 'parent-1',
    });
    expect(taskCreate).toHaveBeenCalled();
    const data = taskCreate.mock.calls[0][0].data;
    expect(data.parentTaskId).toBe('parent-1');
    expect(data.projectId).toBe('p1');
    expect(result.parentTaskId).toBe('parent-1');
  });

  it('creates a task in BACKLOG when status is set, and omits status otherwise', async () => {
    const backlog = makeTools();
    await backlog.tools.createTask(baseUser({ role: UserRole.STAFF }), {
      projectId: 'p1',
      title: 'Filed',
      status: 'backlog',
    });
    expect(backlog.taskCreate.mock.calls[0][0].data.status).toBe('BACKLOG');

    const pending = makeTools();
    await pending.tools.createTask(baseUser({ role: UserRole.STAFF }), {
      projectId: 'p1',
      title: 'Start me',
    });
    expect(pending.taskCreate.mock.calls[0][0].data.status).toBeUndefined();
  });

  it('stamps completedAt when created COMPLETED, leaves it unset otherwise', async () => {
    const done = makeTools();
    await done.tools.createTask(baseUser({ role: UserRole.STAFF }), {
      projectId: 'p1',
      title: 'Done on arrival',
      status: 'completed',
    });
    expect(done.taskCreate.mock.calls[0][0].data.completedAt).toBeInstanceOf(Date);

    const open = makeTools();
    await open.tools.createTask(baseUser({ role: UserRole.STAFF }), {
      projectId: 'p1',
      title: 'Open',
    });
    expect(open.taskCreate.mock.calls[0][0].data.completedAt).toBeUndefined();
  });

  it('rejects an unknown create status before insert', async () => {
    const { tools, taskCreate } = makeTools();
    await expect(
      tools.createTask(baseUser({ role: UserRole.STAFF }), {
        projectId: 'p1',
        title: 'Nope',
        status: 'ACTIVE',
      }),
    ).rejects.toThrow(/Invalid task status "ACTIVE"/);
    expect(taskCreate).not.toHaveBeenCalled();
  });

  it('omits parentTaskId when not provided', async () => {
    const { tools, taskCreate, taskFindFirst } = makeTools();
    await tools.createTask(baseUser({ role: UserRole.STAFF }), {
      projectId: 'p1',
      title: 'Root',
    });
    expect(taskFindFirst).not.toHaveBeenCalled();
    expect(taskCreate.mock.calls[0][0].data.parentTaskId).toBeUndefined();
  });
});

describe('ProjectOpsTools.listTaskSubtasks', () => {
  const WS_ID = 'ws-1';

  function makeTools(overrides?: { parentFindFirst?: jest.Mock; taskFindMany?: jest.Mock }) {
    const parentFindFirst =
      overrides?.parentFindFirst ??
      jest.fn(async () => ({
        id: 'parent-1',
        title: 'Parent',
        status: 'IN_PROGRESS',
        project: { id: 'p1', projectNumber: 'P-00001', title: 'Proj' },
      }));
    const taskFindMany =
      overrides?.taskFindMany ??
      jest.fn(async () => [
        {
          id: 'child-1',
          title: 'Sub A',
          description: null,
          type: 'OTHER',
          status: 'PENDING',
          priority: 'HIGH',
          dueDate: null,
          completedAt: null,
          estimatedHours: null,
          parentTaskId: 'parent-1',
          createdAt: new Date(),
          updatedAt: new Date(),
          assignedTo: { id: 'u2', email: 'b@x.com', firstName: 'B', lastName: 'C' },
          createdBy: { id: 'u1', email: 'a@x.com', firstName: 'A', lastName: 'B' },
          _count: { comments: 2, subtasks: 0 },
        },
      ]);
    // listTaskSubtasks: first findFirst = parent, then findMany = children
    let findFirstCalls = 0;
    const tx = {
      task: {
        findFirst: async (args: any) => {
          findFirstCalls += 1;
          return parentFindFirst(args);
        },
        findMany: taskFindMany,
      },
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS_ID),
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    return { tools, parentFindFirst, taskFindMany, getFindFirstCalls: () => findFirstCalls };
  }

  it('requires taskId', async () => {
    const { tools } = makeTools();
    await expect(
      tools.listTaskSubtasks(baseUser({ role: UserRole.STAFF }), { taskId: '' }),
    ).rejects.toThrow(/taskId is required/);
  });

  it('returns parent summary + direct children with flattened counts', async () => {
    const { tools, parentFindFirst, taskFindMany } = makeTools();
    const user = baseUser({ id: 'staff-1', role: UserRole.STAFF });
    const result = await tools.listTaskSubtasks(user, { taskId: 'parent-1' });

    const parentWhere = (parentFindFirst.mock.calls[0] as any[])[0].where;
    expect(parentWhere.id).toBe('parent-1');
    expect(parentWhere.workspaceId).toBe(WS_ID);
    expect(parentWhere.project).toEqual({
      OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }],
      workspaceId: WS_ID,
    });

    // PO-FENCE-1: children are fenced to the caller's visible projects, the
    // same clause the parent read above carries, so a child that was moved to
    // another project (parentTaskId not cleared) is not returned.
    expect((taskFindMany.mock.calls[0] as any[])[0].where).toEqual({
      parentTaskId: 'parent-1',
      workspaceId: WS_ID,
      AND: [
        {
          project: {
            OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }],
            workspaceId: WS_ID,
          },
        },
      ],
    });
    expect(taskFindMany.mock.calls[0][0].orderBy).toEqual([
      { priority: 'desc' },
      { dueDate: 'asc' },
      { createdAt: 'desc' },
    ]);

    expect(result.parent.id).toBe('parent-1');
    expect(result.parent.project.projectNumber).toBe('P-00001');
    expect(result.count).toBe(1);
    expect(result.subtasks[0].id).toBe('child-1');
    expect(result.subtasks[0].commentsCount).toBe(2);
    expect(result.subtasks[0].subtasksCount).toBe(0);
    expect((result.subtasks[0] as any)._count).toBeUndefined();
  });

  it('throws when parent is missing or not visible', async () => {
    const { tools } = makeTools({
      parentFindFirst: jest.fn(async () => null),
    });
    await expect(
      tools.listTaskSubtasks(baseUser({ role: UserRole.STAFF }), { taskId: 'missing' }),
    ).rejects.toThrow(/Task not found or you don't have access/);
  });
});

describe('ProjectOpsTools.listTaskSubtasks — PO-FENCE-1 child visibility', () => {
  // A child whose parentTaskId still points at a visible parent may sit in a
  // project the caller cannot see (update_task can move a task across projects
  // without clearing parentTaskId). The children query must fence the caller's
  // task visibility into it, the same clause the parent read carries.
  const WS_ID = 'ws-1';
  const STAFF_CLAUSE = { OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }] };
  const GUEST_CLAUSE = { members: { some: { userKey: 'kc-guest' } } };

  const child = (id: string, title: string) => ({
    id,
    title,
    description: null,
    type: 'OTHER',
    status: 'PENDING',
    priority: 'HIGH',
    dueDate: null,
    completedAt: null,
    estimatedHours: null,
    parentTaskId: 'parent-1',
    createdAt: new Date(),
    updatedAt: new Date(),
    assignedTo: { id: 'u2', email: 'b@fixture.example', firstName: 'B', lastName: 'C' },
    createdBy: { id: 'u1', email: 'a@fixture.example', firstName: 'A', lastName: 'B' },
    _count: { comments: 0, subtasks: 0 },
  });

  function makeTools(user: User, caller?: ProjectCaller) {
    const parentFindFirst = jest.fn(async (_args?: any) => ({
      id: 'parent-1',
      title: 'Parent',
      status: 'IN_PROGRESS',
      project: { id: 'p1', projectNumber: 'P-00001', title: 'Proj' },
    }));
    // child-q was moved to project Q after it was created under this parent.
    const taskFindMany = jest.fn(async (_args?: any) => [
      child('child-p', 'Still in P'),
      child('child-q', 'Moved to Q'),
    ]);
    const tx = {
      task: {
        findFirst: async (args: any) => parentFindFirst(args),
        findMany: taskFindMany,
      },
    };
    const workspace: any = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS_ID),
    };
    if (caller) workspace.projectCaller = jest.fn(async () => caller);
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    return { tools, taskFindMany };
  }

  it('ANDs the caller project visibility into the children query (STAFF)', async () => {
    const { tools, taskFindMany } = makeTools(baseUser({ id: 'staff-1', role: UserRole.STAFF }));
    await tools.listTaskSubtasks(baseUser({ id: 'staff-1', role: UserRole.STAFF }), {
      taskId: 'parent-1',
    });
    expect((taskFindMany.mock.calls as any[][])[0][0].where).toEqual({
      parentTaskId: 'parent-1',
      workspaceId: WS_ID,
      AND: [{ project: { ...STAFF_CLAUSE, workspaceId: WS_ID } }],
    });
  });

  it('ANDs the guest project_members clause into the children query (GUEST)', async () => {
    const guest = {
      id: 'u-guest',
      role: UserRole.STAFF,
      userKey: 'kc-guest',
      workspaceRole: WorkspaceRole.GUEST,
      workspaceActive: true,
    };
    const { tools, taskFindMany } = makeTools(
      baseUser({ id: 'u-guest', role: UserRole.STAFF, keycloakId: 'kc-guest' }),
      guest,
    );
    await tools.listTaskSubtasks(
      baseUser({ id: 'u-guest', role: UserRole.STAFF, keycloakId: 'kc-guest' }),
      { taskId: 'parent-1' },
    );
    expect((taskFindMany.mock.calls as any[][])[0][0].where).toEqual({
      parentTaskId: 'parent-1',
      workspaceId: WS_ID,
      AND: [{ project: { ...GUEST_CLAUSE, workspaceId: WS_ID } }],
    });
  });
});

describe('ProjectOpsTools.updateTask — PO-FENCE-1b cross-project move', () => {
  // Moving a task to another project must drop its parentTaskId unless the
  // parent sits in the destination project (subtasks do not cross projects,
  // so a dangling parent is a visibility leak — PO-FENCE-1).
  const WS_ID = 'ws-1';

  function makeMoveTools(
    overrides: { found?: any; parentIn?: { id: string; projectId: string } | null } = {},
  ) {
    const found =
      overrides.found ??
      ({
        id: 't1',
        projectId: 'p1',
        status: TaskStatus.IN_PROGRESS,
        metadata: null,
        fixedAmount: null,
        invoicedAt: null,
        assignedToId: null,
        parentTaskId: 'parent-1',
      } as any);
    const taskFindFirst = jest.fn(async (args: any) => {
      if (args.where?.id === 't1') return found;
      return overrides.parentIn ?? null;
    });
    const projectFindFirst = jest.fn(async (_args?: any) => ({ id: 'p2' }));
    const taskUpdate = jest.fn(async (args: any) => ({
      id: 't1',
      projectId: 'p2',
      title: 'x',
      ...args.data,
      project: { id: 'p2', projectNumber: 'P-00002', title: 'Proj 2' },
      assignedTo: null,
    }));
    const tx = {
      project: { findFirst: projectFindFirst },
      task: { findFirst: taskFindFirst, update: taskUpdate },
      taskDependency: { findMany: jest.fn(async () => []) },
      user: { findUnique: jest.fn(async () => null) },
    };
    const workspace: any = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS_ID),
    };
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    return { tools, taskUpdate, taskFindFirst };
  }

  it('clears parentTaskId when a task moves to another project', async () => {
    const { tools, taskUpdate, taskFindFirst } = makeMoveTools({
      found: {
        id: 't1',
        projectId: 'p1',
        status: TaskStatus.IN_PROGRESS,
        metadata: null,
        fixedAmount: null,
        invoicedAt: null,
        assignedToId: null,
        parentTaskId: 'parent-1',
      },
      // The parent sits in the SOURCE project (p1), so it is not in the
      // destination (p2) and the link must be dropped.
      parentIn: { id: 'parent-1', projectId: 'p1' },
    });
    await tools.updateTask(baseUser({ role: UserRole.STAFF }), {
      taskId: 't1',
      projectId: 'p2',
    });
    expect((taskUpdate.mock.calls as any[][])[0][0].data.parentTaskId).toBeNull();
    // A parent lookup ran (id = the stored parentTaskId).
    expect(
      (taskFindFirst.mock.calls as any[][]).some((c) => (c[0].where as any).id === 'parent-1'),
    ).toBe(true);
  });

  it('keeps parentTaskId when the parent is in the destination project', async () => {
    const { tools, taskUpdate } = makeMoveTools({
      // The parent already sits in the destination project (p2), so the
      // cross-project move keeps the link.
      parentIn: { id: 'parent-1', projectId: 'p2' },
    });
    await tools.updateTask(baseUser({ role: UserRole.STAFF }), {
      taskId: 't1',
      projectId: 'p2',
    });
    expect((taskUpdate.mock.calls as any[][])[0][0].data.parentTaskId).toBeUndefined();
  });
});

describe('ProjectOpsTools — PO-CDX30-C2 r5 own-row predicates fail-if-removed', () => {
  const WS = 'ws-r5-tests';
  const OTHER_WS = 'ws-r5-foreign';
  const TASK = 'aaaaaaaa-1111-4111-8111-111111111111';
  const COMMENT = 'bbbbbbbb-2222-4222-8222-222222222222';
  const DEPENDENCY = 'cccccccc-3333-4333-8333-333333333333';
  const DOCUMENT = 'dddddddd-4444-4444-8444-444444444444';
  const TASK_PREFIX = 'aaaaaaaa';
  const COMMENT_PREFIX = 'bbbbbbbb';
  const DEPENDENCY_PREFIX = 'cccccccc';
  const staff = baseUser({ id: 'staff-r5', role: UserRole.STAFF });

  function makeTools(tx: any, minio: any = {}) {
    const workspace = {
      resolveAuthorized: async () => WS,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS),
    } as any;
    return new ProjectOpsTools(
      {} as any,
      minio,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
  }

  const foreignComment = { id: COMMENT, authorId: staff.id, taskId: TASK };

  it('refuses update_task_comment when the comment row is foreign', async () => {
    const findFirst = jest.fn(async (args: any) =>
      args.where.workspaceId === WS ? null : foreignComment,
    );
    const update = jest.fn(async () => foreignComment);
    const tools = makeTools({ taskComment: { findFirst, update } });

    await expect(
      tools.updateTaskComment(staff, { commentId: COMMENT, content: 'foreign edit' }),
    ).rejects.toThrow(/Comment not found or you don't have access/);
    expect(findFirst.mock.calls[0][0].where).toEqual({
      id: COMMENT,
      workspaceId: WS,
      task: { workspaceId: WS, project: { workspaceId: WS, OR: expect.any(Array) } },
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses delete_task_comment when the comment row is foreign', async () => {
    const findFirst = jest.fn(async (args: any) =>
      args.where.workspaceId === WS ? null : foreignComment,
    );
    const remove = jest.fn(async () => undefined);
    const tools = makeTools({ taskComment: { findFirst, delete: remove } });

    await expect(tools.deleteTaskComment(staff, { commentId: COMMENT })).rejects.toThrow(
      /Comment not found or you don't have access/,
    );
    expect(findFirst.mock.calls[0][0].where).toEqual({
      id: COMMENT,
      workspaceId: WS,
      task: { workspaceId: WS, project: { workspaceId: WS, OR: expect.any(Array) } },
    });
    expect(remove).not.toHaveBeenCalled();
  });

  it('refuses get_document_content by filename when the document row is foreign', async () => {
    const findFirst = jest.fn(async (args: any) =>
      args.where.workspaceId === WS
        ? null
        : {
            id: DOCUMENT,
            fileName: 'foreign.txt',
            workspaceId: OTHER_WS,
            projectId: 'local-project',
            s3Key: `documents/${OTHER_WS}/foreign.txt`,
            status: 'UPLOADED',
            fileSize: 1,
            mimeType: 'text/plain',
          },
    );
    const minio = {
      getPresignedDownloadUrl: jest.fn(),
      getObjectStream: jest.fn(),
    };
    const tools = makeTools({ document: { findFirst }, project: { findFirst: jest.fn() } }, minio);

    await expect(
      tools.getDocumentContent(baseUser({ role: UserRole.ADMIN }), {
        fileName: 'foreign.txt',
        projectNumber: 'P-LOCAL',
      }),
    ).rejects.toThrow(/Document not found or you don't have access/);
    expect(findFirst.mock.calls[0][0].where).toEqual({
      fileName: 'foreign.txt',
      workspaceId: WS,
      project: { workspaceId: WS, projectNumber: 'P-LOCAL' },
    });
    expect(minio.getPresignedDownloadUrl).not.toHaveBeenCalled();
    expect(minio.getObjectStream).not.toHaveBeenCalled();
  });

  it('does not resolve a foreign task through the id prefix resolver', async () => {
    const taskFindMany = jest.fn(async (args: any) => {
      if (args.where.id?.in) return args.where.workspaceId === WS ? [] : [{ id: TASK }];
      return [];
    });
    const taskFindFirst = jest.fn(async () => ({
      id: TASK,
      title: 'foreign task',
      status: TaskStatus.PENDING,
      project: { id: 'local-project', projectNumber: 'P-LOCAL', title: 'Local' },
    }));
    const tools = makeTools({
      $queryRaw: jest.fn(async () => [{ id: TASK }]),
      task: { findMany: taskFindMany, findFirst: taskFindFirst },
    });

    await expect(tools.listTaskSubtasks(staff, { taskId: TASK_PREFIX })).rejects.toThrow(
      /Task not found or you don't have access/,
    );
    expect(taskFindMany.mock.calls[0][0].where).toEqual({
      id: { in: [TASK] },
      workspaceId: WS,
      project: { workspaceId: WS, OR: expect.any(Array) },
    });
    expect(taskFindFirst).not.toHaveBeenCalled();
  });

  it('does not resolve a foreign comment through the id prefix resolver', async () => {
    const findMany = jest.fn(async (args: any) =>
      args.where.workspaceId === WS ? [] : [{ id: COMMENT }],
    );
    const findFirst = jest.fn(async () => foreignComment);
    const update = jest.fn(async () => foreignComment);
    const tools = makeTools({
      $queryRaw: jest.fn(async () => [{ id: COMMENT }]),
      taskComment: { findMany, findFirst, update },
    });

    await expect(
      tools.updateTaskComment(staff, { commentId: COMMENT_PREFIX, content: 'foreign edit' }),
    ).rejects.toThrow(/Comment not found or you don't have access/);
    expect(findMany.mock.calls[0][0].where).toEqual({
      id: { in: [COMMENT] },
      workspaceId: WS,
      task: { workspaceId: WS, project: { workspaceId: WS, OR: expect.any(Array) } },
    });
    expect(findFirst).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('does not resolve a foreign dependency through the id prefix resolver', async () => {
    const dependency = {
      id: DEPENDENCY,
      workspaceId: WS,
      predecessorId: 'predecessor-r5',
      successorId: 'successor-r5',
    };
    const findMany = jest.fn(async (args: any) =>
      args.where.workspaceId === WS ? [] : [{ id: DEPENDENCY }],
    );
    const findUnique = jest.fn(async () => dependency);
    const remove = jest.fn(async () => undefined);
    const tools = makeTools({
      $queryRaw: jest.fn(async () => [{ id: DEPENDENCY }]),
      taskDependency: { findMany, findUnique, delete: remove },
      task: { findFirst: jest.fn(async (args: any) => ({ id: args.where.id })) },
    });

    await expect(
      tools.removeTaskDependency(staff, { dependencyId: DEPENDENCY_PREFIX }),
    ).rejects.toThrow(/Dependency not found or no access/);
    expect(findMany.mock.calls[0][0].where).toEqual({
      id: { in: [DEPENDENCY] },
      workspaceId: WS,
      predecessor: { workspaceId: WS, project: { workspaceId: WS, OR: expect.any(Array) } },
      successor: { workspaceId: WS, project: { workspaceId: WS, OR: expect.any(Array) } },
    });
    expect(findUnique).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('includes the workspace in the exact dependency lookup for a foreign row', async () => {
    const foreignDependency = {
      id: DEPENDENCY,
      workspaceId: OTHER_WS,
      predecessorId: 'predecessor-r5',
      successorId: 'successor-r5',
    };
    const findUnique = jest.fn(async (args: any) =>
      args.where.workspaceId === WS ? null : foreignDependency,
    );
    const remove = jest.fn(async () => undefined);
    const tools = makeTools({
      taskDependency: { findUnique, delete: remove },
      task: { findFirst: jest.fn() },
    });

    await expect(tools.removeTaskDependency(staff, { dependencyId: DEPENDENCY })).rejects.toThrow(
      /Dependency not found or no access/,
    );
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: DEPENDENCY, workspaceId: WS },
      select: { id: true, workspaceId: true, predecessorId: true, successorId: true },
    });
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('ProjectOpsTools — task comment list/update/delete parity (G-05)', () => {
  const WS_ID = 'ws-1';

  function makeCommentTools(txOverrides?: {
    taskFindFirst?: () => Promise<any>;
    commentFindFirst?: () => Promise<any>;
    commentFindMany?: (args: any) => Promise<any[]>;
    commentCount?: () => Promise<number>;
    commentUpdate?: (args: any) => Promise<any>;
    commentDelete?: (args: any) => Promise<any>;
  }) {
    const tx = {
      task: {
        findFirst: jest.fn(
          txOverrides?.taskFindFirst ?? (async () => ({ id: 'task1', projectId: 'p1' })),
        ),
      },
      taskComment: {
        findFirst: jest.fn(
          txOverrides?.commentFindFirst ??
            (async () => ({ id: 'c1', authorId: 'u1', taskId: 'task1' })),
        ),
        findMany: jest.fn(
          txOverrides?.commentFindMany ??
            (async () => [
              {
                id: 'c1',
                taskId: 'task1',
                content: 'hello',
                authorId: 'u1',
                createdAt: new Date(),
                updatedAt: new Date(),
                author: { id: 'u1', firstName: 'A', lastName: 'B', email: 'a@x.co' },
              },
            ]),
        ),
        count: jest.fn(txOverrides?.commentCount ?? (async () => 1)),
        update: jest.fn(
          txOverrides?.commentUpdate ??
            (async (a: any) => ({
              id: 'c1',
              taskId: 'task1',
              content: a.data.content,
              authorId: 'u1',
              createdAt: new Date(),
              updatedAt: new Date(),
              author: { firstName: 'A', lastName: 'B' },
            })),
        ),
        delete: jest.fn(txOverrides?.commentDelete ?? (async () => ({}))),
      },
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_user: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS_ID),
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    return { tools, tx };
  }

  const author = baseUser({ id: 'u1', role: UserRole.STAFF });
  const otherStaff = baseUser({ id: 'u2', role: UserRole.STAFF });
  const admin = baseUser({ id: 'admin', role: UserRole.ADMIN });
  const manager = baseUser({ id: 'mgr', role: UserRole.MANAGER });

  it('list_task_comments returns paginated thread for a visible task', async () => {
    const { tools, tx } = makeCommentTools();
    const out = await tools.listTaskComments(author, { taskId: 'task1', limit: 10, offset: 0 });
    expect(out.taskId).toBe('task1');
    expect(out.total).toBe(1);
    expect(out.comments).toHaveLength(1);
    expect(out.limit).toBe(10);
    expect(out.offset).toBe(0);
    expect(tx.task.findFirst).toHaveBeenCalled();
    // Visibility filter is ANDed via project: buildVisibilityFilter
    const where = (tx.task.findFirst as jest.Mock).mock.calls[0][0].where;
    expect(where.id).toBe('task1');
    expect(where.project).toEqual({
      OR: [{ assignedToId: 'u1' }, { createdById: 'u1' }],
      workspaceId: WS_ID,
    });
    expect((tx.taskComment.findMany as jest.Mock).mock.calls[0][0].where).toEqual({
      taskId: 'task1',
      workspaceId: WS_ID,
    });
    expect((tx.taskComment.count as jest.Mock).mock.calls[0][0]).toEqual({
      where: { taskId: 'task1', workspaceId: WS_ID },
    });
  });

  it('list_task_comments rejects missing/inaccessible task', async () => {
    const { tools } = makeCommentTools({ taskFindFirst: async () => null });
    await expect(tools.listTaskComments(author, { taskId: 'missing' })).rejects.toThrow(
      /Task not found/,
    );
  });

  it('update_task_comment allows author', async () => {
    const { tools } = makeCommentTools();
    const out = await tools.updateTaskComment(author, {
      commentId: 'c1',
      content: 'fixed typo',
    });
    expect(out.content).toBe('fixed typo');
    expect(out.id).toBe('c1');
  });

  it("update_task_comment allows ADMIN on others' comments", async () => {
    const { tools } = makeCommentTools({
      commentFindFirst: async () => ({ id: 'c1', authorId: 'u1', taskId: 'task1' }),
    });
    const out = await tools.updateTaskComment(admin, {
      commentId: 'c1',
      content: 'admin fix',
    });
    expect(out.content).toBe('admin fix');
  });

  it('update_task_comment denies non-author STAFF', async () => {
    const { tools } = makeCommentTools({
      commentFindFirst: async () => ({ id: 'c1', authorId: 'u1', taskId: 'task1' }),
    });
    await expect(
      tools.updateTaskComment(otherStaff, { commentId: 'c1', content: 'nope' }),
    ).rejects.toThrow(/Only the author or an ADMIN/);
  });

  it("update_task_comment denies MANAGER on others' comments", async () => {
    const { tools } = makeCommentTools({
      commentFindFirst: async () => ({ id: 'c1', authorId: 'u1', taskId: 'task1' }),
    });
    await expect(
      tools.updateTaskComment(manager, { commentId: 'c1', content: 'nope' }),
    ).rejects.toThrow(/Only the author or an ADMIN/);
  });

  it('delete_task_comment allows author, ADMIN, MANAGER; denies other STAFF', async () => {
    const { tools: t1 } = makeCommentTools({
      commentFindFirst: async () => ({ id: 'c1', authorId: 'u1', taskId: 'task1' }),
    });
    await expect(t1.deleteTaskComment(author, { commentId: 'c1' })).resolves.toEqual({
      deleted: true,
      commentId: 'c1',
      taskId: 'task1',
    });

    const { tools: t2 } = makeCommentTools({
      commentFindFirst: async () => ({ id: 'c1', authorId: 'u1', taskId: 'task1' }),
    });
    await expect(t2.deleteTaskComment(admin, { commentId: 'c1' })).resolves.toMatchObject({
      deleted: true,
    });

    const { tools: t3 } = makeCommentTools({
      commentFindFirst: async () => ({ id: 'c1', authorId: 'u1', taskId: 'task1' }),
    });
    await expect(t3.deleteTaskComment(manager, { commentId: 'c1' })).resolves.toMatchObject({
      deleted: true,
    });

    const { tools: t4 } = makeCommentTools({
      commentFindFirst: async () => ({ id: 'c1', authorId: 'u1', taskId: 'task1' }),
    });
    await expect(t4.deleteTaskComment(otherStaff, { commentId: 'c1' })).rejects.toThrow(
      /Only the author, ADMIN, or MANAGER/,
    );
  });

  it('delete_task_comment not-found when invisible/missing', async () => {
    const { tools } = makeCommentTools({ commentFindFirst: async () => null });
    await expect(tools.deleteTaskComment(author, { commentId: 'gone' })).rejects.toThrow(
      /Comment not found/,
    );
  });
});

describe('ProjectOpsTools.deleteTask', () => {
  // Mirrors REST DELETE /tasks/:id (@Roles ADMIN only). Gate fires before DB;
  // happy path + not-found exercise the runScoped mock service surface.
  const WS_ID = 'ws-delete';

  function makeDeleteTools(opts?: { findFirst?: jest.Mock; deleteFn?: jest.Mock }) {
    const findFirst = opts?.findFirst ?? jest.fn(async () => ({ id: 'task-1' }));
    const deleteFn = opts?.deleteFn ?? jest.fn(async () => ({}));
    const workspace = {
      resolveAuthorized: jest.fn(async () => WS_ID),
      runForUser: jest.fn(async (_u: User, fn: (t: any, ws: string) => Promise<any>) =>
        fn({ task: { findFirst, delete: deleteFn } }, WS_ID),
      ),
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    return { tools, findFirst, deleteFn, workspace };
  }

  const admin = baseUser({ role: UserRole.ADMIN });
  const client = baseUser({ role: UserRole.CLIENT });

  it('rejects CLIENT (ADMIN-only RBAC, same as REST)', async () => {
    const { tools, findFirst, deleteFn } = makeDeleteTools();
    await expect(tools.deleteTask(client, { taskId: 'task-1' })).rejects.toThrow(/Only ADMIN/);
    expect(findFirst).not.toHaveBeenCalled();
    expect(deleteFn).not.toHaveBeenCalled();
  });

  it.each([UserRole.STAFF, UserRole.MANAGER])(
    'rejects %s (REST is ADMIN only, not assertCanWrite)',
    async (role) => {
      const { tools, findFirst, deleteFn } = makeDeleteTools();
      await expect(tools.deleteTask(baseUser({ role }), { taskId: 'task-1' })).rejects.toThrow(
        /Only ADMIN/,
      );
      expect(findFirst).not.toHaveBeenCalled();
      expect(deleteFn).not.toHaveBeenCalled();
    },
  );

  it('requires taskId before touching the DB', async () => {
    const { tools, findFirst } = makeDeleteTools();
    await expect(tools.deleteTask(admin, { taskId: '' })).rejects.toThrow(/taskId/);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('not-found when the task is missing or not visible', async () => {
    const { tools, deleteFn } = makeDeleteTools({
      findFirst: jest.fn(async () => null),
    });
    await expect(tools.deleteTask(admin, { taskId: 'missing' })).rejects.toThrow(
      /Task not found or no access/,
    );
    expect(deleteFn).not.toHaveBeenCalled();
  });

  it('happy path: ADMIN deletes via findFirst + delete (mock service)', async () => {
    const { tools, findFirst, deleteFn, workspace } = makeDeleteTools();
    const res = await tools.deleteTask(admin, { taskId: 'task-1' });
    expect(res).toEqual({ message: 'Task deleted successfully', id: 'task-1' });
    expect(workspace.resolveAuthorized).toHaveBeenCalledWith(admin, null);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'task-1' }),
        select: { id: true },
      }),
    );
    // ADMIN visibility filter is open apart from the workspace; the project
    // key is still present.
    const where = (findFirst.mock.calls[0] as any[])[0].where;
    expect(where.project).toEqual({ workspaceId: WS_ID });
    expect(deleteFn).toHaveBeenCalledWith({ where: { id: 'task-1' } });
  });
});

describe('ProjectOpsTools — document update/delete MCP parity', () => {
  // REST already has PATCH/DELETE /documents/:id. These tools mirror that
  // surface for agents: safe metadata update + hard delete, with the same
  // assertCanWrite CLIENT gate and project visibility filter used by
  // get_document_content / upload_document.
  const WS_ID = 'ws-docs';

  function makeDocTools(txOverrides?: {
    findFirst?: (args: any) => Promise<any>;
    update?: (args: any) => Promise<any>;
    delete?: (args: any) => Promise<any>;
    deleteObject?: (key: string) => Promise<void>;
    projectFindFirst?: (args: any) => Promise<any>;
  }) {
    const tx = {
      document: {
        findFirst: jest.fn(
          txOverrides?.findFirst ??
            (async () => ({
              id: 'doc-1',
              fileName: 'brief.pdf',
              s3Key: 'documents/ws-docs/0b9c3f1e-2a4d-4c8e-9f10-1234567890ab.pdf',
              status: 'UPLOADED',
              fileSize: 1024,
              projectId: 'p1',
              workspaceId: WS_ID,
            })),
        ),
        update: jest.fn(
          txOverrides?.update ??
            (async (a: any) => ({
              id: 'doc-1',
              projectId: 'p1',
              fileName: a.data.fileName ?? 'brief.pdf',
              fileSize: 1024,
              mimeType: 'application/pdf',
              status: 'UPLOADED',
              description: a.data.description === undefined ? 'old' : a.data.description,
              tags: a.data.tags ?? [],
              uploadedAt: new Date(),
              updatedAt: new Date(),
            })),
        ),
        delete: jest.fn(txOverrides?.delete ?? (async () => ({ id: 'doc-1' }))),
      },
      project: {
        findFirst: jest.fn(txOverrides?.projectFindFirst ?? (async () => null)),
      },
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_user: User, fn: (t: any) => Promise<any>) => fn(tx),
    } as any;
    const minio = {
      deleteObject: jest.fn(txOverrides?.deleteObject ?? (async () => undefined)),
    };
    const documents = {
      remove: jest.fn(async (_ws: string, _user: User, id: string) => ({
        id,
        fileName: 'brief.pdf',
        projectId: 'p1',
      })),
    };
    const tools = new ProjectOpsTools(
      {} as any,
      minio as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
      undefined,
      undefined,
      undefined,
      null,
      undefined,
      undefined,
      documents as any,
    );
    return { tools, tx, minio, documents, workspace };
  }

  const manager = baseUser({ id: 'manager-1', role: UserRole.MANAGER });
  const staff = baseUser({ id: 'staff-1', role: UserRole.STAFF });
  const client = baseUser({ id: 'client-1', role: UserRole.CLIENT });
  const admin = baseUser({ id: 'admin-1', role: UserRole.ADMIN });

  it('update_document rejects CLIENT before touching the DB', async () => {
    const { tools, tx } = makeDocTools();
    await expect(
      tools.updateDocument(client, { documentId: 'doc-1', description: 'x' }),
    ).rejects.toThrow(/Read-only role/);
    expect(tx.document.findFirst).not.toHaveBeenCalled();
  });

  it('update_document requires documentId and at least one field', async () => {
    const { tools } = makeDocTools();
    await expect(tools.updateDocument(staff, { documentId: '' } as any)).rejects.toThrow(
      /documentId/,
    );
    await expect(tools.updateDocument(staff, { documentId: 'doc-1' })).rejects.toThrow(
      /at least one of/,
    );
  });

  it('update_document patches description and applies project visibility for STAFF', async () => {
    const { tools, tx } = makeDocTools();
    const out = await tools.updateDocument(staff, {
      documentId: 'doc-1',
      description: 'Signed SOW',
    });
    expect(out.document.description).toBe('Signed SOW');
    expect(tx.document.findFirst).toHaveBeenCalled();
    const where = (tx.document.findFirst as jest.Mock).mock.calls[0][0].where;
    expect(where.id).toBe('doc-1');
    // STAFF visibility is OR of assignedToId / createdById on parent project
    expect(where.OR).toEqual(
      expect.arrayContaining([
        {
          project: {
            is: {
              OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }],
              workspaceId: WS_ID,
            },
          },
          projectId: { not: null },
        },
      ]),
    );
    expect(tx.document.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'doc-1' },
        data: { description: 'Signed SOW' },
      }),
    );
  });

  it('update_document clears description on null, replaces tags, renames fileName', async () => {
    const { tools, tx } = makeDocTools();
    await tools.updateDocument(admin, {
      documentId: 'doc-1',
      description: null,
      tags: ['sow', 'v2'],
      fileName: 'sow-final.pdf',
    });
    expect(tx.document.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          description: null,
          tags: ['sow', 'v2'],
          fileName: 'sow-final.pdf',
        },
      }),
    );
  });

  it('update_document rejects empty fileName and bad tags', async () => {
    const { tools } = makeDocTools();
    await expect(
      tools.updateDocument(staff, { documentId: 'doc-1', fileName: '   ' }),
    ).rejects.toThrow(/fileName/);
    await expect(
      tools.updateDocument(staff, { documentId: 'doc-1', tags: [1 as any] }),
    ).rejects.toThrow(/tags/);
  });

  it('update_document not-found when invisible/missing', async () => {
    const { tools } = makeDocTools({ findFirst: async () => null });
    await expect(
      tools.updateDocument(staff, { documentId: 'gone', description: 'x' }),
    ).rejects.toThrow(/Document not found/);
  });

  it('delete_document rejects CLIENT before touching the DB', async () => {
    const { tools, tx, minio } = makeDocTools();
    await expect(tools.deleteDocument(client, { documentId: 'doc-1' })).rejects.toThrow(
      /Read-only role/,
    );
    expect(tx.document.findFirst).not.toHaveBeenCalled();
    expect(minio.deleteObject).not.toHaveBeenCalled();
  });

  // PO-MCP-1: the tool is REST DELETE /documents/:id over MCP. Storage-key
  // ownership, PENDING rows and MinIO failures are DocumentsService.remove's
  // job (documents.storage-key.spec.ts, documents.remove-redaction.spec.ts).
  it('delete_document refuses STAFF, as REST @Roles(ADMIN, MANAGER) does', async () => {
    const { tools, tx, documents } = makeDocTools();
    await expect(tools.deleteDocument(staff, { documentId: 'doc-1' })).rejects.toThrow(
      'Only ADMIN or MANAGER roles can delete documents.',
    );
    expect(tx.document.findFirst).not.toHaveBeenCalled();
    expect(documents.remove).not.toHaveBeenCalled();
  });

  it.each([admin, manager])(
    'delete_document as $role delegates to DocumentsService.remove',
    async (caller) => {
      const { tools, tx, minio, documents } = makeDocTools();
      const out = await tools.deleteDocument(caller, { documentId: 'doc-1' });
      expect(out).toEqual({
        deleted: true,
        documentId: 'doc-1',
        fileName: 'brief.pdf',
        projectId: 'p1',
      });
      expect(documents.remove).toHaveBeenCalledTimes(1);
      expect(documents.remove).toHaveBeenCalledWith(WS_ID, caller, 'doc-1');
      // No second, inline delete next to the service's.
      expect(tx.document.delete).not.toHaveBeenCalled();
      expect(minio.deleteObject).not.toHaveBeenCalled();
    },
  );

  it('delete_document without the service wired deletes nothing (fail closed)', async () => {
    const { tx, minio, workspace } = makeDocTools();
    const bare = new ProjectOpsTools(
      {} as any,
      minio as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    await expect(bare.deleteDocument(admin, { documentId: 'doc-1' })).rejects.toThrow(
      'Document deletion is not enabled on this server',
    );
    expect(tx.document.delete).not.toHaveBeenCalled();
  });

  it('delete_document not-found when invisible/missing', async () => {
    const { tools, documents } = makeDocTools({ findFirst: async () => null });
    await expect(tools.deleteDocument(admin, { documentId: 'gone' })).rejects.toThrow(
      /Document not found/,
    );
    expect(documents.remove).not.toHaveBeenCalled();
  });
});

describe('ProjectOpsTools.listProjectDocuments — child rows carry the workspace', () => {
  const WS_ID = 'ws-1';

  it('scopes documents by their own workspace', async () => {
    const projectFindFirst = jest.fn(async () => ({ id: 'p1', projectNumber: 'P-00001' }));
    const documentFindMany = jest.fn(async () => []);
    const tx = {
      project: { findFirst: projectFindFirst },
      document: { findMany: documentFindMany },
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS_ID),
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );

    await tools.listProjectDocuments(baseUser({ role: UserRole.ADMIN }), { projectId: 'p1' });

    expect((documentFindMany.mock.calls as any[][])[0][0].where).toEqual({
      projectId: 'p1',
      workspaceId: WS_ID,
    });
  });
});

describe('ProjectOpsTools.getDocumentContent — PENDING / oversize refusal', () => {
  // Storage is a different origin but the SAME SITE as the app: a PENDING row
  // (no confirmed object, or a partial one a failed PUT left behind) and an
  // oversized object must be refused before their bytes are buffered whole
  // into the agent's context.
  const WS_ID = 'ws-gdc';
  const KEY = `documents/${WS_ID}/0b9c3f1e-2a4d-4c8e-9f10-1234567890ab.txt`;

  function makeGdcTools(row: Record<string, any>, bytes: number) {
    const tx = {
      document: {
        findFirst: jest.fn(async () => row),
      },
      project: { findFirst: jest.fn(async () => ({ id: row.projectId })) },
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_user: User, fn: (t: any) => Promise<any>) => fn(tx),
    } as any;
    const minio = {
      getPresignedDownloadUrl: jest.fn(
        async (_key: string, _exp?: number, _name?: string) =>
          'https://storage.example.com/get?attachment=1',
      ),
      getObjectStream: jest.fn(async () =>
        Readable.from([Buffer.alloc(Math.max(bytes, 1), 0x41)] as unknown as Buffer[]),
      ),
    };
    const tools = new ProjectOpsTools(
      {} as any,
      minio as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    return { tools, minio };
  }

  const staff = baseUser({ id: 'staff-gdc', role: UserRole.STAFF });
  const row = (over: Record<string, any>) => ({
    id: 'doc-gdc',
    fileName: 'notes.txt',
    s3Key: KEY,
    projectId: 'p1',
    workspaceId: WS_ID,
    status: 'UPLOADED',
    fileSize: 1024,
    mimeType: 'text/plain',
    ...over,
  });

  it('refuses a PENDING row without reading the object', async () => {
    const { tools, minio } = makeGdcTools(row({ status: 'PENDING', fileSize: 0 }), 1024);
    await expect(tools.getDocumentContent(staff, { documentId: 'doc-gdc' })).rejects.toThrow(
      /PENDING/,
    );
    expect(minio.getObjectStream).not.toHaveBeenCalled();
    expect(minio.getPresignedDownloadUrl).not.toHaveBeenCalled();
  });

  it('refuses an oversize row before buffering it', async () => {
    const { tools, minio } = makeGdcTools(row({ fileSize: MCP_CONTENT_EXTRACT_LIMIT + 1 }), 1024);
    await expect(tools.getDocumentContent(staff, { documentId: 'doc-gdc' })).rejects.toThrow(
      /exceeds/,
    );
    expect(minio.getObjectStream).not.toHaveBeenCalled();
  });

  it('refuses a stream that overflows the extraction cap while buffering (no unbounded read)', async () => {
    // Row claims a size under the cap, but the stored object is bigger: the
    // buffer loop must stop at the cap instead of pulling it all in.
    const { tools, minio } = makeGdcTools(
      row({ fileSize: 1024 }),
      MCP_CONTENT_EXTRACT_LIMIT + 64 * 1024,
    );
    const out: any = await tools.getDocumentContent(staff, { documentId: 'doc-gdc' });
    expect(out.supported).toBe(false);
    expect(out.content).toBeUndefined();
    expect(out.note).toMatch(/Failed to read object/i);
    expect(minio.getObjectStream).toHaveBeenCalled();
  });

  it('still returns the content of a normal, in-cap document', async () => {
    const { tools } = makeGdcTools(row({}), 10);
    const out: any = await tools.getDocumentContent(staff, { documentId: 'doc-gdc' });
    expect(out.supported).toBe(true);
    expect(out.content).toBe('A'.repeat(10));
  });

  it.each(['text/plain', 'image/png', 'application/pdf'])(
    'returns the authenticated API download URL for %s without presigning',
    async (mimeType) => {
      const { tools, minio } = makeGdcTools(row({ mimeType }), 10);
      const out = await tools.getDocumentContent(
        staff,
        { documentId: 'doc-gdc' },
        'https://api.example.com/api/v2',
      );
      expect(out.downloadUrl).toBe('https://api.example.com/api/v2/documents/doc-gdc/download');
      expect(out.note).toMatch(/your own Authorization header in the same workspace/);
      expect(minio.getPresignedDownloadUrl).not.toHaveBeenCalled();
      if (mimeType === 'image/png') {
        expect(out.supported).toBe(false);
        expect(minio.getObjectStream).not.toHaveBeenCalled();
      }
    },
  );
});

describe('parsePdfWithTimeout (PO-UP-2: wall-clock timeout + page cap)', () => {
  it('rejects when the parser never resolves (a hung parse cannot stall forever)', async () => {
    const never = () => new Promise(() => undefined); // never settles
    await expect(parsePdfWithTimeout(Buffer.from('x'), never, { timeoutMs: 25 })).rejects.toThrow(
      /timed out/,
    );
  });

  it('resolves with the parser result and passes the page cap to it', async () => {
    const seen: Array<{ max?: number }> = [];
    const parser = jest.fn(async (_buf: Buffer, opts?: { max?: number }) => {
      seen.push(opts ?? {});
      return { text: 'extracted' };
    });
    const out: any = await parsePdfWithTimeout(Buffer.from('x'), parser);
    expect(out.text).toBe('extracted');
    expect(seen[0].max).toBe(PDF_PARSE_MAX_PAGES);
  });

  it('rejects when the parser throws, surfacing the failure to the caller', async () => {
    const boom = async () => {
      throw new Error('bad pdf');
    };
    await expect(parsePdfWithTimeout(Buffer.from('x'), boom, { timeoutMs: 50 })).rejects.toThrow(
      /bad pdf/,
    );
  });
});

describe('ProjectOpsTools.uploadDocument: dangerous type refusal (send-back P2-1)', () => {
  // The MCP upload path writes straight to the shared bucket with the
  // client-chosen mime: it must apply the same denylist as the REST paths,
  // or an agent (or a compromised one) can store an HTML/SVG object that
  // same-site storage would render with the app's cookies.
  const WS_ID = 'ws-upd';

  function makeUploadTools() {
    const tx = {
      document: { create: jest.fn(async ({ data }: any) => ({ id: 'doc-new', ...data })) },
      project: { findFirst: jest.fn(async () => ({ id: 'p1', projectNumber: 'P-1' })) },
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_user: User, fn: (t: any) => Promise<any>) => fn(tx),
    } as any;
    const minio = {
      uploadObject: jest.fn(async () => undefined),
      getBucketName: () => 'shared-bucket',
    };
    const tools = new ProjectOpsTools(
      {} as any,
      minio as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    return { tools, tx, minio };
  }

  const staff = baseUser({ id: 'staff-upd', role: UserRole.STAFF });

  it.each([
    ['text/html', 'page.html'],
    ['image/svg+xml', 'logo.svg'],
    ['application/octet-stream', 'page.htm'], // harmless claim, dangerous name
    ['application/octet-stream', 'doc.xhtml'],
    ['text/plain', 'inc.shtml'],
  ])('refuses mime=%s name=%s before any storage write', async (mime, name) => {
    const { tools, minio } = makeUploadTools();
    await expect(
      tools.uploadDocument(staff, {
        projectNumber: 'P-1',
        fileName: name,
        content: Buffer.from('<html><script>steal()</script></html>').toString('base64'),
        mimeType: mime,
      }),
    ).rejects.toThrow(/File type is not allowed/);
    expect(minio.uploadObject).not.toHaveBeenCalled();
  });

  it('still accepts a safe mime + name', async () => {
    const { tools, minio } = makeUploadTools();
    await expect(
      tools.uploadDocument(staff, {
        projectNumber: 'P-1',
        fileName: 'notes.txt',
        content: Buffer.from('hello').toString('base64'),
        mimeType: 'text/plain',
      }),
    ).resolves.toMatchObject({ document: { id: 'doc-new', fileName: 'notes.txt' } });
    expect(minio.uploadObject).toHaveBeenCalledTimes(1);
  });

  it('does not leak the raw decode error to the caller (PO-154-P3b)', async () => {
    const warns: string[] = [];
    const tx = {
      document: { create: jest.fn(async ({ data }: any) => ({ id: 'doc-new', ...data })) },
      project: { findFirst: jest.fn(async () => ({ id: 'p1', projectNumber: 'P-1' })) },
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_user: User, fn: (t: any) => Promise<any>) => fn(tx),
    } as any;
    const minio = { uploadObject: jest.fn(async () => undefined), getBucketName: () => 'b' };
    const tools = new ProjectOpsTools(
      {} as any,
      minio as any,
      { log: () => {}, warn: (m: string) => warns.push(m) },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    const RAW = 'raw secret payload bytes';
    const spy = jest.spyOn(Buffer, 'from').mockImplementation((() => {
      throw new Error(RAW);
    }) as any);
    try {
      await expect(
        tools.uploadDocument(staff, {
          projectNumber: 'P-1',
          fileName: 'notes.bin',
          content: 'zzz-not-base64',
          mimeType: 'application/octet-stream',
        }),
      ).rejects.toThrow('Failed to decode content.');
    } finally {
      spy.mockRestore();
    }
    // The caller-facing message is fixed text; the raw detail goes to the log.
    expect(warns.join('\n')).toContain(RAW);
  });
});

describe('document mutate MCP PAT scopes', () => {
  // Fail-closed: unmapped tools refuse PAT calls. Keep write:documents parity
  // with upload_document.
  it('maps update_document and delete_document to write:documents', () => {
    expect(MCP_TOOL_SCOPE_MAP['update_document']).toBe('write:documents');
    expect(MCP_TOOL_SCOPE_MAP['delete_document']).toBe('write:documents');
    expect(MCP_TOOL_SCOPE_MAP['upload_document']).toBe('write:documents');
    expect(MCP_TOOL_SCOPE_MAP['list_project_documents']).toBe('read:documents');
    expect(MCP_TOOL_SCOPE_MAP['get_document_content']).toBe('read:documents');
  });
});

describe('ProjectOpsTools.deleteTimeEntry — REST parity thin wrapper', () => {
  // delete_time_entry is a pure delegate to TimeEntryService.remove (same path
  // as REST DELETE /time-entries/:id). Immutability (DRAFT/unlocked/unbilled)
  // and ownership live in the service; here we pin wiring + id validation.
  const WS = 'ws-time';
  const staff = baseUser({ role: UserRole.STAFF });

  function makeDeleteTools(removeImpl?: (ws: string, user: any, id: string) => Promise<any>) {
    const remove = jest.fn(removeImpl ?? (async () => ({ message: 'Time entry deleted' })));
    const workspace = { resolveAuthorized: jest.fn(async () => WS) } as any;
    const tt = {
      timer: {},
      timeEntry: { remove },
      timesheet: {},
      reports: {},
      rollup: {},
      workspace,
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      tt,
      null,
      workspace,
    );
    return { tools, remove, workspace };
  }

  it('requires id', async () => {
    const { tools, remove } = makeDeleteTools();
    await expect(tools.deleteTimeEntry(staff, { id: '' })).rejects.toThrow(/id is required/);
    await expect(tools.deleteTimeEntry(staff, {} as any)).rejects.toThrow(/id is required/);
    expect(remove).not.toHaveBeenCalled();
  });

  it('delegates to TimeEntryService.remove with resolved workspace + id', async () => {
    const { tools, remove, workspace } = makeDeleteTools();
    const out = await tools.deleteTimeEntry(staff, { id: 'e-42' });
    expect(out).toEqual({ message: 'Time entry deleted' });
    expect(workspace.resolveAuthorized).toHaveBeenCalledWith(staff, null);
    expect(remove).toHaveBeenCalledWith(WS, staff, 'e-42');
  });

  it('surfaces service ForbiddenException (locked/billed/non-DRAFT) unchanged', async () => {
    const { tools } = makeDeleteTools(async () => {
      throw new ForbiddenException('This time entry is billed and cannot be changed');
    });
    await expect(tools.deleteTimeEntry(staff, { id: 'e-billed' })).rejects.toThrow(
      /billed and cannot be changed/,
    );
  });

  it('fails loudly when time tracking is not wired', async () => {
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      // tt omitted
    );
    await expect(tools.deleteTimeEntry(staff, { id: 'e1' })).rejects.toThrow(
      /Time tracking is not enabled/,
    );
  });
});

describe('ProjectOpsTools — time entry id prefixes are fenced to visible projects', () => {
  // PO-FENCE-2: resolveTimeEntryId resolved a short id prefix with NO
  // visibility clause, so a staff token could probe whether a time entry id
  // exists on a project outside its visibility. The prefix lookup must AND in
  // the caller's project visibility clause (like resolveTaskId) and report an
  // invisible match the same as no match. Fictional uuids only.
  const WS = 'ws-te';
  const VISIBLE = '10d4736f-aaaa-4aaa-8aaa-111111111111';
  const HIDDEN = '10d4736f-bbbb-4bbb-8bbb-222222222222';
  const PREFIX = '10d4736f';
  const staff = baseUser({ id: 'staff-1', role: UserRole.STAFF });

  function makeTeTools(opts?: { queryRaw?: jest.Mock; findMany?: jest.Mock; update?: jest.Mock }) {
    const queryRaw = opts?.queryRaw ?? jest.fn(async () => [{ id: VISIBLE }]);
    const findMany = opts?.findMany ?? jest.fn(async () => [{ id: VISIBLE }]);
    const update = opts?.update ?? jest.fn(async () => ({ message: 'updated' }));
    const tx = {
      $queryRaw: queryRaw,
      timeEntry: { findMany, update },
    };
    const workspace = {
      resolveAuthorized: async () => WS,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS),
    } as any;
    const tt = {
      timer: {},
      timeEntry: { update },
      timesheet: {},
      reports: {},
      rollup: {},
      workspace,
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      tt,
      null,
      workspace,
    );
    return { tools, queryRaw, findMany, update };
  }

  it('a prefix matching only an entry on an invisible project is reported as not found', async () => {
    const { tools, findMany, update } = makeTeTools({
      queryRaw: jest.fn(async () => [{ id: HIDDEN }]),
      findMany: jest.fn(async () => []),
    });
    await expect(tools.updateTimeEntry(staff, { id: PREFIX })).rejects.toThrow(
      /Time entry not found or no access/,
    );
    // The findMany where ANDs the visibility clause in, never clobbering the id key.
    expect(findMany).toHaveBeenCalledWith({
      where: {
        id: { in: [HIDDEN] },
        workspaceId: WS,
        project: {
          OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }],
          workspaceId: WS,
        },
      },
      select: { id: true },
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('a unique visible prefix resolves to the entry and delegates the update', async () => {
    const { tools, queryRaw, findMany, update } = makeTeTools({
      queryRaw: jest.fn(async () => [{ id: VISIBLE }]),
      findMany: jest.fn(async () => [{ id: VISIBLE }]),
    });
    await tools.updateTimeEntry(staff, { id: PREFIX, description: 'fictional' });
    expect(queryRaw.mock.calls[0][1]).toBe(`${PREFIX}%`);
    expect(findMany).toHaveBeenCalledWith({
      where: {
        id: { in: [VISIBLE] },
        workspaceId: WS,
        project: {
          OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }],
          workspaceId: WS,
        },
      },
      select: { id: true },
    });
    expect(update).toHaveBeenCalledWith(WS, staff, VISIBLE, { description: 'fictional' });
  });
});

describe('ProjectOpsTools.searchProjects — visibility filter must survive the text-search OR', () => {
  // Regression guard for an access-predicate clobber: the old
  // `{ ...buildVisibilityFilter(user), OR: [terms] }` shape let the search
  // terms OVERWRITE the visibility `OR` for STAFF/CLIENT callers, so any
  // STAFF/CLIENT token could enumerate every project in the database through
  // free-text search. The where MUST AND-nest: [visibility, { OR: terms }].
  const WS_ID = 'ws-1';

  function makeTools(findMany: jest.Mock) {
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) =>
        fn({ project: { findMany } }, WS_ID),
    } as any;
    return new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
  }

  it('a STAFF caller cannot match projects outside their visibility filter', async () => {
    const findMany = jest.fn(async () => []);
    const tools = makeTools(findMany);

    await tools.searchProjects(baseUser({ role: UserRole.STAFF, id: 'staff-1' }), {
      query: 'corporal',
    });

    const where = (findMany.mock.calls[0] as any[])[0].where;
    // The access predicate is ANDed with the search terms — not clobbered.
    expect(where.AND[0]).toEqual({
      OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }],
      workspaceId: WS_ID,
    });
    expect(where.AND[1].OR).toEqual(
      expect.arrayContaining([
        { title: { contains: 'corporal', mode: 'insensitive' } },
        { projectNumber: { contains: 'corporal', mode: 'insensitive' } },
      ]),
    );
    // And the search terms must NOT sit at the top level where they could
    // replace the visibility OR (the original bug shape).
    expect(where.OR).toBeUndefined();
  });

  it('ADMIN (empty visibility filter) still composes and searches everything', async () => {
    const findMany = jest.fn(async () => []);
    const tools = makeTools(findMany);

    await tools.searchProjects(baseUser({ role: UserRole.ADMIN, id: 'admin-1' }), {
      query: 'qwen',
    });

    const where = (findMany.mock.calls[0] as any[])[0].where;
    expect(where.AND[0]).toEqual({ workspaceId: WS_ID });
    expect(where.AND[1].OR.length).toBe(5);
  });

  it('adds exact federated id filters without weakening visibility or text search', async () => {
    const findMany = jest.fn(async () => []);
    const tools = makeTools(findMany);
    const customerOpsCustomerId = '550e8400-e29b-41d4-a716-446655440000';
    const contactOpsContactId = '6ba7b810-9dad-41d1-80b4-00c04fd430c8';

    await tools.searchProjects(baseUser({ role: UserRole.STAFF, id: 'staff-1' }), {
      query: 'corporal',
      customerOpsCustomerId,
      contactOpsContactId,
    });

    const where = (findMany.mock.calls[0] as any[])[0].where;
    expect(where.AND[0]).toEqual({
      OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }],
      workspaceId: WS_ID,
    });
    expect(where.AND[1]).toEqual(
      expect.objectContaining({ customerOpsCustomerId, contactOpsContactId }),
    );
    expect(where.AND[1].OR).toEqual(
      expect.arrayContaining([{ title: { contains: 'corporal', mode: 'insensitive' } }]),
    );
  });

  it('accepts an id filter without a text query and keeps visibility (Customer-Ops 360 panel)', async () => {
    const findMany = jest.fn(async () => []);
    const tools = makeTools(findMany);
    const customerOpsCustomerId = '550e8400-e29b-41d4-a716-446655440000';

    await tools.searchProjects(baseUser({ role: UserRole.STAFF, id: 'staff-1' }), {
      customerOpsCustomerId,
    });

    const where = (findMany.mock.calls[0] as any[])[0].where;
    expect(where.AND[0]).toEqual({
      OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }],
      workspaceId: WS_ID,
    });
    expect(where.AND[1]).toEqual({ customerOpsCustomerId });
    expect(where.OR).toBeUndefined();
  });

  it('still requires a query when no id filter is given', async () => {
    const findMany = jest.fn(async () => []);
    const tools = makeTools(findMany);

    await expect(
      tools.searchProjects(baseUser({ role: UserRole.STAFF, id: 'staff-1' }), { query: '   ' }),
    ).rejects.toThrow(/query is required/);
    await expect(
      tools.searchProjects(baseUser({ role: UserRole.STAFF, id: 'staff-1' }), {}),
    ).rejects.toThrow(/query is required/);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('adds exact federated id filters to list_my_projects', async () => {
    const findMany = jest.fn(async () => []);
    const tools = makeTools(findMany);
    const customerOpsCustomerId = '550e8400-e29b-41d4-a716-446655440000';
    const contactOpsContactId = '6ba7b810-9dad-41d1-80b4-00c04fd430c8';

    await tools.listMyProjects(baseUser({ role: UserRole.STAFF, id: 'staff-1' }), {
      status: 'in_progress',
      customerOpsCustomerId,
      contactOpsContactId,
    });

    const where = (findMany.mock.calls[0] as any[])[0].where;
    expect(where).toEqual({
      OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }],
      workspaceId: WS_ID,
      status: 'IN_PROGRESS',
      customerOpsCustomerId,
      contactOpsContactId,
    });
  });
});

describe('ProjectOpsTools — request-addressed workspace (X-Workspace-Id) threading', () => {
  // The controller threads the guard-resolved `req.workspaceId` (SUITE-IDENTITY
  // §D4: path param → X-Workspace-Id header → token claim) into ProjectOpsTools
  // as `requestWorkspaceId`. runScoped MUST hand it to resolveAuthorized as the
  // requested workspace — this is what makes an explicit X-Workspace-Id from a
  // JWT-auth'd MCP client actually re-scope the tools instead of being
  // silently dropped at the controller/tools seam.

  function makeWorkspaceMock(resolvedId: string) {
    const resolveAuthorized = jest.fn(async () => resolvedId);
    const runForUser = jest.fn(
      async (_u: User, fn: (t: any, ws: string) => Promise<any>, _requested?: string | null) =>
        fn({ project: { findMany: jest.fn(async () => []) } }, resolvedId),
    );
    return { workspace: { resolveAuthorized, runForUser } as any, resolveAuthorized, runForUser };
  }

  function makeTools(workspace: any, requestWorkspaceId: string | null) {
    return new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      // triage
      undefined,
      // tt
      null,
      // bearerToken
      workspace,
      undefined,
      // events
      undefined,
      // wave2
      undefined,
      // workspaceAdmin
      requestWorkspaceId,
    );
  }

  it('passes the request-addressed workspace into resolveAuthorized and runForUser', async () => {
    const { workspace, resolveAuthorized, runForUser } = makeWorkspaceMock('ws-mu');
    const tools = makeTools(workspace, 'ws-mu');
    const user = baseUser({ role: UserRole.STAFF, id: 'staff-1' });

    await tools.listMyProjects(user, {});

    expect(resolveAuthorized).toHaveBeenCalledWith(user, 'ws-mu');
    // runForUser is re-authorized against the SAME resolved id (3rd arg).
    expect(runForUser.mock.calls[0][2]).toBe('ws-mu');
  });

  it('falls back to claim/default resolution (null requested) when no workspace was addressed', async () => {
    const { workspace, resolveAuthorized } = makeWorkspaceMock('ws-default');
    const tools = makeTools(workspace, null);
    const user = baseUser({ role: UserRole.STAFF, id: 'staff-1' });

    await tools.listMyProjects(user, {});

    expect(resolveAuthorized).toHaveBeenCalledWith(user, null);
  });
});

describe('ProjectOpsTools.getProject — metadata.quote exposure (QUOTES-CONTRACT-v1 §3)', () => {
  const WS_ID = 'ws-1';
  const META = {
    quote: {
      customer_ops_quote_id: 'q-0001',
      number: 'Q-2026-0001',
      version: 1,
      share_url: 'https://customers.example.dev/q/tok_synthetic',
      schedule_ids: ['sched-deposit'],
    },
    quoteSummary: {
      title: 'Order Pad for the apparel client',
      currency: 'USD',
      status: 'accepted',
      totals: { one_time_total_cents: 140000 },
    },
    customFields: { tier: 'gold' },
  };

  /**
   * A row shaped like the one `getProject` actually loads: `include` with no
   * `select` returns EVERY Project scalar, including the studio's commercial
   * columns. The quotes seam writes the A14 hourly rate into `defaultBillRate`,
   * so this fixture is what a CLIENT would receive unmasked.
   */
  const BILLING_ROW = {
    id: 'p1',
    projectNumber: 'PROJ-1',
    metadata: META,
    billingAmount: '4300.00',
    paymentStatus: 'UNPAID',
    invoiceNumber: 'INV-1',
    defaultBillRate: '150.0000',
    budgetAmount: '4300.00',
    budgetHours: '48.00',
    billByDefault: true,
    billingNotes: 'Quote Q-2026-0001 v1: 50% on acceptance, 50% per milestone.',
    flatFeeAmount: '4300.00',
    flatFeeInvoicedAt: new Date('2026-09-30T12:00:00Z'),
    customerOpsCustomerId: 'cust-private',
    contactOpsContactId: 'contact-private',
  };

  function makeTools(findFirst: jest.Mock) {
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) =>
        fn({ project: { findFirst } }, WS_ID),
    } as any;
    return new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
  }

  it('staff/admin: `quote` mirrors metadata.quote (ids, number, version, share_url, schedule_ids) and metadata is untouched', async () => {
    const findFirst = jest.fn(async () => ({ id: 'p1', projectNumber: 'PROJ-1', metadata: META }));
    const out: any = await makeTools(findFirst).getProject(baseUser({ role: UserRole.ADMIN }), {
      id: 'p1',
    });
    expect(out.quote).toEqual(META.quote);
    expect(out.metadata).toEqual(META);
  });

  it('client: `quote` and metadata.quote are masked to number/version/share_url; other metadata keys survive', async () => {
    const findFirst = jest.fn(async () => ({ ...BILLING_ROW }));
    const out: any = await makeTools(findFirst).getProject(
      baseUser({ role: UserRole.CLIENT, id: 'client-1' }),
      { id: 'p1' },
    );
    const masked = {
      number: 'Q-2026-0001',
      version: 1,
      share_url: 'https://customers.example.dev/q/tok_synthetic',
    };
    expect(out.quote).toEqual(masked);
    expect(out.metadata.quote).toEqual(masked);
    expect(out.metadata.customFields).toEqual({ tier: 'gold' });
    expect(out.metadata.quoteSummary).toEqual(META.quoteSummary); // cache is client-whitelisted by construction
    expect(JSON.stringify(out)).not.toContain('customer_ops_quote_id');
    expect(JSON.stringify(out)).not.toContain('sched-deposit');
  });

  it('client: the studio commercial columns never reach a CLIENT — above all the A14 hourly rate', async () => {
    const findFirst = jest.fn(async () => ({ ...BILLING_ROW }));
    const out: any = await makeTools(findFirst).getProject(
      baseUser({ role: UserRole.CLIENT, id: 'client-1' }),
      { id: 'p1' },
    );

    for (const field of CLIENT_MASKED_PROJECT_FIELDS) {
      expect(out).not.toHaveProperty(field);
    }
    // The rate is staff-only (A14) wherever it appears, not merely absent by key.
    expect(JSON.stringify(out)).not.toContain('150.0000');
    expect(JSON.stringify(out)).not.toContain('48.00');
    expect(JSON.stringify(out)).not.toContain('50% on acceptance');

    // …and the client's OWN invoice-facing fields still come through, exactly
    // as the client portal hands them over.
    expect(out.billingAmount).toBe('4300.00');
    expect(out.paymentStatus).toBe('UNPAID');
    expect(out.invoiceNumber).toBe('INV-1');
  });

  it('staff keep every commercial column', async () => {
    const findFirst = jest.fn(async () => ({ ...BILLING_ROW }));
    const out: any = await makeTools(findFirst).getProject(
      baseUser({ role: UserRole.STAFF, id: 'staff-1' }),
      { id: 'p1' },
    );
    for (const field of CLIENT_MASKED_PROJECT_FIELDS) {
      expect(out).toHaveProperty(field);
    }
    expect(out.defaultBillRate).toBe('150.0000');
  });

  it('a CLIENT never reads an internal comment on this surface; staff do', async () => {
    const seen: any[] = [];
    const findFirst = jest.fn(async (args: any) => {
      seen.push(args.include.comments.where);
      return { ...BILLING_ROW };
    });
    const tools = makeTools(findFirst);
    await tools.getProject(baseUser({ role: UserRole.CLIENT, id: 'client-1' }), { id: 'p1' });
    await tools.getProject(baseUser({ role: UserRole.ADMIN }), { id: 'p1' });
    // PO-CDX30-C2 r4 R4-S1: both carry the workspace; only the CLIENT's
    // read also drops internal comments.
    expect(seen[0]).toEqual({ workspaceId: WS_ID, isInternal: false });
    expect(seen[1]).toEqual({ workspaceId: WS_ID });
  });

  it('quote is null when the project did not come from a quote', async () => {
    const findFirst = jest.fn(async () => ({
      id: 'p1',
      projectNumber: 'PROJ-1',
      metadata: { customFields: {} },
    }));
    const out: any = await makeTools(findFirst).getProject(
      baseUser({ role: UserRole.STAFF, id: 'staff-1' }),
      { id: 'p1' },
    );
    expect(out.quote).toBeNull();
    expect(out.metadata).toEqual({ customFields: {} });
  });

  it('withProjectQuote drops an unparseable metadata.quote for a CLIENT rather than passing it through', () => {
    const out: any = withProjectQuote(
      { metadata: { quote: { number: 'Q-1' }, keep: true } },
      { role: UserRole.CLIENT },
    );
    expect(out.quote).toBeNull();
    expect(out.metadata).toEqual({ keep: true });
  });
});

describe('classifyMcpId — prefix contract', () => {
  it('passes a full dashed UUID through unchanged', () => {
    const id = '10d4736f-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    expect(classifyMcpId(id)).toEqual({ kind: 'uuid', value: id });
    expect(classifyMcpId(id.toUpperCase())).toEqual({ kind: 'uuid', value: id.toUpperCase() });
  });

  it('treats 8–31 hex (dashes ignored) as a prefix', () => {
    expect(classifyMcpId('10d4736f')).toEqual({
      kind: 'prefix',
      hex: '10d4736f',
      display: '10d4736f',
    });
    expect(classifyMcpId('10D4736F-AA')).toEqual({
      kind: 'prefix',
      hex: '10d4736faa',
      display: '10D4736F-AA',
    });
  });

  it('classifies 7-char hex, non-hex, and empty as not a prefix', () => {
    expect(classifyMcpId('abcdef0').kind).toBe('other');
    expect(classifyMcpId('zzzzzzzz').kind).toBe('other');
    expect(classifyMcpId('P-00110').kind).toBe('other');
    expect(classifyMcpId('').kind).toBe('empty');
    expect(classifyMcpId('   ').kind).toBe('empty');
  });
});

describe('ProjectOpsTools — unambiguous id prefixes', () => {
  const WS_ID = 'ws-prefix';
  // Fictional UUIDs only — never real tasks/customers.
  const VISIBLE = '10d4736f-aaaa-4aaa-8aaa-111111111111';
  const HIDDEN = '10d4736f-bbbb-4bbb-8bbb-222222222222';
  const OTHER = '5fd7d469-cccc-4ccc-8ccc-333333333333';
  const PREFIX = '10d4736f';

  const taskRow = (id: string) => ({
    id,
    title: 'Fictional Task',
    description: 'body',
    type: 'TASK',
    status: 'PENDING',
    priority: 'MEDIUM',
    dueDate: null,
    completedAt: null,
    parentTaskId: null,
    recurrenceRule: null,
    estimatedHours: null,
    metadata: {},
    billable: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-02'),
    project: {
      id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      projectNumber: 'P-00999',
      title: 'Fictional Project',
      status: 'IN_PROGRESS',
      priority: 'HIGH',
    },
    createdBy: {
      id: 'u1',
      email: 'a@example.com',
      firstName: 'Ada',
      lastName: 'Example',
      role: UserRole.STAFF,
    },
    assignedTo: null,
    parentTask: null,
    _count: { comments: 0, subtasks: 0 },
  });

  function makePrefixTools(opts?: {
    queryRaw?: jest.Mock;
    findMany?: jest.Mock;
    findFirst?: jest.Mock;
    projectFindMany?: jest.Mock;
    projectFindFirst?: jest.Mock;
  }) {
    const queryRaw = opts?.queryRaw ?? jest.fn(async () => [{ id: VISIBLE }]);
    const findMany = opts?.findMany ?? jest.fn(async () => [{ id: VISIBLE }]);
    const findFirst = opts?.findFirst ?? jest.fn(async () => taskRow(VISIBLE));
    const projectFindMany = opts?.projectFindMany ?? jest.fn(async () => [{ id: VISIBLE }]);
    const projectFindFirst =
      opts?.projectFindFirst ??
      jest.fn(async () => ({
        id: VISIBLE,
        projectNumber: 'P-00999',
        title: 'Fictional Project',
        status: 'IN_PROGRESS',
        tasks: [],
      }));
    const depFindMany = jest.fn().mockResolvedValue([]);
    const tx = {
      $queryRaw: queryRaw,
      task: { findFirst, findMany },
      project: { findFirst: projectFindFirst, findMany: projectFindMany },
      taskDependency: { findMany: depFindMany },
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS_ID),
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    return { tools, queryRaw, findMany, findFirst, projectFindMany, projectFindFirst, tx };
  }

  const staff = baseUser({ id: 'staff-1', role: UserRole.STAFF });

  it('full UUID is passed through unchanged (no prefix query)', async () => {
    const { tools, queryRaw, findFirst } = makePrefixTools();
    const result: any = await tools.getTask(staff, { taskId: VISIBLE });
    expect(result.id).toBe(VISIBLE);
    expect(queryRaw).not.toHaveBeenCalled();
    expect(findFirst.mock.calls[0][0].where.id).toBe(VISIBLE);
    expect(findFirst.mock.calls[0][0].where.project).toEqual({
      OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }],
      workspaceId: WS_ID,
    });
  });

  it('8-char prefix with one visible match resolves and is parameterized', async () => {
    const { tools, queryRaw, findMany, findFirst } = makePrefixTools();
    const result: any = await tools.getTask(staff, { taskId: PREFIX });
    expect(result.id).toBe(VISIBLE);
    expect(queryRaw).toHaveBeenCalled();
    expect(queryRaw.mock.calls[0][1]).toBe(`${PREFIX}%`);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: [VISIBLE] },
          project: {
            OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }],
            workspaceId: WS_ID,
          },
        }),
      }),
    );
    expect(findFirst.mock.calls[0][0].where.id).toBe(VISIBLE);
  });

  it('two visible matches throw the ambiguous-prefix error', async () => {
    const { tools, queryRaw } = makePrefixTools({
      queryRaw: jest.fn(async () => [{ id: VISIBLE }, { id: HIDDEN }]),
      findMany: jest.fn(async () => [{ id: VISIBLE }, { id: HIDDEN }]),
    });
    await expect(tools.getTask(staff, { taskId: PREFIX })).rejects.toThrow(
      /ambiguous id prefix "10d4736f": 2 matches, give more characters/,
    );
    expect(queryRaw).toHaveBeenCalled();
  });

  it('zero matches take the existing not-found path', async () => {
    const { tools, findFirst } = makePrefixTools({
      queryRaw: jest.fn(async () => []),
      findMany: jest.fn(async () => []),
    });
    await expect(tools.getTask(staff, { taskId: PREFIX })).rejects.toThrow(
      /Task not found or you don't have access/,
    );
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('7-char hex and non-hex skip the prefix query and take not-found', async () => {
    const { tools, queryRaw, findFirst } = makePrefixTools({
      findFirst: jest.fn(async () => null),
    });
    await expect(tools.getTask(staff, { taskId: 'abcdef0' })).rejects.toThrow(
      /Task not found or you don't have access/,
    );
    await expect(tools.getTask(staff, { taskId: 'zzzzzzzz' })).rejects.toThrow(
      /Task not found or you don't have access/,
    );
    expect(queryRaw).not.toHaveBeenCalled();
    expect(findFirst).toHaveBeenCalled();
  });

  it('prefix lookup is fenced: a matching row the caller cannot see is not returned', async () => {
    const { tools, findMany, findFirst } = makePrefixTools({
      queryRaw: jest.fn(async () => [{ id: VISIBLE }, { id: HIDDEN }]),
      findMany: jest.fn(async () => [{ id: VISIBLE }]),
    });
    const result: any = await tools.getTask(staff, { taskId: PREFIX });
    expect(result.id).toBe(VISIBLE);
    expect(findMany.mock.calls[0][0].where.id).toEqual({ in: [VISIBLE, HIDDEN] });
    expect(findMany.mock.calls[0][0].where.project).toEqual({
      OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }],
      workspaceId: WS_ID,
    });
    expect(findFirst.mock.calls[0][0].where.id).toBe(VISIBLE);
    expect(findFirst.mock.calls[0][0].where.id).not.toBe(HIDDEN);
  });

  it('get_project resolves an 8-char prefix and does not dual-key the prefix as a projectNumber', async () => {
    const { tools, queryRaw, projectFindMany, projectFindFirst } = makePrefixTools();
    await tools.getProject(staff, { id: PREFIX });
    expect(queryRaw).toHaveBeenCalled();
    expect(queryRaw.mock.calls[0][1]).toBe(`${PREFIX}%`);
    expect(projectFindMany).toHaveBeenCalled();
    const where = projectFindFirst.mock.calls[0][0].where;
    expect(where.AND).toEqual([
      { OR: [{ assignedToId: 'staff-1' }, { createdById: 'staff-1' }], workspaceId: WS_ID },
      { id: VISIBLE },
    ]);
  });

  it('get_project still dual-keys a human project number (non-hex)', async () => {
    const { tools, queryRaw, projectFindFirst } = makePrefixTools();
    await tools.getProject(staff, { id: 'P-00999' });
    expect(queryRaw).not.toHaveBeenCalled();
    expect(projectFindFirst.mock.calls[0][0].where.AND[1]).toEqual({
      OR: [{ id: 'P-00999' }, { projectNumber: 'P-00999' }],
    });
  });

  it('add_task_comment emits the resolved UUID, not the prefix', async () => {
    const emit = jest.fn();
    const queryRaw = jest.fn(async () => [{ id: VISIBLE }]);
    const findMany = jest.fn(async () => [{ id: VISIBLE }]);
    const findFirst = jest.fn(async () => ({ id: VISIBLE, projectId: OTHER }));
    const create = jest.fn(async () => ({
      id: 'cccccccc-dddd-4eee-8fff-000000000001',
      content: 'note',
      createdAt: new Date(),
      author: { firstName: 'Ada', lastName: 'Example' },
    }));
    const tx = {
      $queryRaw: queryRaw,
      task: { findFirst, findMany },
      taskComment: { create },
    };
    const workspace = {
      resolveAuthorized: async () => WS_ID,
      runForUser: async (_u: User, fn: (t: any) => Promise<any>) => fn(tx),
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
      { emit } as any,
    );
    await tools.addTaskComment(staff, { taskId: PREFIX, content: 'note' });
    expect(emit).toHaveBeenCalledWith(
      'task.comment.created',
      expect.objectContaining({ taskId: VISIBLE }),
    );
  });
});

describe('ProjectOpsTools — PO-CDX30-C2 org / triage / automation prefix resolution carries the workspace predicate', () => {
  // resolveOrganizationId / resolveTriageProposalId / resolveAutomationId
  // looked the prefix follow-up up by id with NO workspace predicate. Under
  // RLS the database hid other tenants' rows, but with RLS off or a bypass
  // role a tool call scoped to workspace A resolved (and the tool then read
  // or changed) a workspace B organization / triage proposal / automation.
  // The follow-up must AND in the caller's resolved workspaceId, and a row
  // that only exists in a foreign workspace must resolve to not-found.
  // Fictional uuids only.
  const WS = 'ws-cdx30';
  const FOREIGN = '20c5847a-aaaa-4aaa-8aaa-333333333333';
  const PREFIX = '20c5847a';

  // Simulates a database whose only matching row lives in ANOTHER workspace:
  // a query carrying the workspace predicate returns nothing; a query
  // without it (the pre-fix shape) returns the foreign row.
  const foreignOnly = (id: string) =>
    jest.fn(async (args: any) => (args.where.workspaceId === WS ? [] : [{ id }]));

  function makeTools(tx: any, opts?: { triage?: any; wave2?: any }) {
    const workspace = {
      resolveAuthorized: async () => WS,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS),
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      opts?.triage,
      undefined,
      null,
      workspace,
      undefined,
      opts?.wave2 as any,
    );
    return { tools };
  }

  it('get_organization fences the prefix follow-up to the caller workspace; a foreign org is not-found', async () => {
    const findMany = foreignOnly(FOREIGN);
    const findUnique = jest.fn(async () => ({ id: FOREIGN }));
    const { tools } = makeTools({
      $queryRaw: jest.fn(async () => [{ id: FOREIGN }]),
      organization: { findMany, findUnique },
    });
    const staff = baseUser({ role: UserRole.STAFF });

    await expect(tools.getOrganization(staff, { id: PREFIX })).rejects.toThrow(
      /Organization not found or no access/,
    );
    expect(findMany).toHaveBeenCalledWith({
      where: { id: { in: [FOREIGN] }, workspaceId: WS },
      select: { id: true },
    });
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('rule_triage_proposals fences the prefix follow-up to the caller workspace; a foreign proposal is not-found', async () => {
    const findMany = foreignOnly(FOREIGN);
    const applyDecisions = jest.fn(async () => []);
    const { tools } = makeTools(
      {
        $queryRaw: jest.fn(async () => [{ id: FOREIGN }]),
        triageProposal: { findMany },
      },
      { triage: { applyDecisions } },
    );
    const staff = baseUser({ role: UserRole.STAFF });

    await expect(
      tools.ruleTriageProposals(staff, {
        decisions: [{ proposalId: PREFIX, action: 'approve' }] as any,
      }),
    ).rejects.toThrow(/Proposal not found or no access/);
    expect(findMany).toHaveBeenCalledWith({
      where: { id: { in: [FOREIGN] }, workspaceId: WS },
      select: { id: true },
    });
    expect(applyDecisions).not.toHaveBeenCalled();
  });

  it('set_automation_enabled fences the prefix follow-up to the caller workspace; a foreign rule is not-found', async () => {
    const findMany = foreignOnly(FOREIGN);
    const update = jest.fn(async () => ({ id: FOREIGN, enabled: false }));
    const { tools } = makeTools(
      {
        $queryRaw: jest.fn(async () => [{ id: FOREIGN }]),
        automationRule: { findMany },
      },
      { wave2: { automations: { update } } },
    );
    const admin = baseUser({ role: UserRole.ADMIN });

    await expect(tools.setAutomationEnabled(admin, { id: PREFIX, enabled: false })).rejects.toThrow(
      /Automation not found or no access/,
    );
    expect(findMany).toHaveBeenCalledWith({
      where: { id: { in: [FOREIGN] }, workspaceId: WS },
      select: { id: true },
    });
    expect(update).not.toHaveBeenCalled();
  });
});

describe('ProjectOpsTools — PO-CDX30-C2-R2-W1 project filters always carry the workspace', () => {
  // projectWhere / documentVisibilityWhere returned `{}` for ADMIN/MANAGER
  // (buildVisibilityFilter), so under RLS-off / bypass-role the MCP project,
  // task, comment, document and prefix follow-up rows could reach another
  // workspace. The caller's runScoped workspace must be ANDed into every
  // project filter, and a row that only exists in a foreign workspace must
  // resolve to not-found with the downstream write never called.
  const WS = 'ws-r2w1';
  const FOREIGN_PROJECT = { id: 'p-foreign', projectNumber: 'P-999' };
  const DOC_ID = '30c5847a-bbbb-4bbb-8bbb-444444444444';

  function makeTools(tx: any) {
    const workspace = {
      resolveAuthorized: async () => WS,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS),
    } as any;
    return new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
      undefined,
      undefined,
    );
  }

  // Simulates a database whose only matching row lives in ANOTHER workspace:
  // a query carrying the caller's workspaceId sees nothing; a query without
  // it (the pre-fix ADMIN shape) returns the foreign row.
  const foreignUnlessScoped = (row: any) =>
    jest.fn(async (args: any) => (args.where.workspaceId === WS ? null : row));

  it('update_project_status ANDs the caller workspace for ADMIN; a foreign project is not-found and never updated', async () => {
    const findFirst = foreignUnlessScoped(FOREIGN_PROJECT);
    const update = jest.fn();
    const tools = makeTools({ project: { findFirst, update } });
    const admin = baseUser({ role: UserRole.ADMIN });

    await expect(
      tools.updateProjectStatus(admin, { projectNumber: 'P-999', status: 'COMPLETED' }),
    ).rejects.toThrow(/Project not found or no access/);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ workspaceId: WS }) }),
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('update_document ANDs the caller workspace into the document visibility filter; a foreign document is not-found and never updated', async () => {
    const findFirst = foreignUnlessScoped({ id: DOC_ID });
    const update = jest.fn();
    const tools = makeTools({ document: { findFirst, update } });
    const admin = baseUser({ role: UserRole.ADMIN });

    await expect(
      tools.updateDocument(admin, { documentId: DOC_ID, description: 'x' }),
    ).rejects.toThrow(/Document not found or you don't have access/);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ workspaceId: WS }) }),
    );
    expect(update).not.toHaveBeenCalled();
  });
});

describe('ProjectOpsTools — PO-CDX30-C2-R2-W2 exact ids are verified in the caller workspace', () => {
  // resolveClassifiedId passed a full UUID through with NO check, so an exact
  // id for an organization / triage proposal / automation in ANOTHER
  // workspace resolved (and the tool then read or wrote it) whenever RLS was
  // off or the role bypassed it. Exact ids must be verified to exist in the
  // caller's workspace first, with the same not-found message, and the final
  // organization read/write must carry workspaceId too.
  const WS = 'ws-r2w2';
  const ORG = '40c5847a-cccc-4ccc-8ccc-555555555555';
  const PROPOSAL = '50c5847a-dddd-4ddd-8ddd-666666666666';
  const RULE = '60c5847a-eeee-4eee-8eee-777777777777';

  // A database whose only matching row lives in ANOTHER workspace: a query
  // carrying the caller's workspaceId sees nothing; one without it returns
  // the foreign row.
  const foreignOnly = (row: any) =>
    jest.fn(async (args: any) => (args.where.workspaceId === WS ? null : row));

  function makeTools(tx: any, opts?: { triage?: any; wave2?: any }) {
    const workspace = {
      resolveAuthorized: async () => WS,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS),
    } as any;
    return new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      opts?.triage,
      undefined,
      null,
      workspace,
      undefined,
      opts?.wave2 as any,
    );
  }

  it('get_organization verifies a full org id in the caller workspace; a foreign org is not-found and never read', async () => {
    const findFirst = foreignOnly({ id: ORG });
    const findUnique = jest.fn(async () => ({ id: ORG }));
    const tools = makeTools({ organization: { findFirst, findUnique } });
    const staff = baseUser({ role: UserRole.STAFF });

    // R3-O1: the answer a missing org gave staff before W2, exactly.
    await expect(tools.getOrganization(staff, { id: ORG })).rejects.toThrow(
      new ToolError('Organization not found.'),
    );
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: ORG, workspaceId: WS },
      select: { id: true },
    });
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('PO-CDX30-C2 r3 R3-O1: get_organization answers a foreign full org id exactly like a missing one (staff and CLIENT), as before W2', async () => {
    const MISSING = '41c5847a-cccc-4ccc-8ccc-555555555555';
    const findFirst = foreignOnly({ id: ORG });
    const contactFindFirst = jest.fn(async () => ({ id: 'contact-1' }));
    const tools = makeTools({
      organization: { findFirst },
      contact: { findFirst: contactFindFirst },
    });
    const caught = (p: Promise<unknown>) =>
      p.then(
        () => null,
        (e: any) => ({ cls: e?.constructor?.name, message: e?.message }),
      );
    const staff = baseUser({ role: UserRole.STAFF });
    const client = baseUser({ role: UserRole.CLIENT });

    for (const id of [ORG, MISSING]) {
      expect(await caught(tools.getOrganization(staff, { id }))).toEqual({
        cls: 'ToolError',
        message: 'Organization not found.',
      });
      expect(await caught(tools.getOrganization(client, { id }))).toEqual({
        cls: 'ToolError',
        message: 'Organization not found or no access.',
      });
    }
    // The foreign org is never read past the workspace check.
    expect(findFirst.mock.calls.every(([a]: any) => a.where.workspaceId === WS)).toBe(true);
    expect(contactFindFirst).not.toHaveBeenCalled();
  });

  it('update_organization verifies a full org id in the caller workspace; a foreign org is never updated', async () => {
    const findFirst = foreignOnly({ id: ORG });
    const update = jest.fn();
    const tools = makeTools({ organization: { findFirst, update } });
    const admin = baseUser({ role: UserRole.ADMIN });

    await expect(tools.updateOrganization(admin, { id: ORG, name: 'x' })).rejects.toThrow(
      /not found/,
    );
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: ORG, workspaceId: WS },
      select: { id: true },
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('rule_triage_proposals verifies a full proposal id in the caller workspace; a foreign proposal is not-found and the service is never called', async () => {
    const findFirst = foreignOnly({ id: PROPOSAL });
    const applyDecisions = jest.fn(async () => []);
    const tools = makeTools({ triageProposal: { findFirst } }, { triage: { applyDecisions } });
    const staff = baseUser({ role: UserRole.STAFF });

    // R3-T1: the per-decision answer TriageService gave a proposal it could
    // not see before W2, not a batch-wide MCP error.
    await expect(
      tools.ruleTriageProposals(staff, {
        decisions: [{ proposalId: PROPOSAL, action: 'approve' }] as any,
      }),
    ).resolves.toEqual([{ id: PROPOSAL, ok: false, error: 'proposal not found' }]);
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: PROPOSAL, workspaceId: WS },
      select: { id: true },
    });
    expect(applyDecisions).not.toHaveBeenCalled();
  });

  it('PO-CDX30-C2 r3 R3-T1: rule_triage_proposals answers a foreign full proposal id per decision like a missing one; the rest of the batch is applied, in order', async () => {
    const MISSING = '51c5847a-dddd-4ddd-8ddd-666666666666';
    const MINE = '52c5847a-dddd-4ddd-8ddd-666666666666';
    const findFirst = jest.fn(async (args: any) =>
      args.where.id === MINE && args.where.workspaceId === WS
        ? { id: MINE }
        : args.where.id === PROPOSAL && args.where.workspaceId !== WS
          ? { id: PROPOSAL }
          : null,
    );
    const applyDecisions = jest.fn(async (_ws: string, _u: User, ds: any[]) =>
      ds.map((d) => ({ id: d.proposalId, ok: true, taskId: 'task-1' })),
    );
    const tools = makeTools({ triageProposal: { findFirst } }, { triage: { applyDecisions } });
    const staff = baseUser({ role: UserRole.STAFF });

    const results = await tools.ruleTriageProposals(staff, {
      decisions: [
        { proposalId: PROPOSAL, action: 'approve' },
        { proposalId: MINE, action: 'approve' },
        { proposalId: ` ${MISSING} `, action: 'reject' },
        { proposalId: PROPOSAL, action: 'archive' },
      ] as any,
    });

    expect(results).toEqual([
      { id: PROPOSAL, ok: false, error: 'proposal not found' },
      { id: MINE, ok: true, taskId: 'task-1' },
      { id: MISSING, ok: false, error: 'proposal not found' },
      // The service rejects a bad action before it looks the proposal up.
      { id: PROPOSAL, ok: false, error: 'action must be approve or reject' },
    ]);
    // Only the caller-workspace proposal reaches the service.
    expect(applyDecisions).toHaveBeenCalledTimes(1);
    expect(applyDecisions).toHaveBeenCalledWith(WS, staff, [
      { proposalId: MINE, action: 'approve' },
    ]);
  });

  it('PO-CDX30-C2 r3 R3-T1: the 200-decision cap still counts a locally refused proposal', async () => {
    const findFirst = jest.fn(async (args: any) =>
      args.where.id === PROPOSAL ? null : { id: args.where.id },
    );
    const applyDecisions = jest.fn(async () => []);
    const tools = makeTools({ triageProposal: { findFirst } }, { triage: { applyDecisions } });
    const staff = baseUser({ role: UserRole.STAFF });
    const mine = Array.from({ length: 200 }, (_v, i) => ({
      proposalId: `53c5847a-dddd-4ddd-8ddd-${String(i).padStart(12, '0')}`,
      action: 'reject',
    }));

    const err = await tools
      .ruleTriageProposals(staff, {
        decisions: [{ proposalId: PROPOSAL, action: 'approve' }, ...mine] as any,
      })
      .then(
        () => null,
        (e) => e,
      );
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toBe('a maximum of 200 triage decisions is allowed');
    expect(applyDecisions).not.toHaveBeenCalled();
  });

  it('set_automation_enabled verifies a full rule id in the caller workspace; a foreign rule is not-found and never updated', async () => {
    const findFirst = foreignOnly({ id: RULE });
    const update = jest.fn(async () => ({ id: RULE, enabled: false }));
    const tools = makeTools(
      { automationRule: { findFirst } },
      { wave2: { automations: { update } } },
    );
    const admin = baseUser({ role: UserRole.ADMIN });

    // R3-CI1: the answer is the one AutomationsService gave a rule outside
    // the workspace before W2 (404, 'Automation rule <id> not found'), not a
    // new MCP message; iso2b-mcp B5 pins that text.
    const err = await tools.setAutomationEnabled(admin, { id: RULE, enabled: false }).then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(NotFoundException);
    expect(err.message).toBe(`Automation rule ${RULE} not found`);
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: RULE, workspaceId: WS },
      select: { id: true },
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('PO-CDX30-C2 r3 R3-CI1: set_automation_enabled and delete_automation answer a foreign full rule id exactly like a missing one (the service 404 text), nothing written', async () => {
    const MISSING = '61c5847a-eeee-4eee-8eee-777777777777';
    const findFirst = foreignOnly({ id: RULE });
    const update = jest.fn(async () => ({ id: RULE, enabled: false }));
    const remove = jest.fn(async () => ({ message: 'Automation rule deleted successfully' }));
    const tools = makeTools(
      { automationRule: { findFirst } },
      { wave2: { automations: { update, remove } } },
    );
    const admin = baseUser({ role: UserRole.ADMIN });
    const caught = (p: Promise<unknown>) =>
      p.then(
        () => null,
        (e: any) => ({ cls: e?.constructor?.name, message: e?.message, status: e?.getStatus?.() }),
      );

    for (const id of [RULE, MISSING]) {
      const expected = {
        cls: 'NotFoundException',
        message: `Automation rule ${id} not found`,
        status: 404,
      };
      expect(await caught(tools.setAutomationEnabled(admin, { id, enabled: true }))).toEqual(
        expected,
      );
      expect(await caught(tools.deleteAutomation(admin, { id }))).toEqual(expected);
      // A padded id is trimmed exactly as before (the service saw the trimmed id).
      expect(await caught(tools.deleteAutomation(admin, { id: `  ${id} ` }))).toEqual(expected);
    }
    expect(update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('PO-CDX30-C2 r3 R3-CI1: an automation PREFIX with no match keeps its old MCP answer', async () => {
    const tools = makeTools(
      { $queryRaw: jest.fn(async () => []), automationRule: { findMany: jest.fn() } },
      { wave2: { automations: { update: jest.fn(), remove: jest.fn() } } },
    );
    const admin = baseUser({ role: UserRole.ADMIN });
    await expect(tools.deleteAutomation(admin, { id: '60c5847a' })).rejects.toThrow(
      new ToolError('Automation not found or no access'),
    );
  });

  it('PO-CDX30-C2 r3 R3-CI1: a full rule id in the caller workspace still reaches the service', async () => {
    const findFirst = jest.fn(async (args: any) =>
      args.where.workspaceId === WS ? { id: RULE } : null,
    );
    const remove = jest.fn(async () => ({ message: 'Automation rule deleted successfully' }));
    const tools = makeTools(
      { automationRule: { findFirst } },
      { wave2: { automations: { remove } } },
    );
    const admin = baseUser({ role: UserRole.ADMIN });
    await expect(tools.deleteAutomation(admin, { id: RULE })).resolves.toEqual({
      message: 'Automation rule deleted successfully',
    });
    expect(remove).toHaveBeenCalledWith(WS, admin, RULE);
  });
});

describe('ProjectOpsTools — PO-CDX30-C2 r3 R3-O2 organization list and CLIENT contact reads carry the workspace', () => {
  // list_organizations read every org RLS showed, and both CLIENT contact
  // reads (list_organizations, get_organization) matched the caller's
  // contact row by userId alone. With RLS off a foreign org was listed and a
  // CLIENT's contact row in ANOTHER workspace picked the org.
  const WS = 'ws-r3o2';
  const ORG = '80c5847a-aaaa-4aaa-8aaa-999999999999';
  const FOREIGN = '81c5847a-aaaa-4aaa-8aaa-999999999999';

  function makeTools(tx: any) {
    const workspace = {
      resolveAuthorized: async () => WS,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS),
    } as any;
    return new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
      undefined,
      undefined,
    );
  }

  it('list_organizations ANDs the caller workspace; a foreign org is not listed', async () => {
    const findMany = jest.fn(async (args: any) =>
      args.where.workspaceId === WS ? [{ id: ORG }] : [{ id: ORG }, { id: FOREIGN }],
    );
    const tools = makeTools({ organization: { findMany } });
    const admin = baseUser({ role: UserRole.ADMIN });

    const res: any = await tools.listOrganizations(admin, { type: 'client', isActive: true });
    expect(res.organizations).toEqual([{ id: ORG }]);
    expect(findMany.mock.calls[0][0].where).toEqual({
      type: 'CLIENT',
      isActive: true,
      workspaceId: WS,
    });
  });

  it('list_organizations reads a CLIENT contact row only in the caller workspace; a foreign contact lists nothing', async () => {
    const contactFindFirst = jest.fn(async (args: any) =>
      args.where.workspaceId === WS ? null : { organizationId: FOREIGN },
    );
    const findMany = jest.fn(async (args: any) =>
      args.where.workspaceId === WS ? [] : [{ id: FOREIGN }],
    );
    const tools = makeTools({
      contact: { findFirst: contactFindFirst },
      organization: { findMany },
    });
    const client = baseUser({ role: UserRole.CLIENT });

    const res: any = await tools.listOrganizations(client, {});
    expect(res).toEqual({ organizations: [], count: 0 });
    expect(contactFindFirst).toHaveBeenCalledWith({
      where: { userId: client.id, workspaceId: WS },
      select: { organizationId: true },
    });
    expect(findMany).not.toHaveBeenCalled();
  });

  it('get_organization reads the CLIENT contact row only in the caller workspace; a foreign contact is not-found', async () => {
    const orgFindFirst = jest.fn(async (args: any) =>
      args.where.workspaceId === WS ? { id: ORG } : null,
    );
    const contactFindFirst = jest.fn(async (args: any) =>
      args.where.workspaceId === WS ? null : { id: 'contact-elsewhere' },
    );
    const tools = makeTools({
      organization: { findFirst: orgFindFirst },
      contact: { findFirst: contactFindFirst },
    });
    const client = baseUser({ role: UserRole.CLIENT });

    await expect(tools.getOrganization(client, { id: ORG })).rejects.toThrow(
      new ToolError('Organization not found or no access.'),
    );
    expect(contactFindFirst).toHaveBeenCalledWith({
      where: { userId: client.id, organizationId: ORG, workspaceId: WS },
      select: { id: true },
    });
    // Only the workspace verification read ran; the org body was never read.
    expect(orgFindFirst).toHaveBeenCalledTimes(1);
  });
});

describe('ProjectOpsTools — PO-CDX30-C2 r4 R4-2 organization hierarchy reads carry the workspace', () => {
  // Organization.parentOrgId -> id is an id-only FK (schema.prisma
  // OrgHierarchy), so a parent/child link can cross workspaces. This double
  // answers like Prisma with RLS OFF: a nested include or count WITHOUT a
  // workspace where returns the foreign rows too. Fictional uuids only.
  const WS = 'ws-r4o2';
  const OTHER = 'ws-r4o2-foreign';
  const LOCAL = '90c5847a-aaaa-4aaa-8aaa-000000000001';
  const LOCAL_CHILD = '90c5847a-aaaa-4aaa-8aaa-000000000002';
  const FOREIGN_PARENT = '91c5847a-aaaa-4aaa-8aaa-000000000003';
  const FOREIGN_CHILD = '91c5847a-aaaa-4aaa-8aaa-000000000004';
  const orgs = [
    {
      id: LOCAL,
      workspaceId: WS,
      name: 'Local',
      type: 'CLIENT',
      isActive: true,
      parentOrgId: FOREIGN_PARENT,
    },
    {
      id: LOCAL_CHILD,
      workspaceId: WS,
      name: 'Local child',
      type: 'CLIENT',
      isActive: true,
      parentOrgId: LOCAL,
    },
    {
      id: FOREIGN_PARENT,
      workspaceId: OTHER,
      name: 'Foreign parent',
      type: 'CLIENT',
      isActive: true,
      parentOrgId: null,
    },
    {
      id: FOREIGN_CHILD,
      workspaceId: OTHER,
      name: 'Foreign child',
      type: 'CLIENT',
      isActive: true,
      parentOrgId: LOCAL,
    },
  ];
  const projects = [
    { organizationId: LOCAL, workspaceId: WS },
    { organizationId: LOCAL, workspaceId: OTHER },
  ];
  const contacts = [
    { organizationId: LOCAL, workspaceId: WS },
    { organizationId: LOCAL, workspaceId: OTHER },
  ];

  const matches = (row: any, where: any = {}) =>
    Object.entries(where).every(([key, value]: [string, any]) =>
      value && typeof value === 'object' && Array.isArray(value.in)
        ? value.in.includes(row[key])
        : row[key] === value,
    );
  const pick = (row: any, select: any) =>
    Object.fromEntries(Object.keys(select).map((key) => [key, row[key]]));
  const countOf = (spec: any, rows: any[], fk: string, id: string) =>
    rows.filter((r) => r[fk] === id && matches(r, spec === true ? {} : spec.where)).length;
  const shape = (row: any, args: any) => {
    const nested = args.include ?? args.select ?? {};
    const out: any = args.include ? { ...row } : {};
    for (const [key, spec] of Object.entries(nested) as [string, any][]) {
      if (key === 'parentOrg') {
        const parent = orgs.find((o) => o.id === row.parentOrgId);
        out.parentOrg = parent ? pick(parent, spec.select) : null;
      } else if (key === 'childOrgs') {
        out.childOrgs = orgs
          .filter((o) => o.parentOrgId === row.id && matches(o, spec.where))
          .map((o) => pick(o, spec.select));
      } else if (key === 'createdBy') {
        out.createdBy = null;
      } else if (key === '_count') {
        const sel = spec.select;
        out._count = {
          ...(sel.projects
            ? { projects: countOf(sel.projects, projects, 'organizationId', row.id) }
            : {}),
          ...(sel.contacts
            ? { contacts: countOf(sel.contacts, contacts, 'organizationId', row.id) }
            : {}),
          ...(sel.childOrgs
            ? { childOrgs: countOf(sel.childOrgs, orgs, 'parentOrgId', row.id) }
            : {}),
        };
      } else if (spec === true) {
        out[key] = row[key];
      }
    }
    return out;
  };
  const organization = {
    findFirst: jest.fn(async (args: any) => {
      const row = orgs.find((o) => matches(o, args.where));
      return row ? shape(row, args) : null;
    }),
    findMany: jest.fn(async (args: any) =>
      orgs.filter((o) => matches(o, args.where)).map((o) => shape(o, args)),
    ),
  };

  function makeTools() {
    const tx = { organization };
    const workspace = {
      resolveAuthorized: async () => WS,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS),
    } as any;
    return new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
      undefined,
      undefined,
    );
  }

  beforeEach(() => jest.clearAllMocks());

  it('get_organization shows neither a foreign parent nor a foreign child, and its counts exclude foreign rows', async () => {
    const res: any = await makeTools().getOrganization(baseUser({ role: UserRole.ADMIN }), {
      id: LOCAL,
    });
    expect(res.id).toBe(LOCAL);
    expect(res.parentOrg).toBeNull();
    expect(res.parentOrgId).toBeNull();
    expect(res.childOrgs).toEqual([
      { id: LOCAL_CHILD, name: 'Local child', type: 'CLIENT', isActive: true },
    ]);
    expect(res._count).toEqual({ projects: 1, contacts: 1 });
    expect(JSON.stringify(res)).not.toContain(FOREIGN_PARENT);
    expect(JSON.stringify(res)).not.toContain(FOREIGN_CHILD);
    expect(JSON.stringify(res)).not.toContain('Foreign');
  });

  it('get_organization still shows a parent in the same workspace', async () => {
    const res: any = await makeTools().getOrganization(baseUser({ role: UserRole.ADMIN }), {
      id: LOCAL_CHILD,
    });
    expect(res.parentOrgId).toBe(LOCAL);
    expect(res.parentOrg).toEqual({ id: LOCAL, name: 'Local', type: 'CLIENT' });
    expect(res.childOrgs).toEqual([]);
  });

  it('list_organizations counts only same-workspace children and nulls a foreign parent id', async () => {
    const res: any = await makeTools().listOrganizations(baseUser({ role: UserRole.ADMIN }), {});
    const byId = Object.fromEntries(res.organizations.map((o: any) => [o.id, o]));
    expect(Object.keys(byId).sort()).toEqual([LOCAL, LOCAL_CHILD].sort());
    expect(byId[LOCAL]._count).toEqual({ projects: 1, childOrgs: 1 });
    expect(byId[LOCAL].parentOrgId).toBeNull();
    expect(byId[LOCAL_CHILD].parentOrgId).toBe(LOCAL);
    expect(JSON.stringify(res)).not.toContain(FOREIGN_PARENT);
  });
});

describe('ProjectOpsTools — PO-CDX30-C2 r4 R4-S1 child reads and counts under a project or task carry the workspace', () => {
  // Tasks, comments, documents and subtasks reach their project / task by an
  // id-only FK, so a row in ANOTHER workspace can hang off a local project or
  // task. These doubles answer like Prisma with RLS OFF: a nested list, count
  // or child query WITHOUT where.workspaceId returns the foreign rows too.
  const WS = 'ws-r4s1';
  const OTHER = 'ws-r4s1-foreign';
  const inWs = (where: any, row: any) =>
    !where ||
    ((where.workspaceId === undefined || row.workspaceId === where.workspaceId) &&
      (where.isInternal === undefined || row.isInternal === where.isInternal));
  const countOf = (spec: any, rows: any[]) =>
    rows.filter((row) => inWs(spec === true ? undefined : spec.where, row)).length;
  const children = [
    { id: 'child-local', workspaceId: WS, isInternal: false },
    { id: 'child-foreign', workspaceId: OTHER, isInternal: false },
  ];
  const taskRow = (id: string, workspaceId: string, sel: any) => ({
    id,
    title: id,
    status: TaskStatus.PENDING,
    priority: 'HIGH',
    dueDate: null,
    workspaceId,
    projectId: 'p1',
    parentTaskId: 'parent-1',
    parentTask: null,
    project: { id: 'p1', projectNumber: 'P-00001', title: 'Proj' },
    _count: {
      comments: countOf(sel._count.select.comments, children),
      subtasks: countOf(sel._count.select.subtasks, children),
    },
  });

  function makeTools(tx: any) {
    tx.taskDependency = tx.taskDependency ?? { findMany: jest.fn(async () => []) };
    const workspace = {
      resolveAuthorized: async () => WS,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS),
    } as any;
    return new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
  }
  const admin = baseUser({ role: UserRole.ADMIN });

  it('get_project lists and counts only same-workspace tasks, comments and documents', async () => {
    const findFirst = jest.fn(async (args: any) => ({
      id: 'p1',
      projectNumber: 'P-00001',
      title: 'Proj',
      metadata: null,
      tasks: children.filter((row) => inWs(args.include.tasks.where, row)),
      comments: children.filter((row) => inWs(args.include.comments.where, row)),
      _count: {
        tasks: countOf(args.include._count.select.tasks, children),
        comments: countOf(args.include._count.select.comments, children),
        documents: countOf(args.include._count.select.documents, children),
      },
    }));
    const out: any = await makeTools({ project: { findFirst } }).getProject(admin, {
      id: 'P-00001',
    });
    expect(out.tasks.map((t: any) => t.id)).toEqual(['child-local']);
    expect(out.comments.map((c: any) => c.id)).toEqual(['child-local']);
    expect(out._count).toEqual({ tasks: 1, comments: 1, documents: 1 });
  });

  it('get_task counts only same-workspace comments and subtasks', async () => {
    const findFirst = jest.fn(async (args: any) => taskRow('t1', WS, args.select));
    const out: any = await makeTools({ task: { findFirst } }).getTask(admin, { taskId: 't1' });
    expect(out.commentsCount).toBe(1);
    expect(out.subtasksCount).toBe(1);
  });

  it('list_project_tasks lists, counts and sub-counts only same-workspace tasks on every branch', async () => {
    const rows = [
      { id: 'task-local', workspaceId: WS },
      { id: 'task-foreign', workspaceId: OTHER },
    ];
    const findMany = jest.fn(async (args: any) =>
      rows
        .filter((row) => inWs(args.where, row))
        .map((row) => ({
          ...taskRow(row.id, row.workspaceId, args.select),
        })),
    );
    const count = jest.fn(async (args: any) => rows.filter((row) => inWs(args.where, row)).length);
    const tools = makeTools({
      project: { findFirst: jest.fn(async () => ({ id: 'p1', projectNumber: 'P-00001' })) },
      task: { findMany, count },
    });
    for (const status of [undefined, 'pending']) {
      const out: any = await tools.listProjectTasks(admin, { projectNumber: 'P-00001', status });
      expect(out.tasks.map((t: any) => t.id)).toEqual(['task-local']);
      expect(out.total).toBe(1);
      expect(out.tasks[0].commentsCount).toBe(1);
      expect(out.tasks[0].subtasksCount).toBe(1);
    }
  });

  it('list_task_subtasks sub-counts only same-workspace comments and subtasks', async () => {
    const tools = makeTools({
      task: {
        findFirst: jest.fn(async () => ({
          id: 'parent-1',
          title: 'Parent',
          status: 'IN_PROGRESS',
          project: { id: 'p1', projectNumber: 'P-00001', title: 'Proj' },
        })),
        findMany: jest.fn(async (args: any) => [taskRow('sub-1', WS, args.select)]),
      },
    });
    const out: any = await tools.listTaskSubtasks(admin, { taskId: 'parent-1' });
    expect(out.subtasks[0].commentsCount).toBe(1);
    expect(out.subtasks[0].subtasksCount).toBe(1);
  });
});

describe('ProjectOpsTools — PO-CDX30-C2 r4 R4-S2 returned to-one ends (task project, dependency endpoints) are in the workspace', () => {
  // Task.projectId and the dependency endpoints are id-only FKs. A local row
  // can point at a project or task in ANOTHER workspace; these doubles answer
  // like Prisma with RLS OFF, so only a where on the related row keeps it out.
  const WS = 'ws-r4s2';
  const OTHER = 'ws-r4s2-foreign';
  const end = (id: string, workspaceId: string) => ({
    id,
    title: id,
    status: TaskStatus.PENDING,
    priority: 'HIGH',
    projectId: 'p1',
    workspaceId,
  });
  // Local edges whose OTHER end is a foreign, open task.
  const edges = [
    {
      id: 'edge-in',
      workspaceId: WS,
      type: 'FINISH_TO_START',
      createdAt: new Date('2026-01-01'),
      successorId: 't1',
      predecessorId: 'pf',
      successor: end('t1', WS),
      predecessor: end('pf', OTHER),
    },
    {
      id: 'edge-out',
      workspaceId: WS,
      type: 'FINISH_TO_START',
      createdAt: new Date('2026-01-01'),
      successorId: 'sf',
      predecessorId: 't1',
      successor: end('sf', OTHER),
      predecessor: end('t1', WS),
    },
  ];
  const idMatch = (want: any, have: string) =>
    want === undefined || (typeof want === 'string' ? want === have : want.in.includes(have));
  const relMatch = (want: any, row: any) =>
    want?.workspaceId === undefined || row.workspaceId === want.workspaceId;
  const strip = ({ workspaceId: _ws, ...row }: any) => row;
  const depFindMany = jest.fn(async (args: any) =>
    edges
      .filter(
        (e) =>
          (args.where.workspaceId === undefined || e.workspaceId === args.where.workspaceId) &&
          (args.where.type === undefined || e.type === args.where.type) &&
          idMatch(args.where.successorId, e.successorId) &&
          idMatch(args.where.predecessorId, e.predecessorId) &&
          relMatch(args.where.predecessor, e.predecessor) &&
          relMatch(args.where.successor, e.successor),
      )
      .map((e: any) =>
        Object.fromEntries(
          Object.keys(args.select).map((k) => [
            k,
            k === 'predecessor' || k === 'successor' ? strip(e[k]) : e[k],
          ]),
        ),
      ),
  );

  function makeTools(tx: any) {
    tx.taskDependency = { findMany: depFindMany };
    const workspace = {
      resolveAuthorized: async () => WS,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS),
      hasManagementRole: jest.fn(async () => false),
    } as any;
    return new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
      undefined,
      undefined,
      undefined,
      undefined,
      { log: jest.fn(async () => null) } as any,
    );
  }
  const staff = baseUser({ id: 'staff-1', role: UserRole.STAFF });

  beforeEach(() => jest.clearAllMocks());

  it('update_task_status: a local edge to a FOREIGN open predecessor does not block completion', async () => {
    const update = jest.fn(async (args: any) => ({ id: 't1', projectId: 'p1', ...args.data }));
    const tools = makeTools({
      task: {
        findFirst: jest.fn(async () => ({
          id: 't1',
          workspaceId: WS,
          projectId: 'p1',
          status: TaskStatus.IN_PROGRESS,
        })),
        update,
      },
    });
    await tools.updateTaskStatus(staff, { taskId: 't1', status: TaskStatus.COMPLETED });
    expect(update).toHaveBeenCalled();
  });

  it('get_task: neither edge to a foreign task is returned, and the task is not blocked', async () => {
    const tools = makeTools({
      task: {
        findFirst: jest.fn(async () => ({
          ...end('t1', WS),
          parentTask: null,
          project: { id: 'p1' },
          _count: { comments: 0, subtasks: 0 },
        })),
      },
    });
    const out: any = await tools.getTask(staff, { taskId: 't1' });
    expect(out.dependencies).toEqual({ dependsOn: [], blocks: [] });
    expect(out.isBlocked).toBe(false);
    expect(JSON.stringify(out)).not.toMatch(/"(pf|sf)"/);
  });

  it('list_my_tasks: a local task on a FOREIGN project is neither listed nor counted; a foreign blocker does not block', async () => {
    const rows = [
      { ...end('t1', WS), project: { id: 'p1', workspaceId: WS } },
      { ...end('t-on-foreign-project', WS), project: { id: 'pX', workspaceId: OTHER } },
    ];
    const visible = (where: any) =>
      rows.filter(
        (row) =>
          row.workspaceId === where.workspaceId &&
          (where.AND ?? []).every((clause: any) => relMatch(clause.project, row.project)),
      );
    const tools = makeTools({
      task: {
        findMany: jest.fn(async (args: any) =>
          visible(args.where).map((row) => ({ ...strip(row), project: { id: row.project.id } })),
        ),
        count: jest.fn(async (args: any) => visible(args.where).length),
      },
    });
    const out: any = await tools.listMyTasks(staff, {});
    expect(out.tasks.map((t: any) => t.id)).toEqual(['t1']);
    expect(out.total).toBe(1);
    expect(out.tasks[0].isBlocked).toBe(false);
  });
});

describe('ProjectOpsTools — PO-CDX30-C2 r4 R4-S3 optional to-one links (project client org, task parent) stay in the workspace', () => {
  // Project.organizationId and Task.parentTaskId are id-only FKs. These
  // doubles return the related row whatever workspace it is in (Prisma with
  // RLS OFF); a foreign one must read as no relation, its id included.
  const WS = 'ws-r4s3';
  const OTHER = 'ws-r4s3-foreign';
  const FOREIGN_ORG = {
    id: 'org-foreign',
    name: 'Foreign client',
    type: 'CLIENT',
    workspaceId: OTHER,
  };
  const LOCAL_ORG = { id: 'org-local', name: 'Local client', type: 'CLIENT', workspaceId: WS };
  const pick = (row: any, select: any) =>
    row && Object.fromEntries(Object.keys(select).map((key) => [key, row[key]]));
  const projectRow = (org: any, args: any) => {
    const nested = args.include ?? args.select;
    return {
      id: 'p1',
      projectNumber: 'P-00001',
      title: 'Proj',
      metadata: null,
      organizationId: org.id,
      organization: pick(org, nested.organization.select),
    };
  };

  function makeTools(tx: any) {
    tx.taskDependency = { findMany: jest.fn(async () => []) };
    const workspace = {
      resolveAuthorized: async () => WS,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS),
    } as any;
    return new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
  }
  const admin = baseUser({ role: UserRole.ADMIN });

  it('get_project hides a foreign client org (name and organizationId); a local one stays', async () => {
    for (const [org, expected] of [
      [FOREIGN_ORG, null],
      [LOCAL_ORG, { id: 'org-local', name: 'Local client', type: 'CLIENT' }],
    ] as const) {
      const findFirst = jest.fn(async (args: any) => projectRow(org, args));
      const out: any = await makeTools({ project: { findFirst } }).getProject(admin, {
        id: 'P-00001',
      });
      expect(out.organization).toEqual(expected);
      expect(out.organizationId).toBe(expected ? 'org-local' : null);
      expect(JSON.stringify(out)).not.toContain(OTHER);
    }
  });

  it('list_my_projects, search_projects and update_project return no foreign client org', async () => {
    const findMany = jest.fn(async (args: any) => [projectRow(FOREIGN_ORG, args)]);
    const tools = makeTools({
      project: {
        findMany,
        findFirst: jest.fn(async () => ({ id: 'p1', assignedToId: null, metadata: null })),
        update: jest.fn(async (args: any) => projectRow(FOREIGN_ORG, args)),
      },
    });
    const listed: any = await tools.listMyProjects(admin, {});
    const found: any = await tools.searchProjects(admin, { query: 'client' });
    const updated: any = await tools.updateProject(admin, { id: 'P-00001', title: 'New' });
    for (const project of [listed.projects[0], found.projects[0], updated]) {
      expect(project.organization).toBeNull();
    }
    expect(JSON.stringify([listed, found, updated])).not.toContain('Foreign client');
    // The text search may only match a client org name inside the workspace.
    const searchWhere = JSON.stringify(findMany.mock.calls[1][0].where);
    expect(searchWhere).toContain(
      JSON.stringify({ name: { contains: 'client', mode: 'insensitive' }, workspaceId: WS }),
    );
  });

  it('get_task hides a foreign parent task (title and parentTaskId)', async () => {
    const findFirst = jest.fn(async (args: any) => ({
      id: 't1',
      title: 'Child',
      status: TaskStatus.PENDING,
      parentTaskId: 'parent-foreign',
      parentTask: pick(
        { id: 'parent-foreign', title: 'Foreign parent', status: 'PENDING', workspaceId: OTHER },
        args.select.parentTask.select,
      ),
      project: { id: 'p1' },
      _count: { comments: 0, subtasks: 0 },
    }));
    const out: any = await makeTools({ task: { findFirst } }).getTask(admin, { taskId: 't1' });
    expect(out.parentTask).toBeNull();
    expect(out.parentTaskId).toBeNull();
    expect(JSON.stringify(out)).not.toContain('parent-foreign');
  });
});

describe('ProjectOpsTools — PO-CDX30-C2-R2-W3 CLIENT org lookup carries the workspace', () => {
  // The CLIENT branch of resolveOrganizationId matched the caller's contact
  // row by userId + organizationId with NO workspace predicate: with RLS off
  // a contact row of ANOTHER workspace vouched for that workspace's org and
  // the prefix resolved to it. The contact lookup must carry the caller's
  // workspaceId, and a foreign match must resolve to not-found.
  const WS = 'ws-r2w3';
  const FOREIGN = '70c5847a-ffff-4fff-8fff-888888888888';
  const PREFIX = '70c5847a';

  it('get_organization fences the CLIENT contact lookup to the caller workspace; a foreign contact match is not-found', async () => {
    const contactFindFirst = jest.fn(async (args: any) =>
      args.where.workspaceId === WS ? null : { organizationId: FOREIGN },
    );
    const orgFindUnique = jest.fn(async () => ({ id: FOREIGN }));
    const workspace = {
      resolveAuthorized: async () => WS,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) =>
        fn(
          {
            $queryRaw: jest.fn(async () => [{ id: FOREIGN }]),
            contact: { findFirst: contactFindFirst },
            organization: { findUnique: orgFindUnique },
          },
          WS,
        ),
    } as any;
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
      undefined,
      undefined,
    );
    const client = baseUser({ role: UserRole.CLIENT });

    await expect(tools.getOrganization(client, { id: PREFIX })).rejects.toThrow(
      /Organization not found or no access/,
    );
    expect(contactFindFirst).toHaveBeenCalledWith({
      where: { userId: client.id, organizationId: { in: [FOREIGN] }, workspaceId: WS },
      select: { organizationId: true },
    });
    expect(orgFindUnique).not.toHaveBeenCalled();
  });
});

describe('ProjectOpsTools — PO-CDX30-C2-R2-W4 dependency edges carry the workspace', () => {
  // taskDependency lookups keyed only by task id (get_task dependsOn/blocks,
  // the completion-blocker reads, the cycle check) trusted the id alone: with
  // RLS off an edge of ANOTHER workspace was read (blockers, graph) or walked
  // (cycle check). Every taskDependency where must carry the caller's
  // workspaceId, and a foreign edge must be invisible.
  const WS = 'ws-r2w4';
  const TASK = '80c5847a-1111-4111-8111-999999999999';
  const FOREIGN_PRE = '80c5847a-2222-4222-8222-999999999999';

  const foreignEdge = {
    id: 'dep-foreign',
    type: 'FINISH_TO_START',
    createdAt: new Date(),
    predecessor: {
      id: FOREIGN_PRE,
      title: 'Foreign blocker',
      status: TaskStatus.PENDING,
      priority: 'MEDIUM',
      projectId: 'p-foreign',
    },
    successor: {
      id: TASK,
      title: 't',
      status: TaskStatus.PENDING,
      priority: 'MEDIUM',
      projectId: 'p',
    },
  };
  const edgesUnlessScoped = () =>
    jest.fn(async (args: any) => (args.where.workspaceId === WS ? [] : [foreignEdge]));

  function makeTools(tx: any) {
    const workspace = {
      resolveAuthorized: async () => WS,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS),
    } as any;
    return new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
      undefined,
      undefined,
    );
  }

  it('get_task dependency reads carry the workspace; a foreign edge is not returned', async () => {
    const depFindMany = edgesUnlessScoped();
    const task = {
      id: TASK,
      title: 't',
      description: null,
      type: 'TASK',
      status: TaskStatus.PENDING,
      priority: 'MEDIUM',
      dueDate: null,
      completedAt: null,
      parentTaskId: null,
      recurrenceRule: null,
      estimatedHours: null,
      metadata: null,
      billable: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      project: { id: 'p1', projectNumber: 'P-1', title: 'Proj', status: 'NEW', priority: 'MEDIUM' },
      createdBy: null,
      assignedTo: null,
      parentTask: null,
      _count: { comments: 0, subtasks: 0 },
    };
    const tools = makeTools({
      task: { findFirst: jest.fn(async () => task) },
      taskDependency: { findMany: depFindMany },
    });
    const staff = baseUser({ role: UserRole.STAFF });

    const result: any = await tools.getTask(staff, { taskId: TASK });
    expect(result.dependencies.dependsOn).toEqual([]);
    expect(result.dependencies.blocks).toEqual([]);
    expect(depFindMany).toHaveBeenCalledTimes(2);
    for (const call of depFindMany.mock.calls as any[][]) {
      expect(call[0].where.workspaceId).toBe(WS);
    }
  });

  it('update_task_status blocker read carries the workspace; a foreign blocker does not block the completion', async () => {
    const depFindMany = edgesUnlessScoped();
    const taskUpdate = jest.fn(async () => ({
      id: TASK,
      projectId: 'p1',
      title: 't',
      status: TaskStatus.COMPLETED,
      completedAt: new Date(),
    }));
    const tools = makeTools({
      task: {
        findFirst: jest.fn(async () => ({ id: TASK, projectId: 'p1', status: TaskStatus.PENDING })),
        update: taskUpdate,
      },
      taskDependency: { findMany: depFindMany },
    });
    const staff = baseUser({ role: UserRole.STAFF });

    await expect(
      tools.updateTaskStatus(staff, { taskId: TASK, status: 'COMPLETED' }),
    ).resolves.toBeTruthy();
    expect(depFindMany).toHaveBeenCalled();
    expect((depFindMany.mock.calls[0] as any[])[0].where.workspaceId).toBe(WS);
    expect(taskUpdate).toHaveBeenCalled();
  });

  it('add_task_dependency cycle check carries the workspace', async () => {
    const depFindMany = jest.fn(async () => []);
    const depCreate = jest.fn(async (args: any) => ({ id: 'dep-1', ...args.data }));
    const tools = makeTools({
      task: {
        findFirst: jest.fn(async (args: any) => ({
          id: args.where.id,
          workspaceId: WS,
        })),
      },
      taskDependency: { findMany: depFindMany, create: depCreate },
    });
    const staff = baseUser({ role: UserRole.STAFF });

    await tools.addTaskDependency(staff, { taskId: TASK, dependsOnTaskId: FOREIGN_PRE });
    expect(depCreate).toHaveBeenCalled();
    expect(depFindMany).toHaveBeenCalled();
    expect((depFindMany.mock.calls[0] as any[])[0].where.workspaceId).toBe(WS);
  });
});

describe('ProjectOpsTools — PO-CDX30-C2-R2-W5 task parent by raw id is workspace-checked', () => {
  // create_task validated the parent with findUnique({ id }) and the
  // update_task cross-project move read the stored parent by raw id — no
  // workspace, no visibility. With RLS off a parent task of ANOTHER
  // workspace was accepted (create) or kept across a move (update). The
  // parent must live in the caller's workspace and be visible to them.
  const WS = 'ws-r2w5';
  const PARENT = '90c5847a-1111-4111-8111-aaaaaaaaaaaa';
  const TASK = '90c5847a-2222-4222-8222-bbbbbbbbbbbb';

  function makeTools(tx: any) {
    const workspace = {
      resolveAuthorized: async () => WS,
      runForUser: async (_u: User, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS),
    } as any;
    return new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
      undefined,
      undefined,
    );
  }

  it('create_task requires the parent in the caller workspace and visible; a foreign parent is not-found and nothing is created', async () => {
    const parentFindFirst = jest.fn(async (args: any) =>
      args.where.workspaceId === WS ? null : { id: PARENT, projectId: 'p1' },
    );
    const taskCreate = jest.fn();
    const tools = makeTools({
      project: { findFirst: jest.fn(async () => ({ id: 'p1', projectNumber: 'P-00001' })) },
      task: {
        findFirst: parentFindFirst,
        findUnique: jest.fn(async () => ({ id: PARENT, projectId: 'p1' })),
      },
      taskComment: {},
    });
    const staff = baseUser({ role: UserRole.STAFF });

    await expect(
      tools.createTask(staff, { projectId: 'p1', title: 'child', parentTaskId: PARENT }),
    ).rejects.toThrow(/Parent task with ID .* not found/);
    const parentCall: any = (parentFindFirst.mock.calls as any[][]).find(
      (c: any[]) => c[0].where.id === PARENT,
    );
    expect(parentCall).toBeDefined();
    expect(parentCall[0].where.workspaceId).toBe(WS);
    expect(parentCall[0].where.project).toBeDefined();
    expect(taskCreate).not.toHaveBeenCalled();
  });

  it('update_task cross-project move re-checks the stored parent in the caller workspace; a foreign parent is dropped, never trusted', async () => {
    const taskFindFirst = jest.fn(async (args: any) => {
      if (args.where.id === TASK) {
        return {
          id: TASK,
          projectId: 'p1',
          status: TaskStatus.PENDING,
          metadata: null,
          fixedAmount: null,
          invoicedAt: null,
          assignedToId: null,
          parentTaskId: PARENT,
        };
      }
      // stored parent lookup: only visible when the query is workspace-scoped
      return args.where.workspaceId === WS ? null : { projectId: 'p2' };
    });
    const taskUpdate = jest.fn(async () => ({
      id: TASK,
      projectId: 'p2',
      title: 't',
      status: TaskStatus.PENDING,
      priority: 'MEDIUM',
      dueDate: null,
      recurrenceRule: null,
      estimatedHours: null,
      fixedAmount: null,
      invoicedAt: null,
      metadata: null,
      project: { id: 'p2', projectNumber: 'P-00002', title: 'Target' },
      assignedTo: null,
    }));
    const tools = makeTools({
      project: { findFirst: jest.fn(async () => ({ id: 'p2' })) },
      task: { findFirst: taskFindFirst, update: taskUpdate },
    });
    const staff = baseUser({ role: UserRole.STAFF });

    await tools.updateTask(staff, { taskId: TASK, projectId: 'p2' });
    const parentCall: any = (taskFindFirst.mock.calls as any[][]).find(
      (c: any[]) => c[0].where.id === PARENT,
    );
    expect(parentCall).toBeDefined();
    expect(parentCall[0].where.workspaceId).toBe(WS);
    expect(parentCall[0].where.project).toBeDefined();
    // The foreign parent must be dropped from the moved child.
    expect((taskUpdate.mock.calls[0] as any[])[0].data.parentTaskId).toBeNull();
  });
});

describe('PO-CDX30-B-R2-K2: update_task response never leaks a raw claim token', () => {
  function makeClaimedTaskTools() {
    const tx = {
      project: { findFirst: jest.fn(async () => null) },
      task: {
        findFirst: jest.fn(async () => ({
          id: 't1',
          projectId: 'p1',
          status: TaskStatus.IN_PROGRESS,
          metadata: null,
          fixedAmount: null,
          invoicedAt: new Date(1),
          assignedToId: null,
          parentTaskId: null,
        })),
        update: jest.fn(async () => ({
          id: 't1',
          projectId: 'p1',
          title: 'x',
          status: TaskStatus.IN_PROGRESS,
          priority: 'HIGH',
          dueDate: null,
          recurrenceRule: null,
          estimatedHours: null,
          fixedAmount: null,
          invoicedAt: new Date(1),
          metadata: null,
          invoiceExternalRef: 'claim:abc',
          project: { id: 'p1', projectNumber: 'P-00001', title: 'P' },
          assignedTo: null,
        })),
      },
      taskDependency: { findMany: jest.fn(async () => []) },
      user: { findUnique: jest.fn(async () => null) },
    };
    const workspace: any = {
      resolveAuthorized: async () => 'ws-1',
      runForUser: async (_u: User, fn: (t: any) => Promise<any>) => fn(tx),
    };
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} },
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    return { tools };
  }

  it('nulls invoiceExternalRef when the updated task row carries a claim token', async () => {
    const { tools } = makeClaimedTaskTools();
    const out: any = await tools.updateTask(baseUser({ role: UserRole.STAFF }), {
      taskId: 't1',
      title: 'x',
    });
    expect(out.invoiceExternalRef).toBeNull();
    expect(out.invoicedAt).toBeTruthy();
  });
});
