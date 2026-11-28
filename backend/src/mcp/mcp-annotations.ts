export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
}

/**
 * F3-PO: MCP tool annotations (the "this tool is safe to auto-run" hints that
 * web ChatGPT / Claude read to decide whether a tool call needs a
 * confirmation click). Pure function: given the tool name and its EFFECTIVE
 * scope — exactly the scope the gate in mcp.service.ts uses, i.e.
 * `MCP_TOOL_SCOPE_MAP[name] ?? MCP_TOOL_SCOPE_OVERRIDES[name]` — returns:
 *   - read:*  -> { readOnlyHint: true,  destructiveHint: false, openWorldHint: false }
 *   - write:* -> { readOnlyHint: false, openWorldHint: false,
 *                  destructiveHint: true only when the tool name starts with
 *                  'delete_' or 'remove_' (else false) }
 *   - no scope (unknown tool, or a scope the gate does not recognize)
 *     -> undefined: NO annotations, no guessing.
 * The caller passes the scope in, so this file takes no dependency on the
 * scope tables.
 */
export function mcpAnnotationsFor(
  name: string,
  scope: string | undefined,
): McpToolAnnotations | undefined {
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
