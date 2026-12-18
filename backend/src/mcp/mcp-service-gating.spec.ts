/**
 * MCP tool RBAC + workspace gating (security-path coverage).
 *
 * McpService.createServerForUser wraps every registered tool with a gate that:
 *   - fails closed on a PAT scope the token wasn't granted (scope_denied),
 *   - fails closed when a workspace-bound PAT's resolved workspace drifts from
 *     its bound workspace (workspace_denied) — a PAT for W1 can never act on W2,
 *   - lets a JWT-auth'd caller (no granted-scope set, no PAT workspace) through
 *     so the per-tool RBAC inside ProjectOpsTools is the only gate,
 *   - fails closed on a tool name with no scope mapping (never fail-open).
 *
 * We stub the MCP SDK's McpServer so `registerTool` records the GATED handler,
 * then invoke those handlers directly to assert the gate's behavior. The tool
 * bodies themselves are stubbed (ProjectOpsTools methods are not exercised) —
 * this test pins the GATE, which the rest of the suite did not cover.
 */

const registered = new Map<string, (args: any) => Promise<any> | any>();
const registeredSchemas = new Map<string, any>();

import { Logger } from '@nestjs/common';
import { ProjectsService } from '../projects/projects.service';
import { PaymentStatus, UserRole, WorkspaceRole } from '@prisma/client';
import { z } from 'zod';
import { setMcpToolRegistration } from '../test-compat/mcp';
import { McpService } from './mcp.service';
import { ProjectOpsTools } from './mcp.tools';
import { getMcpMetricsSnapshot, resetMcpMetricsForTests } from './mcp.metrics';
import { ToolError } from './tool-error';

setMcpToolRegistration((name, schema, handler) => {
  registered.set(name, handler);
  registeredSchemas.set(name, schema);
});

/** Minimal user; the gate only reads identity for workspace resolution. */
const adminUser = () =>
  ({ id: 'u-admin', email: 'admin@example.com', role: UserRole.ADMIN, keycloakId: null }) as any;

/**
 * Build an McpService with stubbed collaborators. ProjectOpsTools is constructed
 * with these stubs but its methods are not invoked by the gate tests (the gate
 * runs BEFORE the tool body); a denied call returns before touching them.
 */
function makeService(
  resolvedWorkspace: string,
  overrides: { workspace?: object; projects?: ProjectsService } = {},
): McpService {
  const noop = {} as any;
  const workspace = {
    // resolve() is what the workspace-drift gate consults.
    resolve: () => resolvedWorkspace,
    resolveAuthorized: async () => resolvedWorkspace,
    assertCanWrite: async () => undefined,
    ...overrides.workspace,
  } as any;
  const svc = new McpService(
    noop,
    // prisma
    noop,
    // minio
    noop,
    // triage
    workspace,
    // workspaceContext
    noop,
    // timer
    noop,
    // timeEntry
    noop,
    // timesheet
    noop,
    // reports
    noop,
    // rollup
    noop,
    // events (EventEmitter2) — gate tests deny before the tool body
    noop,
    // reporting (Wave 2)
    noop,
    // capacity (Wave 2)
    noop,
    // automations (Wave 2)
    noop,
    // customFields (Wave 2)
    noop,
    // approvals (Wave 2)
    noop,
    overrides.projects ?? ({ nextProjectNumber: async () => 'P-00001' } as any),
    // workspaceAdmin (member mgmt) — gate denies before the tool body
  );
  // Silence the service logger.
  (svc as any).logger = new Logger('test');
  return svc;
}

/** Parse the JSON text payload an MCP tool result wraps. */
function payload(result: any): any {
  return JSON.parse(result.content[0].text);
}

