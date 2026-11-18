import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Optional,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { User, UserRole } from '@prisma/client';
import { WORKSPACE_WRITE_POLICY, WorkspaceWritePolicy } from './workspace-write-policy.decorator';
import { MembershipService } from './membership.service';
import { explicitRequestedWorkspaceId, WithWorkspaceClaim } from './workspace.util';
import { SKIP_WORKSPACE_MEMBERSHIP_KEY } from './skip-workspace-membership.decorator';
import { setInsufficientScopeHeader } from '../../auth/oauth-discovery/mcp-auth-header';
import { NoWorkspaceAccessException } from '../../auth/no-workspace-access.exception';
import { GUEST_ACCESS_KEY, GuestAccessMeta } from './guest-access.decorator';
import { stampEffectiveRole } from './effective-role';

/**
 * Gate for workspace-scoped routes (SUITE-IDENTITY §D4/§D5).
 *
 * Addressing precedence for the requested workspace (D4):
 *   path param `workspaceId`/`workspace_id` → `X-Workspace-Id` header →
 *   `workspace_id` claim (surfaced as req.user.__workspaceClaim).
 *
 * Membership checks are gated by PROJECT_OPS_TENANCY_ENABLED (default OFF)
 * inside MembershipService.resolveAndAuthorize:
 *   - OFF: resolves to the requested or default workspace and does not throw.
 *   - ON : 403 unless the user has an active Membership in the resolved
 *          workspace; the resolved id is stashed on `req.workspaceId` for
 *          handlers / the GUC chokepoint to consume.
 *
 * Every request (reads included) is refused with a 403 problem document
 * (`workspace_suspended` / `workspace_archived`) when the resolved workspace
 * row is suspended, archived, or deleting, including while tenancy is off.
 * `@WorkspaceWritePolicy('personal')` stays allowed.
 *
 * GLOBAL by default (registered as an APP_GUARD in AppModule) so a new
 * controller cannot silently skip the membership 403 by forgetting to wire it.
 * Routes that legitimately have no human-workspace membership opt OUT with
 * `@SkipWorkspaceMembership()` (auth/health/version + the federation ingest
 * route). The guard remains safe to ALSO list per-route via @UseGuards (several
 * controllers do): a second pass is idempotent — it re-resolves the same
 * workspace and re-stashes the same `req.workspaceId`.
 *
 * Ordering note: as a global guard it runs BEFORE controller/route guards, so
 * it relies on the global JwtAuthGuard (also an APP_GUARD, registered ahead of
 * it) having already populated `req.user`. The `triage/ingest` federation route
 * MUST be opted out, because its per-route FederationActorGuard (which stamps
 * the federation actor + workspace) runs AFTER this global guard.
 */
