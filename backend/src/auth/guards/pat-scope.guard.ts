import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { patHasWriteScope } from '../pat/pat.constants';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const PAT_READ_ONLY_MESSAGE = 'This token is read-only and cannot change data.';

/**
 * Called by JwtAuthGuard right after a PAT resolves (the global guard that
 * sets req.pat). A PAT may use a mutating HTTP method only if it holds a
 * write scope; session and federation credentials never reach this.
 * The MCP endpoint is exempt: it uses POST for reads too and gates every
 * tool by its own scope in McpService (same MCP_TOOL_SCOPE_MAP scopes).
 * Matched by class name to avoid a circular import with McpController.
 */
export function assertPatMayCall(
  context: ExecutionContext,
  request: { method?: string },
  pat: { scopes?: readonly string[] | null },
): void {
  if (SAFE_METHODS.has(String(request.method ?? '').toUpperCase())) return;
  if (context.getClass?.()?.name === 'McpController') return;
  if (patHasWriteScope(pat.scopes)) return;
  throw new ForbiddenException(PAT_READ_ONLY_MESSAGE);
}
