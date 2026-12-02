/**
 * F3-PO-3: MCP tool annotations.
 *
 * McpService's registerTool wrapper merges scope-derived annotations into
 * every tool config so MCP clients (web ChatGPT / Claude) can decide which
 * calls need a confirmation click instead of seeing every tool as a write.
 * The mapping lives in the pure mcpAnnotationsFor(name, scope)
 * (mcp-annotations.ts): it takes the tool's EFFECTIVE scope — the same
 * `MCP_TOOL_SCOPE_MAP[name] ?? MCP_TOOL_SCOPE_OVERRIDES[name]` the gate in
 * mcp.service.ts uses — and is unit-testable without an MCP server. A
 * non-read-only tool is destructive unless it only ADDS (ADDITIVE_WRITE_TOOLS);
 * tools that themselves send to a party outside the workspace get
 * openWorldHint (OPEN_WORLD_TOOLS). The full-surface test builds a real
 * McpService (SDK McpServer stubbed via test-compat/mcp.ts) and asserts, for
 * EVERY registered tool, the exact hint triple derived from its effective
 * scope, and that every name in both exported sets is a registered tool
 * (a typo in a set fails the suite).
 */

const registered = new Map<string, (args: any) => Promise<any> | any>();
const registeredSchemas = new Map<string, any>();

import { Logger } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { setMcpToolRegistration } from '../test-compat/mcp';
import { McpService } from './mcp.service';
import { ADDITIVE_WRITE_TOOLS, mcpAnnotationsFor, OPEN_WORLD_TOOLS } from './mcp-annotations';
import { MCP_TOOL_SCOPE_MAP } from '../auth/pat/pat.constants';

setMcpToolRegistration((name, schema, handler) => {
  registered.set(name, handler);
  registeredSchemas.set(name, schema);
});

// The gate's second lookup (mcp.service.ts: `MCP_TOOL_SCOPE_MAP[name] ??
// MCP_TOOL_SCOPE_OVERRIDES[name]`). Mirrored here (mcp-viewer-write.spec.ts
// keeps the same verbatim copy) so the full-surface test can classify tools
// that carry their scope ONLY in the fence-local overrides table.
const MCP_TOOL_SCOPE_OVERRIDES: Record<string, string> = {
  get_project_open_tasks: 'read:tasks',
  clone_project: 'write:projects',
  record_internal_approval: 'write:approvals',
  list_internal_approvals: 'read:approvals',
  get_latest_internal_approval: 'read:approvals',
};
const effectiveScopeOf = (tool: string) =>
  MCP_TOOL_SCOPE_MAP[tool] ?? MCP_TOOL_SCOPE_OVERRIDES[tool];

describe('mcpAnnotationsFor (pure mapping, takes the effective scope)', () => {
  it('a read tool is readOnly and never destructive or open-world', () => {
    expect(mcpAnnotationsFor('get_project', 'read:projects')).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
  });

  it('an override-only read tool is readOnly once given its effective scope', () => {
    expect(mcpAnnotationsFor('get_project_open_tasks', 'read:tasks')).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
    expect(mcpAnnotationsFor('list_internal_approvals', 'read:approvals')).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
    expect(mcpAnnotationsFor('get_latest_internal_approval', 'read:approvals')).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
  });

  it('an additive write tool is not readOnly and not destructive', () => {
    expect(mcpAnnotationsFor('create_task', 'write:tasks')).toEqual({
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
    });
  });

  it('invite_member is a destructive write (it re-activates revoked members)', () => {
    expect(mcpAnnotationsFor('invite_member', 'write:organizations')).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    });
  });

  it('an override-only additive write tool is a non-destructive write', () => {
    expect(mcpAnnotationsFor('clone_project', 'write:projects')).toEqual({
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
    });
    expect(mcpAnnotationsFor('record_internal_approval', 'write:approvals')).toEqual({
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
    });
  });

  it.each([
    ['update_task', 'write:tasks'],
    ['update_project_status', 'write:projects'],
    ['archive_project', 'write:projects'],
    ['update_time_entry', 'write:time'],
    ['start_timer', 'write:time'],
    ['stop_timer', 'write:time'],
    ['submit_timesheet', 'write:time'],
    ['approve_time', 'write:time'],
    ['rule_triage_proposals', 'write:tasks'],
    ['update_member_role', 'write:organizations'],
    ['set_automation_enabled', 'write:automations'],
    ['remove_task_dependency', 'write:tasks'],
    ['update_task_comment', 'write:tasks'],
  ])('a non-additive write tool %s is destructive by default', (tool, scope) => {
    expect(mcpAnnotationsFor(tool, scope)).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    });
  });

  it('an open-world write tool gets openWorldHint without losing its destructive flag', () => {
    expect(mcpAnnotationsFor('issue_invoice', 'write:billing')).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
  });

  it('add_task_comment is an additive open-world write (insert + event only)', () => {
    // F3-PO-5: addTaskComment (mcp.tools.ts) creates ONE taskComment row and
    // emits task.comment.created for the @mention fan-out; it never updates
    // or deletes user data, so destructiveHint is false. The email fan-out
    // still makes it open-world.
    expect(mcpAnnotationsFor('add_task_comment', 'write:tasks')).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    });
  });

  it('a tool with no scope gets no annotations (no guessing)', () => {
    expect(mcpAnnotationsFor('not_a_registered_tool', undefined)).toBeUndefined();
    expect(mcpAnnotationsFor('not_a_registered_tool', '')).toBeUndefined();
  });
});

