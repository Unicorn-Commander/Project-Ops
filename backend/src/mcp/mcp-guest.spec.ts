/**
 * A workspace GUEST on the MCP surface (task ed38db55).
 *
 *  - the dispatch gate allows only the guest tool allow-list (default deny),
 *    lets a guest reach the write tools without the MEMBER floor, and redacts
 *    what a guest receives;
 *  - the tools give a guest the `project_members` clause instead of their own
 *    visibility filter, on every read, and refuse a write outside it.
 */
const registered = new Map<string, (args: any) => Promise<any> | any>();

import { Logger } from '@nestjs/common';
import { ProjectRole, TaskStatus, UserRole, WorkspaceRole } from '@prisma/client';
import { setMcpToolRegistration } from '../test-compat/mcp';
import { McpService } from './mcp.service';
import { buildVisibilityFilter, ProjectOpsTools } from './mcp.tools';
import { GUEST_MCP_READ_TOOLS, GUEST_MCP_WRITE_TOOLS, guestMcpToolAllowed } from './guest-tools';
import { ProjectCaller } from '../common/workspace/project-visibility';
import { resetMcpMetricsForTests } from './mcp.metrics';

setMcpToolRegistration((name, _schema, handler) => {
  registered.set(name, handler);
});

const WS = 'ws-1';
const GUEST_KEY = 'kc-guest';
const MEMBERS_CLAUSE = { members: { some: { userKey: GUEST_KEY } } };

const userWith = (role: UserRole) =>
  ({ id: 'u-guest', email: 'guest@fixture.example', role, keycloakId: GUEST_KEY }) as any;
const callerWith = (
  workspaceRole: WorkspaceRole | null,
  role: UserRole = UserRole.STAFF,
): ProjectCaller => ({
  id: 'u-guest',
  role,
  userKey: GUEST_KEY,
  workspaceRole,
  workspaceActive: true,
});

const payload = (result: any) => JSON.parse(result.content[0].text);