@Injectable()
export class WorkspaceMembershipGuard implements CanActivate {
  constructor(
    private readonly membership: MembershipService,
    // Optional so direct instantiation (unit tests) without a Reflector still
    // works; in DI Nest always provides it. Absent reflector => never skip.
    @Optional() private readonly reflector?: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // As a GLOBAL guard this also fires on non-HTTP execution contexts
    // (@SubscribeMessage WebSocket handlers), where there is no HTTP request to
    // resolve a workspace from. WS clients are authed at connection time by the
    // gateway; skip cleanly here (matches the global JwtAuthGuard + ThrottlerGuard).
    if (context.getType() !== 'http') {
      return true;
    }

    // Explicit opt-out (@SkipWorkspaceMembership) — checked first so a public /
    // federation route never trips the no-user branch below.
    const skip =
      this.reflector?.getAllAndOverride<boolean>(SKIP_WORKSPACE_MEMBERSHIP_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? false;
    if (skip) {
      return true;
    }

    const req = context.switchToHttp().getRequest();
    const user: (User & Partial<WithWorkspaceClaim>) | undefined = req?.user;
    if (!user) {
      // No authenticated user — let the auth guard own this; don't mask a 401.
      throw new ForbiddenException('Authentication required.');
    }

    // A trusted federation actor has already been authorized by
    // FederationActorGuard (actor allow-list + route scope), which stamped the
    // Brigade-vouched tenant onto req.workspaceId. Such an actor is NOT a
    // member of any workspace (by design — least privilege); skip the human D5
    // membership check for it. Humans never set req.federationActor, so the
    // membership path below is unchanged for every real user.
    if (req.federationActor && req.workspaceId) {
      // The lock applies to a federation actor too (handlers keep their own
      // check as well): a suspended or archived workspace is closed to it.
      const fedPolicy = this.reflector?.getAllAndOverride<WorkspaceWritePolicy>(
        WORKSPACE_WRITE_POLICY,
        [context.getHandler(), context.getClass()],
      );
      if (fedPolicy !== 'personal') {
        await this.membership.assertWorkspaceOpen(req.workspaceId);
      }
      return true;
    }

    // D4 precedence: explicit path param / X-Workspace-Id header wins; else the
    // validated token claim. When NEITHER is present we pass null (NOT
    // DEFAULT_WORKSPACE_ID) so resolveAndAuthorize falls to the user's DEFAULT
    // membership — a claimless client/operator lands in their OWN workspace,
    // never a fabricated default they may not belong to (e.g. Shafen → GFL, a
    // portal CLIENT → their workspace), which previously 403'd.
    const requested = explicitRequestedWorkspaceId(req) ?? user.__workspaceClaim ?? null;

    let resolved: string;
    try {
      resolved = await this.membership.resolveAndAuthorize(user, requested);
    } catch (error) {
      // MembershipService predates the verified/no-workspace response contract;
      // translate only its unprovisioned-user branch and leave other workspace
      // authorization failures (for example, a wrong explicit target) intact.
      const response = error instanceof ForbiddenException ? error.getResponse() : null;
      const message = typeof response === 'string' ? response : (response as any)?.message;
      if (message === 'No workspace access for this user.') {
        const httpResponse = context.switchToHttp().getResponse?.();
        if (httpResponse) setInsufficientScopeHeader(httpResponse);
        throw new NoWorkspaceAccessException();
      }
      throw error;
    }
    const policy = this.reflector?.getAllAndOverride<WorkspaceWritePolicy>(WORKSPACE_WRITE_POLICY, [
      context.getHandler(),
      context.getClass(),
    ]);
    // A suspended, archived, or deleting workspace is closed to every
    // workspace-scoped request, reads included (403 workspace_suspended /
    // workspace_archived). Personal account actions (password, notification
    // prefs, API tokens) stay available so the user can still manage their own
    // account. The operator workspace is exempt inside the membership service.
    if (policy !== 'personal') {
      await this.membership.assertWorkspaceOpen(resolved);
    }
    // EFFECTIVE ROLE: `User.role` is global, and since customer org owners are
    // no longer minted a global ADMIN their authority is the membership row in
    // THIS workspace. Read it once here (the same ACTIVE-membership + active
    // workspace rule `hasManagementRole` applies; null while tenancy is off)
    // and stamp `__effectiveRole` on the request user for RolesGuard and the
    // services. A test double without `projectCaller` leaves the global role.
    await this.stampEffectiveRole(user, resolved);
    const method = String(req.method || 'GET').toUpperCase();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      if (policy === 'client-portal') {
        if (user.role !== UserRole.CLIENT)
          throw new ForbiddenException('Client portal participation requires a client identity.');
      } else if (policy !== 'personal' && policy !== 'mcp') {
        // A route a project GUEST may write to (task and comment writes) keeps
        // the MEMBER floor for every existing role and additionally lets an
        // active GUEST reach GuestAccessGuard, which checks the guest's role on
        // the target project. Every other route is unchanged.
        const guestAccess = this.reflector?.getAllAndOverride<GuestAccessMeta | undefined>(
          GUEST_ACCESS_KEY,
          [context.getHandler(), context.getClass()],
        );
        const guestWritable =
          guestAccess?.write === true &&
          !!guestAccess.target &&
          (guestAccess.scope === 'project' || guestAccess.scope === 'project-manager');
        if (guestWritable) {
          await this.membership.assertCanWriteProjectScoped(user, resolved);
        } else {
          await this.membership.assertCanWrite(user, resolved);
        }
      }
    }
    // Stash for downstream handlers + the withWorkspace GUC chokepoint.
    req.workspaceId = resolved;
    return true;
  }

  private async stampEffectiveRole(user: User, workspaceId: string): Promise<void> {
    const membership = this.membership as Partial<MembershipService>;
    if (typeof membership.projectCaller !== 'function') return;
    // Tenancy off: no membership rows to consult (and none may be consulted);
    // the global role is the effective role, exactly as before.
    if (typeof membership.isTenancyEnabled === 'function' && !membership.isTenancyEnabled()) {
      return;
    }
    const caller = await membership.projectCaller(user, workspaceId);
    stampEffectiveRole(user, caller.workspaceActive ? caller.workspaceRole : null);
  }
}
