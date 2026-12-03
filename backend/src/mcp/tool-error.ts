/**
 * PO-154-P3: the explicit marker for "this message was written by a tool for
 * the MCP caller". The error mapper in mcp.service.ts passes a ToolError's
 * message through and turns every other error into the generic
 * `{ error: 'internal error', ref }` body, so vendor/driver/runtime text can
 * never reach the client. Replaces the old isToolAuthoredError shape
 * heuristic: subclassing (or a bare Error that happens to look authored) no
 * longer grants passage.
 */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}
