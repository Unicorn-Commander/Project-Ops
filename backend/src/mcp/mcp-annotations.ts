import { MCP_TOOL_SCOPE_MAP } from '../auth/pat/pat.constants';

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
}

/**
 * F3-PO: MCP tool annotations (the "this tool is safe to auto-run" hints that
 * web ChatGPT / Claude read to decide whether a tool call needs a
 * confirmation click). Derived from the tool's scope in MCP_TOOL_SCOPE_MAP:
 *   - read:*  -> { readOnlyHint: true,  destructiveHint: false, openWorldHint: false }
 *   - write:* -> { readOnlyHint: false, openWorldHint: false,
 *                  destructiveHint: true only when the tool name starts with
 *                  'delete_' or 'remove_' (else false) }
 * A tool missing from the map gets NO annotations (undefined): we do not
 * guess. The gate (mcp.service.ts) applies the same MCP_TOOL_SCOPE_MAP plus
 * its MCP_TOOL_SCOPE_OVERRIDES lookup; an override-only tool therefore gets
 * annotations via its effective scope there, and the spec in
 * mcp-annotations.spec.ts lists any registered tool the MAP alone misses.
 */
export function mcpAnnotationsFor(name: string): McpToolAnnotations | undefined {
  const scope = MCP_TOOL_SCOPE_MAP[name];
  if (!scope) return undefined;
  if (scope.startsWith('read:')) {
    return { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  }
  if (scope.startsWith('write:')) {
    return {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: name.startsWith('delete_') || name.startsWith('remove_'),
    };
  }
  return undefined;
}