describe('McpService gate for a workspace GUEST', () => {
  function makeService(caller: ProjectCaller) {
    const noop = {} as any;
    const workspace = {
      resolve: () => WS,
      resolveAuthorized: jest.fn(async () => WS),
      projectCaller: jest.fn(async () => caller),
      // What the real service does for a guest: the MEMBER floor refuses them.
      assertCanWrite: jest.fn(async () => {
        if (caller.workspaceRole === WorkspaceRole.GUEST) throw new Error('MEMBER required');
      }),
      assertCanWriteProjectScoped: jest.fn(async () => undefined),
    } as any;
    const svc = new McpService(
      noop,
      noop,
      noop,
      workspace,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      noop,
      { nextProjectNumber: async () => 'P-00001' } as any,
    );
    (svc as any).logger = new Logger('test');
    return { svc, workspace };
  }

  const previousTimeTracking = process.env.TIME_TRACKING_ENABLED;
  beforeEach(() => {
    registered.clear();
    resetMcpMetricsForTests();
    process.env.TIME_TRACKING_ENABLED = 'true';
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (previousTimeTracking === undefined) delete process.env.TIME_TRACKING_ENABLED;
    else process.env.TIME_TRACKING_ENABLED = previousTimeTracking;
  });

  it('every allow-listed tool is a registered tool (no typo can open or close one)', async () => {
    const { svc } = makeService(callerWith(WorkspaceRole.GUEST));
    await svc.createServerForUser(userWith(UserRole.STAFF), null, null, null);
    for (const name of [...GUEST_MCP_READ_TOOLS, ...GUEST_MCP_WRITE_TOOLS]) {
      expect(registered.has(name)).toBe(true);
    }
  });

  it('refuses EVERY tool that is not on the allow-list, before the tool body runs', async () => {
    const { svc } = makeService(callerWith(WorkspaceRole.GUEST, UserRole.ADMIN));
    await svc.createServerForUser(userWith(UserRole.ADMIN), null, null, null);
    const denied = [...registered.keys()].filter((name) => !guestMcpToolAllowed(name));
    // The deny list of the design, by name, so a rename cannot hide one.
    for (const name of [
      'list_members',
      'invite_member',
      'update_member_role',
      'remove_member',
      'list_organizations',
      'get_organization',
      'get_portfolio_report',
      'get_profitability_report',
      'get_throughput_report',
      'get_team_capacity',
      'get_my_capacity',
      'get_utilization',
      'list_time_entries',
      'create_billable_draft',
      'issue_invoice',
      'update_billing_fields',
      'list_automations',
      'create_automation',
      'list_custom_fields',
      'create_custom_field',
      'create_project',
      'clone_project',
      'update_project',
      'archive_project',
      'list_triage_proposals',
      'rule_triage_proposals',
      'get_recent_activity',
      'delete_task',
      'add_task_dependency',
      'upload_document',
      'delete_document',
    ]) {
      expect(denied).toContain(name);
    }
    for (const name of denied) {
      const result = await registered.get(name)!({});
      expect(result.isError).toBe(true);
      expect(payload(result)).toMatchObject({ error: 'guest_tool_denied', tool: name });
    }
  });

  it('runs an allow-listed read tool and strips addresses and money from the result', async () => {
    jest.spyOn(ProjectOpsTools.prototype, 'listMyProjects').mockResolvedValue({
      projects: [
        {
          id: 'p1',
          title: 'Fictional project',
          clientName: 'Fictional client',
          billingAmount: '1000.00',
          assignedTo: { id: 'u2', firstName: 'Fixture', lastName: 'Lead', email: 'lead@x.example' },
        },
      ],
      count: 1,
    } as any);
    const { svc } = makeService(callerWith(WorkspaceRole.GUEST));
    await svc.createServerForUser(userWith(UserRole.STAFF), null, null, null);
    const result = await registered.get('list_my_projects')!({});
    expect(result.isError).toBeUndefined();
    expect(payload(result)).toEqual({
      projects: [
        {
          id: 'p1',
          title: 'Fictional project',
          clientName: 'Fictional client',
          assignedTo: { id: 'u2', firstName: 'Fixture', lastName: 'Lead' },
        },
      ],
      count: 1,
    });
  });

  it('lets a guest reach an allow-listed write tool through the project-scoped floor', async () => {
    const createTask = jest
      .spyOn(ProjectOpsTools.prototype, 'createTask')
      .mockResolvedValue({ task: { id: 't1' } } as any);
    const { svc, workspace } = makeService(callerWith(WorkspaceRole.GUEST));
    await svc.createServerForUser(userWith(UserRole.STAFF), null, null, null);
    const result = await registered.get('create_task')!({ projectId: 'p1', title: 'x' });
    expect(result.isError).toBeUndefined();
    expect(createTask).toHaveBeenCalled();
    expect(workspace.assertCanWriteProjectScoped).toHaveBeenCalled();
    expect(workspace.assertCanWrite).not.toHaveBeenCalled();
  });

  it('re-reads the caller on every call, so a demotion to GUEST applies to the next call', async () => {
    jest.spyOn(ProjectOpsTools.prototype, 'listMembers').mockResolvedValue({ members: [] } as any);
    const { svc, workspace } = makeService(callerWith(WorkspaceRole.MEMBER));
    await svc.createServerForUser(userWith(UserRole.STAFF), null, null, null);
    expect((await registered.get('list_members')!({})).isError).toBeUndefined();
    workspace.projectCaller.mockResolvedValue(callerWith(WorkspaceRole.GUEST));
    expect(payload(await registered.get('list_members')!({}))).toMatchObject({
      error: 'guest_tool_denied',
    });
    expect(workspace.projectCaller).toHaveBeenCalledTimes(2);
  });

  it.each([WorkspaceRole.OWNER, WorkspaceRole.MEMBER, WorkspaceRole.VIEWER, null])(
    'changes nothing for workspace role %s: every tool passes the gate, unredacted, on the MEMBER floor',
    async (workspaceRole) => {
      const listMembers = jest
        .spyOn(ProjectOpsTools.prototype, 'listMembers')
        .mockResolvedValue({ members: [{ email: 'kept@fixture.example' }] } as any);
      jest.spyOn(ProjectOpsTools.prototype, 'createTask').mockResolvedValue({ ok: true } as any);
      const { svc, workspace } = makeService(callerWith(workspaceRole));
      await svc.createServerForUser(userWith(UserRole.STAFF), null, null, null);
      expect(payload(await registered.get('list_members')!({}))).toEqual({
        members: [{ email: 'kept@fixture.example' }],
      });
      expect(listMembers).toHaveBeenCalled();
      await registered.get('create_task')!({ projectId: 'p1', title: 'x' });
      expect(workspace.assertCanWrite).toHaveBeenCalled();
      expect(workspace.assertCanWriteProjectScoped).not.toHaveBeenCalled();
    },
  );
});

