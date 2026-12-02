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
 *
 * PO159-R2-1: EVERY registered tool must carry a scope in the gate's own
 * lookup (MCP_TOOL_SCOPE_MAP plus MCP_TOOL_SCOPE_OVERRIDES, the way
 * mcp.service.ts resolves it). The production gate refuses an unmapped tool
 * for a PAT caller and would run it for a JWT caller: an unscoped tool is a
 * hole, not a read.
 *
 * PO159-R2-2: the effective scope comes from the gate's expression,
 * `MCP_TOOL_SCOPE_MAP[name] ?? MCP_TOOL_SCOPE_OVERRIDES[name]`. The
 * overrides are not exported from mcp.service.ts, and exporting them would
 * mean editing a production file, so this spec pins the same 5-entry table
 * here and fails loudly if production's effective scope for any tool stops
 * matching this one (checked against the gate's own denial behavior below).
 *
 * PO159-R2-3: the write surface is an exact sorted snapshot, not a count.
 * Dropping the write scope of any one tool (or adding one) changes the set
 * and fails the spec.
 *
 * PO159-R2-6: the MEMBER test asserts the OUTCOME (the stubbed body ran, the
 * denial envelope is absent) and the registered table is cleared per test so
 * test order cannot leak registrations in.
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

// The gate's second lookup (mcp.service.ts: `MCP_TOOL_SCOPE_MAP[name] ??
// MCP_TOOL_SCOPE_OVERRIDES[name]`). Kept here verbatim because the overrides
// live in a production file this lane must not edit (PO159-R2-2, TESTS ONLY).
const MCP_TOOL_SCOPE_OVERRIDES: Record<string, string> = {
  get_project_open_tasks: 'read:tasks',
  clone_project: 'write:projects',
  record_internal_approval: 'write:approvals',
  list_internal_approvals: 'read:approvals',
  get_latest_internal_approval: 'read:approvals',
};
const effectiveScopeOf = (tool: string) =>
  MCP_TOOL_SCOPE_MAP[tool] ?? MCP_TOOL_SCOPE_OVERRIDES[tool];

// PO159-R2-3: the exact write surface as of this commit. Every entry is
// write:-scoped in the gate's effective lookup; a tool leaving or joining the
// set (a scope change in either table) changes this list and fails the spec.
const EXPECTED_WRITE_TOOLS = [
  'add_task_comment',
  'add_task_dependency',
  'approve_time',
  'archive_project',
  'clone_project',
  'create_automation',
  'create_billable_draft',
  'create_custom_field',
  'create_organization',
  'create_project',
  'create_task',
  'delete_automation',
  'delete_document',
  'delete_task',
  'delete_task_comment',
  'delete_time_entry',
  'invite_member',
  'issue_invoice',
  'log_time',
  'record_internal_approval',
  'remove_member',
  'remove_task_dependency',
  'request_approval',
  'rule_triage_proposals',
  'set_automation_enabled',
  'start_timer',
  'stop_timer',
  'submit_candidate_action_items',
  'submit_timesheet',
  'sync_invoice_status',
  'update_billing_fields',
  'update_document',
  'update_member_role',
  'update_organization',
  'update_project',
  'update_project_status',
  'update_task',
  'update_task_comment',
  'update_task_status',
  'update_time_entry',
  'upload_document',
];

// PO159-R2-2: the override keys are the tools whose scope the MAP alone would
// miss. A tool with an override that is NOT write-scoped is a read the gate
// would let a VIEWER run; a tool that lost its override falls back to the MAP
// (or to no scope at all) and the per-tool VIEWER tests below fail.
const WRITE_TOOLS_VIA_OVERRIDES = ['clone_project', 'record_internal_approval'];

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
    { nextProjectNumber: async () => 'P-00001' } as any,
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
    // record_internal_approval delegates to the InternalApprovals service
    // (mcp.service.ts passes it to ProjectOpsTools); the stub is the body.
    internalApprovals: {
      record: async () => ({ ok: true }),
      list: async () => ({ ok: true }),
      latest: async () => ({ ok: true }),
    },
  });
  (svc as any).logger = new Logger('test');
  return svc;
}

const isReadName = (tool: string) => /^(get|list|search)_/.test(tool);
const isWriteScoped = (tool: string) => (effectiveScopeOf(tool) ?? '').startsWith('write:');
const isUnreadableRead = (tool: string) =>
  !isReadName(tool) && (effectiveScopeOf(tool) ?? '').startsWith('read:');

const payload = (result: any) => JSON.parse(result.content[0].text);

