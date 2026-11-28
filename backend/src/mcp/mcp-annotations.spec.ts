/**
 * F3-PO: MCP tool annotations.
 *
 * McpService's registerTool wrapper merges scope-derived annotations into
 * every tool config so MCP clients (web ChatGPT / Claude) can decide which
 * calls need a confirmation click instead of seeing every tool as a write.
 * The mapping lives in the pure mcpAnnotationsFor(name, scope)
 * (mcp-annotations.ts): it takes the tool's EFFECTIVE scope — the same
 * `MCP_TOOL_SCOPE_MAP[name] ?? MCP_TOOL_SCOPE_OVERRIDES[name]` the gate in
 * mcp.service.ts uses — and is unit-testable without an MCP server. The
 * second test builds a real McpService (SDK McpServer stubbed via
 * test-compat/mcp.ts) and checks every registered schema carries the
 * annotations derived from its effective scope (zero missing).
 */

const registered = new Map<string, (args: any) => Promise<any> | any>();
const registeredSchemas = new Map<string, any>();

import { Logger } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { setMcpToolRegistration } from '../test-compat/mcp';
import { McpService } from './mcp.service';
import { mcpAnnotationsFor } from './mcp-annotations';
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
  it('a read tool is readOnly and never destructive', () => {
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

  it('a non-deleting write tool is not readOnly and not destructive', () => {
    expect(mcpAnnotationsFor('create_task', 'write:tasks')).toEqual({
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
    });
  });

  it('an override-only write tool is a non-destructive write', () => {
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
    ['delete_task', 'write:tasks'],
    ['remove_member', 'write:organizations'],
    ['delete_document', 'write:documents'],
    ['delete_automation', 'write:automations'],
  ])('a deleting write tool %s is destructive', (tool, scope) => {
    expect(mcpAnnotationsFor(tool, scope)).toEqual({
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: true,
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
    noop, // prisma
    noop, // minio
    noop, // triage
    workspace, // workspaceContext
    noop, // timer
    noop, // timeEntry
    noop, // timesheet
    noop, // reports
    noop, // rollup
    noop, // events
    noop, // reporting
    noop, // capacity
    noop, // automations
    noop, // customFields
    noop, // approvals
    noop, // workspaceAdmin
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

  it('every registered tool is annotated from its effective scope (zero missing)', async () => {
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

    const total = registered.size;
    const readOnly = [...registered.keys()].filter((n) => effectiveScopeOf(n)?.startsWith('read:'));
    const write = [...registered.keys()].filter((n) => effectiveScopeOf(n)?.startsWith('write:'));
    console.log(
      `annotations: total=${total} read=${readOnly.length} write=${write.length} missing=${unscoped.length}`,
    );
    expect(readOnly.length + write.length + unscoped.length).toBe(total);

    for (const name of registered.keys()) {
      const annotations = (registeredSchemas.get(name) as any)?.annotations;
      const scope = effectiveScopeOf(name);
      expect({ tool: name, annotations }).toEqual(
        expect.objectContaining({ annotations: expect.any(Object) }),
      );
      if (scope.startsWith('read:')) {
        expect(annotations).toMatchObject({
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: false,
        });
      } else if (scope.startsWith('write:')) {
        expect(annotations).toMatchObject({ readOnlyHint: false, openWorldHint: false });
        expect(annotations.destructiveHint).toBe(
          name.startsWith('delete_') || name.startsWith('remove_'),
        );
      } else {
        throw new Error(`unrecognized effective scope for ${name}: ${scope}`);
      }
    }

    expect(registeredSchemas.get('get_project').annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(registeredSchemas.get('create_task').annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
    expect(registeredSchemas.get('delete_task').annotations).toMatchObject({
      destructiveHint: true,
    });
    expect(registeredSchemas.get('remove_member').annotations).toMatchObject({
      destructiveHint: true,
    });
    // The override-only tools are now annotated from their effective scope.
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