describe('McpService tool gating (RBAC + workspace)', () => {
  beforeEach(() => {
    registered.clear();
    registeredSchemas.clear();
    resetMcpMetricsForTests();
  });

  it.each(['create_project', 'update_project'])(
    'requires write:billing for links on %s',
    async (name) => {
      await makeService('ws-1').createServerForUser(adminUser(), ['write:projects'], null, null);
      const result = await registered.get(name)!({ contactOpsContactId: null });
      expect(payload(result)).toMatchObject({
        error: 'scope_denied',
        required_scope: 'write:billing',
      });
    },
  );

  it('checks scoped billing calls against membership of the addressed workspace', async () => {
    const user = { ...adminUser(), role: UserRole.STAFF };
    const project = {
      findFirst: jest.fn().mockResolvedValue({ id: 'p1' }),
      update: jest.fn().mockResolvedValue({ id: 'p1' }),
    };
    const audit = { log: jest.fn() };
    const workspace = {
      resolveAuthorized: async (_user: unknown, id: string) => id,
      projectCaller: async (_user: unknown, id: string) => ({
        ...user,
        userKey: user.id,
        workspaceActive: true,
        workspaceRole: id === 'managed' ? WorkspaceRole.MANAGER : WorkspaceRole.MEMBER,
      }),
      runForUser: async (_user: unknown, fn: (tx: unknown) => unknown) => fn({ project }),
    };
    const projects = new ProjectsService({} as any, audit as any, workspace as any, {} as any);
    const svc = makeService('default', { workspace, projects });
    async function call(id: string, scopes: string[]) {
      await svc.createServerForUser(user, scopes, null, null, null, id);
      return registered.get('update_billing_fields')!({ id: 'p1', paymentStatus: 'PAID' });
    }
    expect(payload(await call('managed', ['write:projects']))).toMatchObject({
      error: 'scope_denied',
      required_scope: 'write:billing',
    });
    await expect(call('ordinary', ['write:billing'])).rejects.toThrow(/ADMIN or MANAGER/);
    expect(project.findFirst).not.toHaveBeenCalled();
    expect(payload(await call('managed', ['write:billing']))).toMatchObject({ id: 'p1' });
    expect(project.update).toHaveBeenCalledTimes(1);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'managed', projectId: 'p1' }),
      { project },
    );
  });

  it('registers the clone and open project tasks tools in the complete surface', async () => {
    const previous = process.env.TIME_TRACKING_ENABLED;
    process.env.TIME_TRACKING_ENABLED = 'true';
    try {
      const svc = makeService('ws-1');
      await svc.createServerForUser(adminUser(), null, null, null);
      expect(registered.size).toBe(69);
      expect(registered.has('clone_project')).toBe(true);
      expect(registered.has('get_project_open_tasks')).toBe(true);
      const schema = z.object(registeredSchemas.get('clone_project').inputSchema);
      expect(
        schema.safeParse({
          projectId: 'fictional-roadmap',
          targetWorkspaceId: 'workspace-b',
          dueDateMode: 'shift',
          startDate: '2026-11-16',
        }).success,
      ).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.TIME_TRACKING_ENABLED;
      else process.env.TIME_TRACKING_ENABLED = previous;
    }
  });

  it('records denied metrics when PAT scope gate refuses a tool', async () => {
    const svc = makeService('ws-1');
    await svc.createServerForUser(adminUser(), ['read:projects'], 'tok', null);
    const create = registered.get('create_project')!;
    await create({ title: 't', clientName: 'c' });
    const snap = getMcpMetricsSnapshot();
    const row = snap.tools.find((t) => t.tool === 'create_project');
    expect(row?.denied).toBe(1);
    expect(snap.totals.denied).toBeGreaterThanOrEqual(1);
  });

  it('search_projects schema accepts an id-only lookup and still rejects a bad id', async () => {
    const svc = makeService('ws-1');
    await svc.createServerForUser(adminUser(), null, null, null);
    const schema = z.object(registeredSchemas.get('search_projects').inputSchema);
    expect(
      schema.safeParse({ customerOpsCustomerId: '550e8400-e29b-41d4-a716-446655440000' }).success,
    ).toBe(true);
    expect(
      schema.safeParse({ contactOpsContactId: '6ba7b810-9dad-41d1-80b4-00c04fd430c8', limit: 5 })
        .success,
    ).toBe(true);
    expect(schema.safeParse({ query: 'corporal' }).success).toBe(true);
    expect(schema.safeParse({ customerOpsCustomerId: 'not-a-uuid' }).success).toBe(false);
  });

  it('F92-16: create_automation caps conditions and actions at 50 entries', async () => {
    const svc = makeService('ws-1');
    await svc.createServerForUser(adminUser(), null, null, null);
    const schema = z.object(registeredSchemas.get('create_automation').inputSchema);
    const conds = Array.from({ length: 51 }, (_, i) => ({ field: 'status', op: 'eq', value: i }));
    const acts = Array.from({ length: 51 }, (_, i) => ({ type: 'notify', n: i }));
    expect(
      schema.safeParse({
        name: 'n',
        trigger: 'TASK_CREATED',
        conditions: conds,
        actions: [acts[0]],
      }).success,
    ).toBe(false);
    expect(schema.safeParse({ name: 'n', trigger: 'TASK_CREATED', actions: acts }).success).toBe(
      false,
    );
    expect(
      schema.safeParse({
        name: 'n',
        trigger: 'TASK_CREATED',
        conditions: conds.slice(0, 50),
        actions: acts.slice(0, 50),
      }).success,
    ).toBe(true);
  });

  it('validates every registered task enum input and keeps lowercase values working', async () => {
    const svc = makeService('ws-1');
    await svc.createServerForUser(adminUser(), null, null, null);
    const schemaFor = (name: string) => z.object(registeredSchemas.get(name).inputSchema);
    const expectInvalid = (name: string, input: Record<string, unknown>, validValue: string) => {
      const invalid = schemaFor(name).safeParse(input);
      expect(invalid.success).toBe(false);
      expect(JSON.stringify(invalid.error)).toContain(validValue);
      expect(JSON.stringify(invalid.error)).not.toMatch(/prisma|invocation/i);
    };

    expectInvalid('create_task', { title: 't', type: 'BUG' }, 'TASK');
    expectInvalid('update_task', { taskId: 'task-1', priority: 'CRITICAL' }, 'URGENT');
    expectInvalid('list_my_tasks', { status: 'ACTIVE' }, 'PENDING');
    expectInvalid('list_project_tasks', { projectId: 'project-1', status: 'ACTIVE' }, 'COMPLETED');
    expectInvalid('update_task_status', { taskId: 'task-1', status: 'ACTIVE' }, 'CANCELLED');

    const create = schemaFor('create_task').safeParse({
      title: 't',
      type: 'review',
      priority: 'high',
    });
    expect(create.success).toBe(true);
    if (!create.success) throw create.error;
    expect(create.data.type).toBe('REVIEW');
    expect(create.data.priority).toBe('HIGH');

    const projectTasks = schemaFor('list_project_tasks').safeParse({
      projectId: 'project-1',
      status: 'in_progress',
      priority: 'urgent',
    });
    expect(projectTasks.success).toBe(true);
    if (!projectTasks.success) throw projectTasks.error;
    expect(projectTasks.data.status).toBe('IN_PROGRESS');
    expect(projectTasks.data.priority).toBe('URGENT');

    const myTasks = schemaFor('list_my_tasks').safeParse({ limit: 100, offset: 100 });
    expect(myTasks.success).toBe(true);
    expect(schemaFor('list_my_tasks').safeParse({ offset: -1 }).success).toBe(false);
    expect(registeredSchemas.get('list_my_tasks').description).toContain('offset += count');
    expect(registeredSchemas.get('list_project_tasks').description).toContain('offset += count');

    const status = schemaFor('update_task_status').safeParse({
      taskId: 'task-1',
      status: 'completed',
    });
    expect(status.success).toBe(true);
    if (!status.success) throw status.error;
    expect(status.data.status).toBe('COMPLETED');

    const backlog = schemaFor('update_task_status').safeParse({
      taskId: 'task-1',
      status: 'backlog',
    });
    expect(backlog.success).toBe(true);
    if (!backlog.success) throw backlog.error;
    expect(backlog.data.status).toBe('BACKLOG');
    expect(schemaFor('create_task').safeParse({ title: 't', status: 'BACKLOG' }).success).toBe(
      true,
    );
    expect(schemaFor('list_my_tasks').safeParse({ status: 'backlog' }).success).toBe(true);
    expect(registeredSchemas.get('get_project_open_tasks').description).toContain(
      'BACKLOG is filed work and is left out',
    );
  });

  it('validates paymentStatus against the payment enum at the MCP boundary', async () => {
    await makeService('ws-1').createServerForUser(adminUser(), null, null, null);
    const schema = z.object(registeredSchemas.get('update_billing_fields').inputSchema);
    for (const paymentStatus of Object.values(PaymentStatus)) {
      expect(schema.safeParse({ id: 'p1', paymentStatus }).success).toBe(true);
    }
    const result = schema.safeParse({ id: 'p1', paymentStatus: 'UNKNOWN' });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues[0].path).toEqual(['paymentStatus']);
  });

  it('MA4-2: refuses an invoice total with more than two decimals at the MCP boundary', async () => {
    await makeService('ws-1').createServerForUser(adminUser(), null, null, null);
    const schema = z.object(registeredSchemas.get('update_billing_fields').inputSchema);
    for (const billingAmount of [49.999, 1e-7]) {
      const result = schema.safeParse({ id: 'p1', billingAmount });
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues[0].path).toEqual(['billingAmount']);
    }
    expect(schema.safeParse({ id: 'p1', billingAmount: 50 }).success).toBe(true);
    expect(schema.safeParse({ id: 'p1', billingAmount: 49.99 }).success).toBe(true);
  });

  it('limits new MCP fee inputs to non-negative cents', async () => {
    const svc = makeService('ws-1');
    await svc.createServerForUser(adminUser(), null, null, null);
    const schemaFor = (name: string) => z.object(registeredSchemas.get(name).inputSchema);

    expect(schemaFor('create_task').safeParse({ title: 't', fixedAmount: 12.345 }).success).toBe(
      false,
    );
    expect(schemaFor('update_task').safeParse({ taskId: 't1', fixedAmount: 12.345 }).success).toBe(
      false,
    );
    expect(
      schemaFor('update_billing_fields').safeParse({ id: 'p1', flatFeeAmount: 12.345 }).success,
    ).toBe(false);

    expect(schemaFor('create_task').safeParse({ title: 't', fixedAmount: 12.34 }).success).toBe(
      true,
    );
    expect(schemaFor('update_task').safeParse({ taskId: 't1', fixedAmount: null }).success).toBe(
      true,
    );
    expect(
      schemaFor('update_billing_fields').safeParse({ id: 'p1', flatFeeAmount: null }).success,
    ).toBe(true);
  });

  it('validates federated ids as UUIDs across project filters and write tools', async () => {
    const svc = makeService('ws-1');
    await svc.createServerForUser(adminUser(), null, null, null);
    const schemaFor = (name: string) => z.object(registeredSchemas.get(name).inputSchema);
    const customerOpsCustomerId = '550e8400-e29b-41d4-a716-446655440000';
    const contactOpsContactId = '6ba7b810-9dad-41d1-80b4-00c04fd430c8';

    const invalidCases = [
      ['list_my_projects', { customerOpsCustomerId: 'not-a-uuid' }, 'customerOpsCustomerId'],
      [
        'search_projects',
        { query: 'project', contactOpsContactId: 'not-a-uuid' },
        'contactOpsContactId',
      ],
      [
        'create_project',
        { title: 'Project', clientName: 'Client', customerOpsCustomerId: 'not-a-uuid' },
        'customerOpsCustomerId',
      ],
      [
        'update_project',
        { id: 'project-1', contactOpsContactId: 'not-a-uuid' },
        'contactOpsContactId',
      ],
      [
        'update_billing_fields',
        { id: 'project-1', customerOpsCustomerId: 'not-a-uuid' },
        'customerOpsCustomerId',
      ],
    ] as const;

    for (const [tool, input, field] of invalidCases) {
      const result = schemaFor(tool).safeParse(input);
      expect(result.success).toBe(false);
      if (result.success) continue;
      expect(result.error.issues.map((issue) => issue.message).join(' ')).toContain(field);
    }

    expect(
      schemaFor('list_my_projects').safeParse({ customerOpsCustomerId, contactOpsContactId })
        .success,
    ).toBe(true);
    expect(
      schemaFor('search_projects').safeParse({
        query: 'project',
        customerOpsCustomerId,
        contactOpsContactId,
      }).success,
    ).toBe(true);
    expect(
      schemaFor('create_project').safeParse({
        title: 'Project',
        clientName: 'Client',
        customerOpsCustomerId,
        contactOpsContactId,
      }).success,
    ).toBe(true);
    expect(
      schemaFor('update_project').safeParse({
        id: 'project-1',
        customerOpsCustomerId: null,
        contactOpsContactId: null,
      }).success,
    ).toBe(true);
    expect(
      schemaFor('update_billing_fields').safeParse({
        id: 'project-1',
        customerOpsCustomerId: null,
        contactOpsContactId: null,
      }).success,
    ).toBe(true);
  });

  it('sanitizes Prisma errors at the shared MCP error boundary', async () => {
    const original = ProjectOpsTools.prototype.getProject;
    ProjectOpsTools.prototype.getProject = jest.fn().mockRejectedValue(
      Object.assign(new Error('Invalid `prisma.task.create()` invocation with payload'), {
        name: 'PrismaClientValidationError',
      }),
    ) as any;
    try {
      const svc = makeService('ws-1');
      await svc.createServerForUser(adminUser(), null, null, null);
      const result = await registered.get('get_project')!({ id: 'p1' });
      const text = result.content[0].text;
      expect(result.isError).toBe(true);
      expect(text).toContain('invalid input');
      expect(text).not.toMatch(/prisma|invocation/i);
    } finally {
      ProjectOpsTools.prototype.getProject = original;
    }
  });

  it('returns a one-line safe error for create_task Prisma validation failures', async () => {
    const original = ProjectOpsTools.prototype.createTask;
    ProjectOpsTools.prototype.createTask = jest
      .fn()
      .mockRejectedValue(
        Object.assign(
          new Error('Invalid `prisma.task.create()` invocation with workspace and payload'),
          { name: 'PrismaClientValidationError' },
        ),
      ) as any;
    try {
      const svc = makeService('ws-1');
      await svc.createServerForUser(adminUser(), null, null, null);
      const result = await registered.get('create_task')!({
        projectId: 'project-secret',
        title: 'private payload',
        type: 'TASK',
        priority: 'HIGH',
      });
      const text = result.content[0].text;
      expect(result.isError).toBe(true);
      expect(text).toBe('{"error":"invalid input"}');
      expect(text).not.toMatch(/prisma|invocation|project-secret|private payload/i);
    } finally {
      ProjectOpsTools.prototype.createTask = original;
    }
  });

  describe('F86: internal error text never reaches the MCP client', () => {
    const callWith = async (error: unknown) => {
      const original = ProjectOpsTools.prototype.getProject;
      ProjectOpsTools.prototype.getProject = jest.fn().mockRejectedValue(error) as any;
      try {
        const svc = makeService('ws-1');
        const logged = jest.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);
        jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
        await svc.createServerForUser(adminUser(), null, null, null);
        const call = Promise.resolve(registered.get('get_project')!({ id: 'p1' }));
        await call.catch(() => undefined);
        return { call, logged };
      } finally {
        ProjectOpsTools.prototype.getProject = original;
      }
    };

    it.each([
      [
        'a Node system error',
        Object.assign(new Error('connect ECONNREFUSED 10.20.30.40:9000'), {
          code: 'ECONNREFUSED',
          syscall: 'connect',
        }),
      ],
      [
        'an Error subclass (storage / HTTP client)',
        new (class S3Error extends Error {})('bucket po-docs at minio.internal.example.com denied'),
      ],
      ['a runtime TypeError', new TypeError("Cannot read properties of undefined (reading 'x')")],
      [
        'a Prisma initialization error',
        Object.assign(new Error("Can't reach database server at `db.internal.example.com`:5432"), {
          name: 'PrismaClientInitializationError',
        }),
      ],
      ['a thrown non-Error', 'raw string from 10.20.30.40'],
      // PO-154-P3: a plain Error is no longer enough; only ToolError passes.
      [
        'a plain Error carrying vendor text',
        new Error('S3 403 bucket po-docs.internal.example.com denied by bucket policy'),
      ],
    ])('%s becomes a fixed message with a log reference', async (_label, error) => {
      const { call, logged } = await callWith(error);
      const result = await call;
      expect(result.isError).toBe(true);
      const body = payload(result);
      expect(body).toEqual({ error: 'internal error', ref: expect.any(String) });
      expect(result.content[0].text).not.toMatch(/10\.20|internal\.example|ECONN|undefined|bucket/);
      expect(logged).toHaveBeenCalledWith(expect.stringContaining(`ref=${body.ref}`));
      expect((ProjectOpsTools.prototype.getProject as any).mock).toBeUndefined();
    });

    it('a message the tool wrote itself still reaches the caller', async () => {
      const { call } = await callWith(new ToolError('Project not found or no access'));
      await expect(call).rejects.toThrow('Project not found or no access');
    });
  });

  it('JWT-auth (no granted scopes, no PAT workspace) — tools pass the gate', async () => {
    const svc = makeService('ws-1');
    // grantedScopes=null, patWorkspaceId=null => JWT path.
    await svc.createServerForUser(adminUser(), null, null, null);

    // list_my_projects requires read:projects; with no scope gate it must run.
    // The tool body (tools.listMyProjects) is the real one but we only assert
    // the gate didn't short-circuit — so stub the tool to a sentinel via the
    // recorded handler boundary: invoke and confirm it does NOT return a
    // scope/workspace denial.
    const handler = registered.get('get_recent_activity')!;
    // The real tools.getRecentActivity would hit prisma; to keep this a pure
    // gate test, assert instead that the handler is the pass-through (it does
    // not pre-empt with a denial). We detect a denial by its error shape, so a
    // throw from the stubbed-out tool body is fine — it proves the gate let it
    // through to the body.
    // F86: the stubbed body's runtime error now arrives as the fixed message.
    expect(payload(await handler({ limit: 1 }))).toMatchObject({ error: 'internal error' });
  });

  it('PAT scope gate — a tool whose required scope is missing returns scope_denied', async () => {
    const svc = makeService('ws-1');
    // Granted only read:projects; create_project requires write:projects.
    await svc.createServerForUser(adminUser(), ['read:projects'], 'tok', null);

    const create = registered.get('create_project')!;
    const result = await create({ title: 't', clientName: 'c' });
    const body = payload(result);
    expect(result.isError).toBe(true);
    expect(body.error).toBe('scope_denied');
    expect(body.required_scope).toBe('write:projects');
    expect(body.granted_scopes).toEqual(['read:projects']);
  });

  it('PAT scope gate — a granted scope lets the tool through to its body', async () => {
    const svc = makeService('ws-1');
    await svc.createServerForUser(adminUser(), ['read:projects'], 'tok', null);

    // get_project requires read:projects (granted) -> the gate passes and the
    // (real, prisma-backed) tool body runs and throws -> proves no denial.
    const get = registered.get('get_project')!;
    // F86: the stubbed body's runtime error now arrives as the fixed message.
    expect(payload(await get({ id: 'p1' }))).toMatchObject({ error: 'internal error' });
  });

  it('PAT workspace gate — a drift from the bound workspace returns workspace_denied', async () => {
    // PAT bound to ws-1, but the acting user resolves to ws-2 (drift).
    const svc = makeService('ws-2');
    await svc.createServerForUser(adminUser(), ['read:projects'], 'tok', 'ws-1');

    const get = registered.get('get_project')!;
    const result = await get({ id: 'p1' });
    const body = payload(result);
    expect(result.isError).toBe(true);
    expect(body.error).toBe('workspace_denied');
    expect(body.pat_workspace).toBe('ws-1');
    expect(body.resolved_workspace).toBe('ws-2');
  });

  it('PAT workspace gate — a MATCHING workspace passes the workspace check', async () => {
    // Bound to ws-1 and resolves to ws-1: the workspace gate passes; the scope
    // gate (read:projects granted) also passes; the tool body then runs/throws.
    const svc = makeService('ws-1');
    await svc.createServerForUser(adminUser(), ['read:projects'], 'tok', 'ws-1');

    const get = registered.get('get_project')!;
    // F86: the stubbed body's runtime error now arrives as the fixed message.
    expect(payload(await get({ id: 'p1' }))).toMatchObject({ error: 'internal error' });
  });

  it('workspace gate runs BEFORE the scope gate (drift denies even a granted scope)', async () => {
    const svc = makeService('ws-2');
    await svc.createServerForUser(adminUser(), ['read:projects'], 'tok', 'ws-1');
    const get = registered.get('get_project')!;
    const body = payload(await get({ id: 'p1' }));
    // Drift wins: workspace_denied, not scope_denied (even though read:projects
    // is granted) — the bound-workspace check is the outermost fence.
    expect(body.error).toBe('workspace_denied');
  });

  // Wave 2 tools ride the SAME PAT-scope wrapper. These pin that the new tools
  // are registered AND mapped in MCP_TOOL_SCOPE_MAP (an unmapped tool would
  // fail closed with "(no mapping)"), so PAT scoping works for them.
  it('Wave 2 reporting tool is scope-gated — denied without read:reports', async () => {
    const svc = makeService('ws-1');
    await svc.createServerForUser(adminUser(), ['read:projects'], 'tok', null);
    const portfolio = registered.get('get_portfolio_report')!;
    const body = payload(await portfolio({}));
    expect(body.error).toBe('scope_denied');
    expect(body.required_scope).toBe('read:reports');
  });

  it('Wave 2 reporting tool passes the gate when read:reports is granted', async () => {
    const svc = makeService('ws-1');
    await svc.createServerForUser(adminUser(), ['read:reports'], 'tok', null);
    const portfolio = registered.get('get_portfolio_report')!;
    // Granted -> gate passes, the (real, service-backed) body runs and throws
    // (no stubbed reporting service wired) -> proves no scope denial.
    // F86: the stubbed body's runtime error now arrives as the fixed message.
    expect(payload(await portfolio({}))).toMatchObject({ error: 'internal error' });
  });

  it('Wave 2 automation write tool is scope-gated — denied without write:automations', async () => {
    const svc = makeService('ws-1');
    await svc.createServerForUser(adminUser(), ['read:automations'], 'tok', null);
    const del = registered.get('delete_automation')!;
    const body = payload(await del({ id: 'r1' }));
    expect(body.error).toBe('scope_denied');
    expect(body.required_scope).toBe('write:automations');
  });

  it('delete_time_entry is scope-gated — denied without write:time', async () => {
    const svc = makeService('ws-1');
    await svc.createServerForUser(adminUser(), ['read:time'], 'tok', null);
    const del = registered.get('delete_time_entry')!;
    expect(del).toBeDefined();
    const body = payload(await del({ id: 'e1' }));
    expect(body.error).toBe('scope_denied');
    expect(body.required_scope).toBe('write:time');
  });

  it('submit_candidate_action_items schema rejects 51 items and over-long item text (PO-DOS-1a)', async () => {
    const svc = makeService('ws-1');
    await svc.createServerForUser(adminUser(), null, null, null);
    const schema = z.object(registeredSchemas.get('submit_candidate_action_items').inputSchema);
    const item = (text: string) => ({ text });
    expect(
      schema.safeParse({ items: Array.from({ length: 50 }, (_, i) => item(`t${i}`)) }).success,
    ).toBe(true);
    expect(
      schema.safeParse({ items: Array.from({ length: 51 }, (_, i) => item(`t${i}`)) }).success,
    ).toBe(false);
    expect(schema.safeParse({ items: [item('x'.repeat(4000))] }).success).toBe(true);
    expect(schema.safeParse({ items: [item('x'.repeat(4001))] }).success).toBe(false);
  });

  it('submit_candidate_action_items accepts an optional sourceRef object and rejects non-objects (PO-TRIAGE-CTX-R9)', async () => {
    const svc = makeService('ws-1');
    await svc.createServerForUser(adminUser(), null, null, null);
    const schema = z.object(registeredSchemas.get('submit_candidate_action_items').inputSchema);
    const ref = { meetingTitle: 'Weekly sync', meetingDate: '2026-12-01' };
    const parsed = schema.safeParse({ items: [{ text: 'x', sourceRef: ref }] });
    expect(parsed.success).toBe(true);
    expect((parsed as any).data.items[0].sourceRef).toEqual(ref);
    expect(schema.safeParse({ items: [{ text: 'x' }] }).success).toBe(true);
    expect(schema.safeParse({ items: [{ text: 'x', sourceRef: 'Weekly sync' }] }).success).toBe(
      false,
    );
    expect(schema.safeParse({ items: [{ text: 'x', sourceRef: [1] }] }).success).toBe(false);
  });
});