describe('ProjectOpsTools visibility for a workspace GUEST', () => {
  function makeTools(caller: ProjectCaller | undefined, rows: { projectRole?: ProjectRole } = {}) {
    const calls: Record<string, any[]> = {};
    const record = (name: string, result: any) => async (args: any) => {
      (calls[name] ??= []).push(args);
      return typeof result === 'function' ? result(args) : result;
    };
    const tx = {
      project: {
        findMany: jest.fn(record('project.findMany', [])),
        findFirst: jest.fn(record('project.findFirst', { id: 'p1', projectNumber: 'P-1' })),
      },
      task: {
        findMany: jest.fn(record('task.findMany', [])),
        count: jest.fn(async () => 0),
        findFirst: jest.fn(record('task.findFirst', { id: 't1', projectId: 'p1' })),
        create: jest.fn(async () => ({ id: 't-new', projectId: 'p1' })),
      },
      document: { findMany: jest.fn(record('document.findMany', [])) },
      taskDependency: { findMany: jest.fn(async () => []) },
      taskComment: { create: jest.fn(async () => ({ id: 'c1', taskId: 't1' })) },
      projectMember: {
        findUnique: jest.fn(async () => (rows.projectRole ? { role: rows.projectRole } : null)),
      },
      user: { findUnique: jest.fn(async () => null) },
    };
    const workspace: any = {
      resolveAuthorized: async () => WS,
      runForUser: async (_u: any, fn: (t: any, ws: string) => Promise<any>) => fn(tx, WS),
    };
    if (caller) workspace.projectCaller = jest.fn(async () => caller);
    const tools = new ProjectOpsTools(
      {} as any,
      {} as any,
      { log: () => {}, warn: () => {} } as any,
      { nextProjectNumber: async () => 'P-00001' } as any,
      undefined,
      undefined,
      null,
      workspace,
    );
    return { tools, tx, calls, workspace };
  }

  it.each([UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF])(
    'a guest with global role %s lists only projects that hold a row for them',
    async (role) => {
      const { tools, calls } = makeTools(callerWith(WorkspaceRole.GUEST, role));
      await tools.listMyProjects(userWith(role), {});
      expect(calls['project.findMany'][0].where).toEqual({ ...MEMBERS_CLAUSE, workspaceId: WS });
    },
  );

  it('a guest search is ANDed with the project_members clause, never the legacy filter', async () => {
    const { tools, calls } = makeTools(callerWith(WorkspaceRole.GUEST, UserRole.ADMIN));
    await tools.searchProjects(userWith(UserRole.ADMIN), { query: 'fictional' });
    expect(calls['project.findMany'][0].where.AND[0]).toEqual({
      ...MEMBERS_CLAUSE,
      workspaceId: WS,
    });
  });

  it('a guest sees only their own assignments on their projects', async () => {
    const { tools, calls } = makeTools(callerWith(WorkspaceRole.GUEST));
    await tools.listMyTasks(userWith(UserRole.STAFF), {});
    // PO-MCP-LIST-1: no explicit status → closed states are excluded.
    expect(calls['task.findMany'][0].where).toEqual({
      assignedToId: 'u-guest',
      // PO-CDX30-C2 r4 R4-1: the global assignee id is fenced to the workspace.
      workspaceId: WS,
      status: { notIn: [TaskStatus.COMPLETED, TaskStatus.CANCELLED] },
      project: MEMBERS_CLAUSE,
      // R4-S2: the returned project must be in the workspace too.
      AND: [{ project: { workspaceId: WS } }],
    });
  });

  it('a guest reads a task only through a project that holds a row for them', async () => {
    const { tools, calls } = makeTools(callerWith(WorkspaceRole.GUEST, UserRole.MANAGER));
    await tools.listTaskSubtasks(userWith(UserRole.MANAGER), {
      taskId: '11111111-1111-4111-8111-111111111111',
    });
    expect(calls['task.findFirst'][0].where.project).toEqual({
      ...MEMBERS_CLAUSE,
      workspaceId: WS,
    });
  });

  it('a guest contributor may add a task on their project; a viewer and a stranger may not', async () => {
    const guest = userWith(UserRole.STAFF);
    const args = { projectId: '11111111-1111-4111-8111-111111111111', title: 'Fictional task' };

    const contributor = makeTools(callerWith(WorkspaceRole.GUEST), {
      projectRole: ProjectRole.PROJECT_CONTRIBUTOR,
    });
    await contributor.tools.createTask(guest, args);
    expect(contributor.calls['project.findFirst'][0].where).toMatchObject(MEMBERS_CLAUSE);
    expect(contributor.tx.task.create).toHaveBeenCalled();

    const viewer = makeTools(callerWith(WorkspaceRole.GUEST), {
      projectRole: ProjectRole.PROJECT_VIEWER,
    });
    await expect(viewer.tools.createTask(guest, args)).rejects.toThrow(/read-only/);
    expect(viewer.tx.task.create).not.toHaveBeenCalled();

    const stranger = makeTools(callerWith(WorkspaceRole.GUEST));
    await expect(stranger.tools.createTask(guest, args)).rejects.toThrow(/not found/i);
    expect(stranger.tx.task.create).not.toHaveBeenCalled();
  });

  it('a guest cannot set money on a task or move it', async () => {
    const guest = userWith(UserRole.STAFF);
    const { tools } = makeTools(callerWith(WorkspaceRole.GUEST), {
      projectRole: ProjectRole.PROJECT_MANAGER,
    });
    await expect(
      tools.createTask(guest, {
        projectId: '11111111-1111-4111-8111-111111111111',
        title: 'Fictional task',
        fixedAmount: 500,
      }),
    ).rejects.toThrow(/fixedAmount/);
    await expect(
      tools.updateTask(guest, {
        taskId: '11111111-1111-4111-8111-111111111111',
        projectId: '22222222-2222-4222-8222-222222222222',
      } as any),
    ).rejects.toThrow(/move a task/);
  });

  describe('everyone else keeps the tools own filter', () => {
    it('a plain member gets the legacy filter plus their project_members projects', async () => {
      const staff = userWith(UserRole.STAFF);
      const { tools, calls } = makeTools(callerWith(WorkspaceRole.MEMBER));
      await tools.listMyProjects(staff, {});
      expect(calls['project.findMany'][0].where).toEqual({
        OR: [buildVisibilityFilter(staff), MEMBERS_CLAUSE],
        workspaceId: WS,
      });
    });

    it.each([WorkspaceRole.VIEWER, WorkspaceRole.MANAGER, WorkspaceRole.OWNER])(
      'a STAFF caller with workspace role %s is not widened on MCP',
      async (workspaceRole) => {
        const staff = userWith(UserRole.STAFF);
        const { tools, calls } = makeTools(callerWith(workspaceRole));
        await tools.listMyProjects(staff, {});
        expect(calls['project.findMany'][0].where).toEqual({
          OR: [buildVisibilityFilter(staff), MEMBERS_CLAUSE],
          workspaceId: WS,
        });
      },
    );

    it.each([UserRole.ADMIN, UserRole.MANAGER])(
      'a global %s still gets every project of the active workspace',
      async (role) => {
        const { tools, calls } = makeTools(callerWith(WorkspaceRole.MEMBER, role));
        await tools.listMyProjects(userWith(role), {});
        expect(calls['project.findMany'][0].where).toEqual({ workspaceId: WS });
        await tools.listMyTasks(userWith(role), {});
        // PO-MCP-LIST-1: no explicit status → closed states are excluded.
        expect(calls['task.findMany'][0].where).toEqual({
          assignedToId: 'u-guest',
          workspaceId: WS,
          status: { notIn: [TaskStatus.COMPLETED, TaskStatus.CANCELLED] },
          AND: [{ project: { workspaceId: WS } }],
        });
      },
    );

    it('a unit-test double without the membership lookup keeps the legacy filter unchanged', async () => {
      const staff = userWith(UserRole.STAFF);
      const { tools, calls } = makeTools(undefined);
      await tools.listMyProjects(staff, {});
      expect(calls['project.findMany'][0].where).toEqual({
        ...buildVisibilityFilter(staff),
        workspaceId: WS,
      });
    });
  });
});
