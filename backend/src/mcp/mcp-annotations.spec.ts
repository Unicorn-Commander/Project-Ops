/**
 * F3-PO: MCP tool annotations.
 *
 * McpService's registerTool wrapper merges scope-derived annotations into
 * every tool config so MCP clients (web ChatGPT / Claude) can decide which
 * calls need a confirmation click instead of seeing every tool as a write.
 * The mapping lives in the pure mcpAnnotationsFor() (mcp-annotations.ts) so it
 * is unit-testable without an MCP server; the second test builds a real
 * McpService (SDK McpServer stubbed via test-compat/mcp.ts) and checks the
 * registered schemas carry the annotations, and lists any registered tool
 * missing from MCP_TOOL_SCOPE_MAP (those get no annotations - no guessing).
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

describe('mcpAnnotationsFor (pure mapping)', () => {
  it('a read tool is readOnly and never destructive', () => {
    expect(mcpAnnotationsFor('get_project')).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
  });

  it('a non-deleting write tool is not readOnly and not destructive', () => {
    expect(mcpAnnotationsFor('create_task')).toEqual({
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
    });
  });

  it.each(['delete_task', 'remove_member', 'delete_document', 'delete_automation'])(
    'a deleting write tool %s is destructive',
    (tool) => {
      expect(mcpAnnotationsFor(tool)).toEqual({
        readOnlyHint: false,
        openWorldHint: false,
        destructiveHint: true,
      });
    },
  );

  it('a tool missing from MCP_TOOL_SCOPE_MAP gets no annotations (no guessing)', () => {
    expect(mcpAnnotationsFor('not_a_registered_tool')).toBeUndefined();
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

  it('every registered tool yields annotations (or is listed as map-missing)', async () => {
    const svc = makeService();
    await svc.createServerForUser(adminUser(), null, null, null);

    // A registered tool missing from MCP_TOOL_SCOPE_MAP gets NO annotations
    // (no guessing). The five override-only tools below carry their scope in
    // mcp.service.ts's fence-local overrides (the gate fails them closed for
    // PAT callers); they are expected here and listed in REPORT.md.
    const missingFromMap = [...registered.keys()]
      .filter((name) => MCP_TOOL_SCOPE_MAP[name] === undefined)
      .sort();
    console.log(
      'registered tools missing from MCP_TOOL_SCOPE_MAP:',
      missingFromMap.length ? missingFromMap.join(', ') : '(none)',
    );
    expect(missingFromMap).toEqual([
      'clone_project',
      'get_latest_internal_approval',
      'get_project_open_tasks',
      'list_internal_approvals',
      'record_internal_approval',
    ]);
    // ...and every map-missing tool must be covered by the gate's overrides,
    // otherwise it would be both unannotated AND unscoped (a hole).
    for (const name of missingFromMap) {
      expect(effectiveScopeOf(name)).toBeDefined();
    }

    for (const name of registered.keys()) {
      const annotations = (registeredSchemas.get(name) as any)?.annotations;
      if (MCP_TOOL_SCOPE_MAP[name] === undefined) {
        // No guessing: an override-only tool carries no annotations.
        expect(annotations).toBeUndefined();
        continue;
      }
      const scope = effectiveScopeOf(name);
      expect({ tool: name, annotations }).toEqual(
        expect.objectContaining({ annotations: expect.any(Object) }),
      );
      if (scope.startsWith('read:')) {
        expect(annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      } else if (scope.startsWith('write:')) {
        expect(annotations).toMatchObject({ readOnlyHint: false, openWorldHint: false });
        expect(annotations.destructiveHint).toBe(
          name.startsWith('delete_') || name.startsWith('remove_'),
        );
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
  });
});