// The registration is role-independent (assertCanWrite is resolved per call),
// so registering once at module scope is enough to build the it.each tables:
// `it.each` is evaluated when describe() runs, before any beforeEach.
process.env.TIME_TRACKING_ENABLED = 'true';
makeService(WorkspaceRole.VIEWER).createServerForUser(user, null, null, null);
const tools = [...registered.keys()].sort();
const writeTools = tools.filter(isWriteScoped).sort();
const unreadableReads = tools.filter(isUnreadableRead).sort();
const unscopedTools = tools.filter((t) => effectiveScopeOf(t) === undefined).sort();
// PO159-R2-2: the tools that reach the write gate ONLY through the overrides
// table: in the override keys, write-scoped there, and absent from the MAP.
const overrideWriteTools = Object.keys(MCP_TOOL_SCOPE_OVERRIDES)
  .filter((t) => (MCP_TOOL_SCOPE_OVERRIDES[t] ?? '').startsWith('write:') && !MCP_TOOL_SCOPE_MAP[t])
  .sort();

describe('MCP write tools for a workspace VIEWER (every registered tool)', () => {
  beforeEach(() => {
    // PO159-R2-6: clear the registered table per test so a registration made
    // by an earlier test can never leak into a later one's table, then
    // re-register fresh (the registration itself is what the tests exercise).
    registered.clear();
    jest.restoreAllMocks();
    makeService(WorkspaceRole.VIEWER).createServerForUser(user, null, null, null);
  });

  it('discovers the full write surface as an exact snapshot (no counts, no hand list)', () => {
    expect(tools.length).toBeGreaterThanOrEqual(60);
    expect(writeTools).toEqual(EXPECTED_WRITE_TOOLS);
  });

  it('every registered tool carries a scope in the gate lookup (PO159-R2-1)', () => {
    expect(unscopedTools).toEqual([]);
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
    // PO159-R2-6: assert the OUTCOME, not only that the body ran. The tool
    // method is stubbed at the ProjectOpsTools prototype with a sentinel
    // return value; the MCP handler `wrap()`s the tool result into the
    // content payload, so the payload MUST carry the sentinel. A denial
    // envelope (workspace_write_denied) would mean the gate still refused a
    // MEMBER, and a payload without the sentinel would mean the stub was
    // bypassed.
    const camel = (k: string) =>
      k
        .split('_')
        .reduce(
          (a: string, p: string, i: number) => a + (i ? p[0].toUpperCase() + p.slice(1) : p),
          '',
        );
    const sentinel = `member_ran_${tool}`;
    jest
      .spyOn(ProjectOpsTools.prototype as any, camel(tool))
      .mockResolvedValue({ __probe_sentinel: sentinel });
    await makeService(WorkspaceRole.MEMBER).createServerForUser(user, null, null, null);
    const result = await registered.get(tool)!({ __probe: tool });
    expect(payload(result)).toMatchObject({ __probe_sentinel: sentinel });
    expect(payload(result)).not.toMatchObject({ error: 'workspace_write_denied' });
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

describe('MCP write tools whose scope comes from the overrides table (PO159-R2-2)', () => {
  it('the override-driven write tools are exactly the ones named here', () => {
    expect(overrideWriteTools).toEqual(WRITE_TOOLS_VIA_OVERRIDES);
  });

  it.each(overrideWriteTools)(
    'the gate treats %s as write-scoped: a VIEWER is refused with workspace_write_denied',
    async (tool) => {
      await makeService(WorkspaceRole.VIEWER).createServerForUser(user, null, null, null);
      const handler = registered.get(tool);
      expect(handler).toBeDefined();
      const result = await handler!({ __denied_probe: tool });
      expect(payload(result)).toMatchObject({ error: 'workspace_write_denied', tool });
    },
  );

  it.each(overrideWriteTools)(
    '...and lets a MEMBER run %s past the gate into the body',
    async (tool) => {
      const camel = (k: string) =>
        k
          .split('_')
          .reduce(
            (a: string, p: string, i: number) => a + (i ? p[0].toUpperCase() + p.slice(1) : p),
            '',
          );
      const sentinel = `member_ran_${tool}`;
      jest
        .spyOn(ProjectOpsTools.prototype as any, camel(tool))
        .mockResolvedValue({ __probe_sentinel: sentinel });
      await makeService(WorkspaceRole.MEMBER).createServerForUser(user, null, null, null);
      const result = await registered.get(tool)!({ __probe: tool });
      expect(payload(result)).toMatchObject({ __probe_sentinel: sentinel });
    },
  );
});
