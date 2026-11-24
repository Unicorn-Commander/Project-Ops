/**
 * PO-MCP-VIEWER-1: a workspace VIEWER is read-only over /mcp exactly as over
 * REST (MembershipService.assertCanWrite requires an ACTIVE MEMBER or higher).
 * The gate is McpService's per-tool write check; this runs it against the REAL
 * MembershipService rule with a fake membership table, so a regression that
 * skips the check for the mcp route or a single tool fails here.
 */
const registered = new Map<string, (args: any) => Promise<any> | any>();

import { Logger } from '@nestjs/common';
import { UserRole, WorkspaceRole, MembershipStatus } from '@prisma/client';
import { setMcpToolRegistration } from '../test-compat/mcp';
import { McpService } from './mcp.service';
import { ProjectOpsTools } from './mcp.tools';
import { MembershipService } from '../common/workspace/membership.service';

setMcpToolRegistration((name, _schema, handler) => {
  registered.set(name, handler);
});

const WS = 'ws-viewer-1';
const user = { id: 'u-1', email: 'sam@example.com', role: UserRole.STAFF, keycloakId: null } as any;

function makeService(role: WorkspaceRole) {
  const prisma = {
    membership: {
      findUnique: jest.fn(async () => ({
        role,
        status: MembershipStatus.ACTIVE,
        workspace: { status: 'active' },
      })),
    },
  } as any;
  const membership = new MembershipService(prisma, {
    get: (k: string) => (k === 'PROJECT_OPS_TENANCY_ENABLED' ? 'true' : undefined),
  } as any);
  const workspace = {
    resolve: () => WS,
    resolveAuthorized: async () => WS,
    assertCanWrite: (u: any, ws: string) => membership.assertCanWrite(u, ws),
    assertCanWriteProjectScoped: (u: any, ws: string) =>
      membership.assertCanWriteProjectScoped(u, ws),
  } as any;
  const noop = {} as any;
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
  );
  (svc as any).logger = new Logger('test');
  return svc;
}

const WRITE_TOOLS: Array<[string, string, any]> = [
  ['create_project', 'createProject', { title: 't', clientName: 'c' }],
  ['create_task', 'createTask', { projectId: 'p1', title: 'x' }],
  ['update_task', 'updateTask', { taskId: 't1', title: 'y' }],
  ['log_time', 'logTime', { taskId: 't1', hours: 1 }],
];

describe('MCP write tools for a workspace VIEWER', () => {
  beforeEach(() => {
    registered.clear();
    jest.restoreAllMocks();
  });

  it.each(WRITE_TOOLS)(
    'refuses %s for a VIEWER and never runs the tool body',
    async (tool, method, args) => {
      const body = jest
        .spyOn(ProjectOpsTools.prototype as any, method)
        .mockResolvedValue({ ok: true });
      await makeService(WorkspaceRole.VIEWER).createServerForUser(user, null, null, null);
      const result = await registered.get(tool)!(args);
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        error: 'workspace_write_denied',
        tool,
      });
      expect(body).not.toHaveBeenCalled();
    },
  );

  it.each(WRITE_TOOLS)('still lets a MEMBER run %s', async (tool, method, args) => {
    const body = jest
      .spyOn(ProjectOpsTools.prototype as any, method)
      .mockResolvedValue({ ok: true });
    await makeService(WorkspaceRole.MEMBER).createServerForUser(user, null, null, null);
    const result = await registered.get(tool)!(args);
    expect(result.isError).toBeUndefined();
    expect(body).toHaveBeenCalled();
  });

  it('keeps read tools open to a VIEWER', async () => {
    const body = jest
      .spyOn(ProjectOpsTools.prototype as any, 'listMyProjects')
      .mockResolvedValue({ projects: [] });
    await makeService(WorkspaceRole.VIEWER).createServerForUser(user, null, null, null);
    const result = await registered.get('list_my_projects')!({});
    expect(result.isError).toBeUndefined();
    expect(body).toHaveBeenCalled();
  });
});
