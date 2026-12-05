import {
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ModuleRef, Reflector } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { isPatToken } from '../pat/pat.util';
import { PatService } from '../pat/pat.service';
import { explicitRequestedWorkspaceId } from '../../common/workspace/workspace.util';
import {
  hasBearerToken,
  setInsufficientScopeHeader,
  setMcpUnauthorizedHeader,
} from '../oauth-discovery/mcp-auth-header';
import { assertPatMayCall } from './pat-scope.guard';
import { PAT_EXEMPT_KEY, PAT_RESOURCE_KEY } from './pat-scope.decorator';
import { NoWorkspaceAccessException } from '../no-workspace-access.exception';

export const PAT_NO_WORKSPACE_MESSAGE =
  'This token is not bound to a workspace. Create a new token.';

/**
 * Auth chokepoint for every protected route.
 *
 * Behavior:
 *   1. Routes flagged `@Public()` (isPublic reflector key) skip auth.
 *   2. If the bearer token starts with `po_pat_` we resolve it via
 *      PatService — bcrypt-compare against active token hashes, bump
 *      lastUsedAt on hit, attach the User AND the matched PAT row to
 *      the request, and return true. A PAT-shaped value that doesn't
 *      resolve is a hard 401 (we never fall through to JWT parsing
 *      because a PAT can never be a valid JWT).
 *
 *      WORKSPACE SCOPING (SUITE-IDENTITY §D4, blueprint C1): a PAT is
 *      bound to exactly one workspace. We resolve the request workspace
 *      with the SAME D4 precedence WorkspaceMembershipGuard uses — path
 *      param `workspaceId`/`workspace_id` > `X-Workspace-Id` header >
 *      the PAT's own `workspaceId` — and 403 if an explicit path/header
 *      target disagrees with the PAT's workspace (a PAT for W1 can never
 *      act on W2). On success we stamp the PAT's workspace as the
 *      request's `__workspaceClaim` + `req.workspaceId` so the GUC
 *      chokepoint (WorkspaceContextService.runForUser) and the MCP tool
 *      layer scope every query to the PAT's workspace, failing closed.
 *   3. Otherwise we delegate to Passport's JWT strategy, which keeps
 *      the three existing JWT branches working unchanged (local HS256
 *      session token, Keycloak realm RS256, and the Brigade federation
 *      RS256/EdDSA path when activated).
 *
 * Because this is the SAME guard every controller already references
 * (`@UseGuards(JwtAuthGuard)`), PAT support drops in across the whole
 * codebase with zero per-route decorator changes.
 *
 * PatService is resolved lazily via ModuleRef so this guard doesn't
 * introduce a constructor coupling that breaks DI ordering in modules
 * that already imported AuthModule via `forwardRef`.
 */
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  private readonly logger = new Logger(JwtAuthGuard.name);
  private patService?: PatService;

  constructor(
    private reflector: Reflector,
    private moduleRef: ModuleRef,
    @Optional() private readonly configService?: ConfigService,
  ) {
    super();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // As a GLOBAL guard this also fires on non-HTTP execution contexts
    // (@SubscribeMessage WebSocket handlers). Those are authenticated at
    // connection time by RealtimeGateway.handleConnection (JWT in the socket
    // handshake), and `context.switchToHttp().getRequest()` is undefined for
    // them — so skip cleanly rather than misread an HTTP request. (Matches how
    // the built-in ThrottlerGuard short-circuits non-HTTP contexts.)
    if (context.getType() !== 'http') {
      return true;
    }

    // Check if route is marked as public. The Reflector is optional (some DI
    // graphs do not inject it — Jest ESM build drops design:paramtypes) and
    // its `get` throws on an undefined handler, so read defensively.
    let isPublic: boolean | undefined;
    if (this.reflector && context.getHandler()) {
      try {
        isPublic = this.reflector.getAllAndOverride<boolean>('isPublic', [
          context.getHandler(),
          context.getClass(),
        ]);
      } catch {
        isPublic = undefined;
      }
    }

    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest<Request>();

    // Idempotency: this guard is registered BOTH globally (APP_GUARD) and
    // per-route (@UseGuards on most controllers). The global pass runs first
    // and resolves the user; the per-route pass would otherwise re-validate the
    // bearer (and re-bcrypt a PAT). If we've already attached a user, accept.
    if ((request as any).user) {
      return true;
    }

    const token = extractBearerToken(request);

    if (token && isPatToken(token)) {
      const pats = await this.resolvePatService();
      const resolved = await pats.findByPlaintext(token);
      if (!resolved) {
        const response = context.switchToHttp().getResponse?.();
        if (response) {
          setMcpUnauthorizedHeader(request, response, this.configService, true);
        }
        throw new UnauthorizedException('Invalid token');
      }

      // Enforce PAT workspace scoping (acceptance 9.6: a PAT for W1 cannot act
      // on W2). D4 precedence: an explicit path param / X-Workspace-Id header
      // is the addressed workspace; it MUST equal the PAT's bound workspace.
      // A PAT with no workspace (legacy token minted before scoping landed)
      // has nothing to fence against, so it is refused outright.
      const patWorkspaceId = resolved.workspaceId;
      if (!patWorkspaceId) {
        this.logger.warn(`401 PAT without workspace binding (user=${resolved.user.email})`);
        throw new UnauthorizedException(PAT_NO_WORKSPACE_MESSAGE);
      }
      const requested = explicitRequestedWorkspaceId(request);
      if (requested && requested !== patWorkspaceId) {
        this.logger.warn(
          `403 PAT workspace scope: token bound to ${patWorkspaceId} but request addressed ${requested} (user=${resolved.user.email})`,
        );
        throw new ForbiddenException('This token is not scoped to the requested workspace.');
      }
      // Make the PAT's workspace the request's effective claim so the GUC
      // chokepoint + @CurrentWorkspace resolve to it (a PAT has no JWT
      // claim of its own), and stash it where WorkspaceMembershipGuard
      // publishes the resolved workspace.
      (resolved.user as any).__workspaceClaim = patWorkspaceId;
      (request as any).workspaceId = patWorkspaceId;

      // PO-TOK-1 + PO-CDX30-A1: a PAT may only call routes mapped to a
      // resource it holds a scope on (read:resource for GET/HEAD/OPTIONS,
      // write:resource for anything else; unmapped routes are refused).
      // The production Reflector is unavailable in some DI graphs, so the
      // guard falls back to reading the metadata directly off the handler /
      // controller (the decorator stores it under the constructor + property
      // key, which `Reflect.getMetadata` resolves through the prototype chain).
      assertPatMayCall(context, request, resolved.token, (handler, klass) => {
        // The production Reflector is unavailable in some DI graphs (Jest
        // ESM build drops design:paramtypes so the Reflector is not
        // injected), and its `get` throws on an undefined target, so the
        // guard reads the decorator metadata directly off the controller +
        // handler name — the decorator stores it under
        // `defineMetadata(key, value, Constructor, 'method')`, which
        // `Reflect.getMetadata(Constructor, 'method')` resolves.
        try {
          const handlerName = (handler as { name?: string } | undefined)?.name;
          const targets: unknown[] = handler ? [handler, klass] : [klass];
          const reflector = this.reflector as
            | {
                getAllAndOverride: (key: string, t: unknown[]) => string | boolean | undefined;
              }
            | undefined;
          let resource: string | boolean | undefined;
          if (reflector && handler) {
            try {
              resource = reflector.getAllAndOverride(PAT_RESOURCE_KEY, targets);
            } catch {
              resource = undefined;
            }
          }
          if (resource === undefined && handlerName && klass) {
            resource = (Reflect as any).getMetadata(PAT_RESOURCE_KEY, klass, handlerName);
          }
          if (resource !== undefined) return resource as string | undefined;
          let exempt: string | boolean | undefined;
          if (reflector && handler) {
            try {
              exempt = reflector.getAllAndOverride(PAT_EXEMPT_KEY, targets);
            } catch {
              exempt = undefined;
            }
          }
          if (exempt === undefined && klass) {
            if (handlerName) {
              exempt = (Reflect as any).getMetadata(PAT_EXEMPT_KEY, klass, handlerName);
            }
            if (exempt === undefined) {
              exempt = (Reflect as any).getMetadata(PAT_EXEMPT_KEY, klass);
            }
          }
          return exempt === true ? null : undefined;
        } catch (e) {
          this.logger.error(`PAT route resolution failed: ${(e as Error).message}`, e as Error);
          return undefined;
        }
      });

      (resolved.user as any).__ucUid = resolved.user.keycloakId ?? resolved.user.id;
      (request as any).user = resolved.user;
      (request as any).pat = resolved.token;
      return true;
    }

    const result = await super.canActivate(context);
    return result instanceof Promise ? await result : (result as boolean);
  }

  /**
   * Passport owns the failure path for missing, expired, malformed, and
   * wrong-audience JWTs. Add the MCP discovery challenge before preserving
   * Passport/Nest's original exception and status behavior.
   */
  handleRequest(err: any, user: any, info: any, context: ExecutionContext, status?: any): any {
    if (err || !user) {
      const request = context.switchToHttp().getRequest<Request>();
      const response = context.switchToHttp().getResponse?.();
      if (response) {
        if (err instanceof NoWorkspaceAccessException) {
          setInsufficientScopeHeader(response);
        } else {
          setMcpUnauthorizedHeader(request, response, this.configService, hasBearerToken(request));
        }
      }
    }
    return super.handleRequest(err, user, info, context, status);
  }

  private async resolvePatService(): Promise<PatService> {
    if (!this.patService) {
      // strict:false because PatService lives in the same module as
      // this guard; without it ModuleRef can't find providers from
      // outside its declaring module context.
      this.patService = this.moduleRef.get(PatService, { strict: false });
    }
    return this.patService;
  }
}

function extractBearerToken(request: Request): string | null {
  const header = request.headers?.authorization ?? (request.headers as any)?.Authorization;
  if (typeof header !== 'string') return null;
  const [scheme, value] = header.split(/\s+/, 2);
  if (!scheme || !value) return null;
  if (scheme.toLowerCase() !== 'bearer') return null;
  return value.trim() || null;
}
