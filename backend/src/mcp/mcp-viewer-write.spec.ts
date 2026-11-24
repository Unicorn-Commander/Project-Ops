/**
 * PO-MCP-VIEWER-1: a workspace VIEWER is read-only over /mcp exactly as over
 * REST (MembershipService.assertCanWrite requires an ACTIVE MEMBER or higher).
 * The gate is McpService's per-tool write check; this runs it against the REAL
 * MembershipService rule with a fake membership table, so a regression that
 * skips the check for the mcp route or a single tool fails here.
 *
 * PO-158-P3-1: the write surface is no longer a hand-kept list. Every tool
 * McpService registers is exercised: each write:-scoped tool must refuse a
 * VIEWER with workspace_write_denied before its body runs, and the same call
 * must reach the body for a MEMBER. A tool whose name does not read as a
 * read (get_/list_/search_) must NOT be mapped to a read: scope: such a name
 * with a read scope is a write that the gate would let a VIEWER run.
 */
const registered = new Map<string, (args: any) => Promise<any> | any>();

import { Logger } from '@nestjs/common';
import { UserRole, WorkspaceRole, MembershipStatus } from '@prisma/client';
import { setMcpToolRegistration } from '../test-compat/mcp';
import { McpService } from './mcp.service';
import { ProjectOpsTools } from './mcp.tools';
import { MembershipService } from '../common/workspace/membership.service';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { MCP_TOOL_SCOPE_MAP } from '../auth/pat/pat.constants';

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
  // McpService builds its ProjectOpsTools from these fields AFTER the
  // constructor; wire them in before createServerForUser so the triage /
  // wave-2 / member-management / documents tools can enter their bodies
  // (they surface a clear "not enabled" error instead when absent). The
  // time-tracking tools get their tt deps from the constructor arguments.
  Object.assign(svc as any, {
    triage: {
      ingestCandidates: async () => ({ ok: true }),
      listProposals: async () => ({ ok: true }),
      applyDecisions: async () => ({ ok: true }),
    },
    wave2: {
      reporting: noop,
      capacity: noop,
      automations: noop,
      customFields: noop,
      approvals: noop,
    },
    workspaceAdmin: noop,
    documents: { clientWhere: () => ({}) },
  });
  (svc as any).logger = new Logger('test');
  return svc;
}

const isReadName = (tool: string) => /^(get|list|search)_/.test(tool);
const scopeOf = (tool: string) => MCP_TOOL_SCOPE_MAP[tool];
const isWriteScoped = (tool: string) => (scopeOf(tool) ?? '').startsWith('write:');
const isUnreadableRead = (tool: string) =>
  !isReadName(tool) && (scopeOf(tool) ?? '').startsWith('read:');

const payload = (result: any) => JSON.parse(result.content[0].text);

// The registration is role-independent (assertCanWrite is resolved per call),
// so register once at module scope to build the it.each table: `it.each` is
// evaluated when describe() runs, before any beforeEach.
process.env.TIME_TRACKING_ENABLED = 'true';
makeService(WorkspaceRole.VIEWER).createServerForUser(user, null, null, null);
const tools = [...registered.keys()].sort();
const writeTools = tools.filter(isWriteScoped).sort();
const unreadableReads = tools.filter(isUnreadableRead).sort();

describe('MCP write tools for a workspace VIEWER (every registered tool)', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it('discovers the full write surface (the hand list of 4 is gone)', () => {
    expect(tools.length).toBeGreaterThanOrEqual(50);
    expect(writeTools.length).toBeGreaterThanOrEqual(30);
    for (const tool of ['create_project', 'create_task', 'update_task', 'log_time']) {
      expect(writeTools).toContain(tool);
    }
  });

  it.each(writeTools)('refuses %s for a VIEWER and never runs the tool body', async (tool) => {
    // The gate runs BEFORE schema validation and before the body, so the
    // denial must hold even on a payload that would not pass the tool's
    // zod schema.
    const result = await registered.get(tool)!({ __denied_probe: tool });
    expect(payload(result)).toMatchObject({ error: 'workspace_write_denied', tool });
  });

  // Every tool body enters the workspace RLS transaction through one of three
  // chokepoints: runScoped (direct-Prisma tools), resolveDelegatedId
  // (time-tracking / wave-2 delegation) or workspace.resolveAuthorized
  // (triage / rollup / member-management / capacity tools). Stubbing all
  // three pins the body at its first line and records which path each tool
  // took.
  const spies = () => {
    const body = jest
      .spyOn(ProjectOpsTools.prototype as any, 'runScoped')
      .mockResolvedValue({ ok: true });
    const resolve = jest
      .spyOn(ProjectOpsTools.prototype as any, 'resolveDelegatedId')
      .mockResolvedValue(null);
    const ws = jest
      .spyOn(WorkspaceContextService.prototype, 'resolveAuthorized')
      .mockResolvedValue(WS);
    return { body, resolve, ws };
  };

  it.each(writeTools)('does not reach the body for a VIEWER %s call', async (tool) => {
    // Every write-tool body enters the workspace RLS transaction through one
    // of three chokepoints: runScoped (direct-Prisma tools),
    // resolveDelegatedId (time-tracking / wave-2 id delegation) or
    // resolveWorkspace (wave-2, rollup, member-management, triage,
    // time-tracking tools). Stubbing all three pins the body at its first
    // line; the gate refuses the call before any of them may run.
    const { body, resolve, ws } = spies();
    const resolveWorkspace = jest
      .spyOn(ProjectOpsTools.prototype as any, 'resolveWorkspace')
      .mockResolvedValue(WS);
    try {
      await registered.get(tool)!({ __denied_probe: tool });
    } catch {
      // A tool that throws instead of returning an error envelope still must
      // not have reached its body.
    }
    expect(body).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(resolveWorkspace).not.toHaveBeenCalled();
    // The gate's own membership re-read (at most one) is the only
    // resolveAuthorized call allowed.
    expect(ws.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it.each(writeTools)('still lets a MEMBER run %s past the gate into the body', async (tool) => {
    // The gate (assertCanWrite) passes for an ACTIVE MEMBER, so the call must
    // reach the tool body. Each tool is spied on and stubbed so the body
    // cannot hit the faked services; the denial envelope must never appear.
    const camel = (k: string) =>
      k
        .split('_')
        .reduce(
          (a: string, p: string, i: number) => a + (i ? p[0].toUpperCase() + p.slice(1) : p),
          '',
        );
    const body = jest
      .spyOn(ProjectOpsTools.prototype as any, camel(tool))
      .mockResolvedValue({ ok: true });
    await makeService(WorkspaceRole.MEMBER).createServerForUser(user, null, null, null);
    let result: any;
    try {
      result = await registered.get(tool)!({ __probe: tool });
    } catch {
      // A tool that throws (e.g. a missing id argument) after the gate: the
      // entry-path call is the proof the gate let it through.
    }
    expect(body).toHaveBeenCalled();
    if (result) expect(payload(result)).not.toMatchObject({ error: 'workspace_write_denied' });
  });

  it.each(
    unreadableReads.length
      ? unreadableReads
      : ['(none - every non-get/list/search tool is write-scoped)'],
  )('fails on a tool named like a write that carries a read: scope: %s', async () => {
    expect(unreadableReads).toEqual([]);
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