/** Minimal user; annotation registration does not consult identity. */
const adminUser = () =>
  ({ id: 'u-admin', email: 'admin@example.com', role: UserRole.ADMIN, keycloakId: null }) as any;

/** Build an McpService with stubbed collaborators (bodies are not invoked). */
function makeService(): McpService {
  const noop = {} as any;
  const workspace = {
    resolve: () => 'ws-1',
    resolveAuthorized: async () => 'ws-1',
    assertCanWrite: async () => undefined,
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
    // events
    noop,
    // reporting
    noop,
    // capacity
    noop,
    // automations
    noop,
    // customFields
    noop,
    // approvals
    noop,
    { nextProjectNumber: async () => 'P-00001' } as any,
    // workspaceAdmin
  );
  (svc as any).logger = new Logger('test');
  return svc;
}

describe('McpService registration carries the annotations', () => {
  beforeEach(() => {
    registered.clear();
    registeredSchemas.clear();
    process.env.TIME_TRACKING_ENABLED = 'true';
  });

  afterEach(() => {
    delete process.env.TIME_TRACKING_ENABLED;
  });

  it('every registered tool carries the exact hint triple for its effective scope', async () => {
    const svc = makeService();
    await svc.createServerForUser(adminUser(), null, null, null);

    const unscoped = [...registered.keys()]
      .filter((name) => effectiveScopeOf(name) === undefined)
      .sort();
    console.log(
      'registered tools without an effective scope:',
      unscoped.length ? unscoped.join(', ') : '(none)',
    );
    // Every registered tool must have an effective scope (the gate's own
    // source of truth), so every tool is annotated — zero missing.
    expect(unscoped).toEqual([]);

    // Both exported sets must name only registered tools (fail on a typo).
    const unregisteredInSets = [...ADDITIVE_WRITE_TOOLS, ...OPEN_WORLD_TOOLS].filter(
      (name) => !registered.has(name),
    );
    expect(unregisteredInSets).toEqual([]);

    const names = [...registered.keys()];
    const total = names.length;
    const readOnly = names.filter((n) => effectiveScopeOf(n)?.startsWith('read:'));
    const write = names.filter((n) => effectiveScopeOf(n)?.startsWith('write:'));
    const additiveWrite = write.filter((n) => ADDITIVE_WRITE_TOOLS.has(n));
    const destructiveWrite = write.filter((n) => !ADDITIVE_WRITE_TOOLS.has(n));
    const openWorld = names.filter((n) => OPEN_WORLD_TOOLS.has(n));
    console.log(
      `annotations: total=${total} read=${readOnly.length} ` +
        `additiveWrite=${additiveWrite.length} destructiveWrite=${destructiveWrite.length} ` +
        `openWorld=${openWorld.length} missing=${unscoped.length}`,
    );
    expect(readOnly.length + write.length + unscoped.length).toBe(total);
    expect(additiveWrite.length + destructiveWrite.length).toBe(write.length);

    for (const name of names) {
      const annotations = (registeredSchemas.get(name) as any)?.annotations;
      const scope = effectiveScopeOf(name);
      expect({ tool: name, annotations }).toEqual(
        expect.objectContaining({ annotations: expect.any(Object) }),
      );
      if (scope.startsWith('read:')) {
        expect(annotations).toEqual({
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: false,
        });
      } else if (scope.startsWith('write:')) {
        expect(annotations).toEqual({
          readOnlyHint: false,
          destructiveHint: !ADDITIVE_WRITE_TOOLS.has(name),
          openWorldHint: OPEN_WORLD_TOOLS.has(name),
        });
      } else {
        throw new Error(`unrecognized effective scope for ${name}: ${scope}`);
      }
    }

    // Named cases (the ones the review called out).
    expect(registeredSchemas.get('update_task').annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    });
    expect(registeredSchemas.get('archive_project').annotations).toMatchObject({
      destructiveHint: true,
    });
    expect(registeredSchemas.get('create_task').annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
    // F3-PO-5: add_task_comment only inserts a comment row + emits the
    // notification event, so it is additive (destructiveHint false) while
    // still open-world (@mention emails).
    expect(registeredSchemas.get('add_task_comment').annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    });
    expect(registeredSchemas.get('issue_invoice').annotations).toMatchObject({
      openWorldHint: true,
      destructiveHint: true,
    });
    // invite_member re-activates REVOKED memberships (workspaces.service.ts
    // reactivateRevoked) — it overwrites existing data, so it is destructive.
    expect(registeredSchemas.get('invite_member').annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    });
    // The override-only tools are annotated from their effective scope.
    expect(registeredSchemas.get('get_project_open_tasks').annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(registeredSchemas.get('clone_project').annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
  });
});
