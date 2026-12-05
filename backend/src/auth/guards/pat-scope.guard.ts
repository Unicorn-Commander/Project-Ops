import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PAT_RESOURCE_KEY } from './pat-scope.decorator';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const PAT_READ_ONLY_MESSAGE = 'This token is read-only and cannot change data.';
export const PAT_ROUTE_UNMAPPED_MESSAGE =
  'This token cannot call routes that are not mapped to a scope resource.';

/**
 * Called by JwtAuthGuard right after a PAT resolves (the global guard that
 * sets req.pat). Session and federation credentials never reach this.
 * The MCP endpoint is exempt: it uses POST for reads too and gates every
 * tool by its own scope in McpService (same MCP_TOOL_SCOPE_MAP scopes).
 * Matched by class name to avoid a circular import with McpController.
 *
 * Resource rule (PO-CDX30-A1): the route's resource is read from the
 * @PatScope decorator (handler first, then controller) under
 * PAT_RESOURCE_KEY. GET/HEAD/OPTIONS needs read:<resource> or
 * write:<resource>; any other method needs write:<resource>. A controller
 * or handler with no @PatScope is refused for both reads and mutations
 * (deny unmapped).
 */
export function assertPatMayCall(
  context: ExecutionContext,
  request: { method?: string },
  pat: { scopes?: readonly string[] | null },
  reflector?: Reflector,
): void {
  if (context.getClass?.()?.name === 'McpController') return;

  const resource = reflector
    ? reflector.getAllAndOverride<string>(PAT_RESOURCE_KEY, [
        context.getHandler(),
        context.getClass(),
      ])
    : undefined;

  if (resource === undefined) {
    throw new ForbiddenException(PAT_ROUTE_UNMAPPED_MESSAGE);
  }

  const scopes = pat.scopes ?? [];
  const hasRead = scopes.includes(`read:${resource}`);
  const hasWrite = scopes.includes(`write:${resource}`);

  if (SAFE_METHODS.has(String(request.method ?? '').toUpperCase())) {
    if (hasRead || hasWrite) return;
  } else if (hasWrite) {
    return;
  }

  throw new ForbiddenException(PAT_READ_ONLY_MESSAGE);
}
