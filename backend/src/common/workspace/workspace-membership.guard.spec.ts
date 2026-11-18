import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { UserRole, WorkspaceRole } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { ProblemDocumentException } from '../http/problem-document';
import { PrismaService } from '../../prisma/prisma.service';
import { WorkspaceMembershipGuard } from './workspace-membership.guard';
import { MembershipService } from './membership.service';
import {
  billableRollupLive,
  provisioningEnabled,
  selfSignupDisabled,
  tenancyEnabled,
  timeTrackingEnabled,
} from './feature-flags';
import { WORKSPACE_WRITE_POLICY } from './workspace-write-policy.decorator';
import { SKIP_WORKSPACE_MEMBERSHIP_KEY } from './skip-workspace-membership.decorator';
import { GUEST_ACCESS_KEY } from './guest-access.decorator';

/**
 * Guard-level contract (SUITE-IDENTITY §D4):
 *   requested = explicit path/header  ??  validated token claim  ??  null
 * and the membership-checked result is stashed on req.workspaceId.
 *
 * The security-relevant case is the last one: when NEITHER an explicit target
 * nor a claim is present, the guard MUST pass `null` (not DEFAULT_WORKSPACE_ID)
 * so MembershipService.resolveAndAuthorize falls to the user's OWN default
 * membership — never a fabricated default the user may not belong to.
 */
describe('WorkspaceMembershipGuard', () => {
  let guard: WorkspaceMembershipGuard;
  let resolveAndAuthorize: jest.Mock;

  const RESOLVED = 'WS-RESOLVED';

  const ctxFor = (req: any, handler: any = () => undefined): ExecutionContext =>
    ({
      getType: () => 'http',
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => handler,
      getClass: () => class {},
    }) as unknown as ExecutionContext;

  beforeEach(() => {
    resolveAndAuthorize = jest.fn().mockResolvedValue(RESOLVED);
    guard = new WorkspaceMembershipGuard({
      resolveAndAuthorize,
      assertWorkspaceOpen: jest.fn().mockResolvedValue(undefined),
    } as unknown as MembershipService);
  });

  describe('federation actor and the workspace lock (PO-2)', () => {
    it('refuses a federation actor on a suspended workspace in the guard', async () => {
      const assertWorkspaceOpen = jest.fn().mockRejectedValue(new ForbiddenException('suspended'));
      const g = new WorkspaceMembershipGuard({
        resolveAndAuthorize,
        assertWorkspaceOpen,
      } as unknown as MembershipService);
      const req: any = { user: { id: 'u' }, federationActor: 'meeting-ops', workspaceId: 'WS-F' };
      await expect(g.canActivate(ctxFor(req))).rejects.toThrow(ForbiddenException);
      expect(assertWorkspaceOpen).toHaveBeenCalledWith('WS-F');
      expect(resolveAndAuthorize).not.toHaveBeenCalled();
    });

    it('lets a federation actor through on an open workspace, without a membership check', async () => {
      const req: any = { user: { id: 'u' }, federationActor: 'meeting-ops', workspaceId: 'WS-F' };
      await expect(guard.canActivate(ctxFor(req))).resolves.toBe(true);
      expect(resolveAndAuthorize).not.toHaveBeenCalled();
    });
  });

  it('throws (not 401-masking) when there is no authenticated user', async () => {
    await expect(guard.canActivate(ctxFor({}))).rejects.toThrow(ForbiddenException);
    expect(resolveAndAuthorize).not.toHaveBeenCalled();
  });

  it('uses an explicit X-Workspace-Id header as the requested workspace', async () => {
    const req: any = {
      user: { id: 'u', __workspaceClaim: 'WS-CLAIM' },
      headers: { 'x-workspace-id': 'WS-HEADER' },
    };
    await expect(guard.canActivate(ctxFor(req))).resolves.toBe(true);
    expect(resolveAndAuthorize).toHaveBeenCalledWith(req.user, 'WS-HEADER');
    expect(req.workspaceId).toBe(RESOLVED);
  });

  it('uses a path param as the requested workspace', async () => {
    const req: any = {
      user: { id: 'u' },
      params: { workspaceId: 'WS-PARAM' },
    };
    await expect(guard.canActivate(ctxFor(req))).resolves.toBe(true);
    expect(resolveAndAuthorize).toHaveBeenCalledWith(req.user, 'WS-PARAM');
  });

  it('explicit target takes precedence over the token claim', async () => {
    const req: any = {
      user: { id: 'u', __workspaceClaim: 'WS-CLAIM' },
      headers: { 'x-workspace-id': 'WS-HEADER' },
    };
    await guard.canActivate(ctxFor(req));
    expect(resolveAndAuthorize).toHaveBeenCalledWith(req.user, 'WS-HEADER');
  });

  it('falls back to the validated token claim when there is no explicit target', async () => {
    const req: any = { user: { id: 'u', __workspaceClaim: 'WS-CLAIM' } };
    await guard.canActivate(ctxFor(req));
    expect(resolveAndAuthorize).toHaveBeenCalledWith(req.user, 'WS-CLAIM');
  });

  it('passes null (NOT a default id) when neither explicit target nor claim is present', async () => {
    const req: any = { user: { id: 'u' } };
    await guard.canActivate(ctxFor(req));
    expect(resolveAndAuthorize).toHaveBeenCalledWith(req.user, null);
  });

  // Global-guard opt-out (@SkipWorkspaceMembership). When the guard runs as a
  // global APP_GUARD it must honor the metadata flag — so a public/federation
  // route is NOT membership-gated (and never trips the no-user 403 above).
  describe('global opt-out via @SkipWorkspaceMembership', () => {
    const guardWithReflector = (skip: boolean) => {
      const reflector = {
        getAllAndOverride: jest.fn().mockReturnValue(skip),
      } as unknown as Reflector;
      return new WorkspaceMembershipGuard(
        {
          resolveAndAuthorize,
          assertWorkspaceOpen: jest.fn().mockResolvedValue(undefined),
        } as unknown as MembershipService,
        reflector,
      );
    };

    it('returns true WITHOUT resolving membership when the route opts out', async () => {
      const g = guardWithReflector(true);
      // No user on the request — would normally 403; the opt-out short-circuits.
      await expect(g.canActivate(ctxFor({}))).resolves.toBe(true);
      expect(resolveAndAuthorize).not.toHaveBeenCalled();
    });

    it('still enforces membership when the route does NOT opt out', async () => {
      const g = guardWithReflector(false);
      const req: any = { user: { id: 'u' } };
      await expect(g.canActivate(ctxFor(req))).resolves.toBe(true);
      expect(resolveAndAuthorize).toHaveBeenCalledWith(req.user, null);
    });
  });

  describe('suspended and archived workspaces', () => {
    let assertWorkspaceOpen: jest.Mock;
    let assertCanWrite: jest.Mock;
    let lifecycleGuard: WorkspaceMembershipGuard;

    const reflectorFor = (policy?: string) =>
      ({
        getAllAndOverride: (key: string) => {
          if (key === SKIP_WORKSPACE_MEMBERSHIP_KEY) return false;
          if (key === WORKSPACE_WRITE_POLICY) return policy;
          return undefined;
        },
      }) as unknown as Reflector;

    beforeEach(() => {
      assertWorkspaceOpen = jest.fn().mockResolvedValue(undefined);
      assertCanWrite = jest.fn().mockResolvedValue(undefined);
      lifecycleGuard = new WorkspaceMembershipGuard(
        {
          resolveAndAuthorize,
          assertWorkspaceOpen,
          assertCanWrite,
        } as unknown as MembershipService,
        reflectorFor(),
      );
    });

    it('refuses a read when the workspace is suspended (workspace_suspended)', async () => {
      const problem = new ProblemDocumentException({
        type: 'https://example.com/problems/workspace-suspended',
        title: 'Workspace is suspended',
        status: 403,
        detail: 'Workspace WS-RESOLVED is suspended.',
        code: 'workspace_suspended',
        workspace_id: RESOLVED,
        workspace_status: 'suspended',
      });
      assertWorkspaceOpen.mockRejectedValue(problem);
      const req: any = { method: 'GET', user: { id: 'u' } };
      await expect(lifecycleGuard.canActivate(ctxFor(req))).rejects.toBe(problem);
      expect(assertWorkspaceOpen).toHaveBeenCalledWith(RESOLVED);
      expect(req.workspaceId).toBeUndefined();
    });

    it('refuses a write when the workspace is suspended and never reaches the role check', async () => {
      const problem = new ProblemDocumentException({
        type: 'https://example.com/problems/workspace-suspended',
        title: 'Workspace is suspended',
        status: 403,
        detail: 'Workspace WS-RESOLVED is suspended.',
        code: 'workspace_suspended',
        workspace_id: RESOLVED,
        workspace_status: 'suspended',
      });
      assertWorkspaceOpen.mockRejectedValue(problem);
      const req: any = { method: 'POST', user: { id: 'u', role: 'STAFF' } };
      await expect(lifecycleGuard.canActivate(ctxFor(req))).rejects.toBe(problem);
      expect(assertCanWrite).not.toHaveBeenCalled();
    });

    it('allows a read when the workspace is open', async () => {
      const req: any = { method: 'GET', user: { id: 'u' } };
      await expect(lifecycleGuard.canActivate(ctxFor(req))).resolves.toBe(true);
      expect(assertWorkspaceOpen).toHaveBeenCalledWith(RESOLVED);
      expect(req.workspaceId).toBe(RESOLVED);
    });

    it('does not apply the lifecycle refusal to a personal write', async () => {
      lifecycleGuard = new WorkspaceMembershipGuard(
        {
          resolveAndAuthorize,
          assertWorkspaceOpen,
          assertCanWrite,
        } as unknown as MembershipService,
        reflectorFor('personal'),
      );
      const req: any = { method: 'POST', user: { id: 'u' } };
      await expect(lifecycleGuard.canActivate(ctxFor(req))).resolves.toBe(true);
      expect(assertWorkspaceOpen).not.toHaveBeenCalled();
      expect(assertCanWrite).not.toHaveBeenCalled();
    });
  });

  describe('routes a project guest may write (task ed38db55)', () => {
    const reflectorWith = (guestAccess: unknown) =>
      ({
        getAllAndOverride: (key: string) => {
          if (key === SKIP_WORKSPACE_MEMBERSHIP_KEY) return false;
          if (key === GUEST_ACCESS_KEY) return guestAccess;
          return undefined;
        },
      }) as unknown as Reflector;
    const build = (guestAccess: unknown) => {
      const assertCanWrite = jest.fn().mockResolvedValue(undefined);
      const assertCanWriteProjectScoped = jest.fn().mockResolvedValue(undefined);
      const routeGuard = new WorkspaceMembershipGuard(
        {
          resolveAndAuthorize,
          assertWorkspaceOpen: jest.fn().mockResolvedValue(undefined),
          assertCanWrite,
          assertCanWriteProjectScoped,
        } as unknown as MembershipService,
        reflectorWith(guestAccess),
      );
      return { routeGuard, assertCanWrite, assertCanWriteProjectScoped };
    };
    const write: any = () => ({ method: 'POST', user: { id: 'u', role: 'STAFF' } });
    const target = { kind: 'task', from: 'param', key: 'id' };

    it('uses the project-scoped floor only for a marked write with a target', async () => {
      for (const scope of ['project', 'project-manager']) {
        const { routeGuard, assertCanWrite, assertCanWriteProjectScoped } = build({
          scope,
          target,
          write: true,
        });
        await expect(routeGuard.canActivate(ctxFor(write()))).resolves.toBe(true);
        expect(assertCanWriteProjectScoped).toHaveBeenCalledWith(expect.anything(), RESOLVED);
        expect(assertCanWrite).not.toHaveBeenCalled();
      }
    });

    it.each([
      ['an unmarked route', undefined],
      ['a guest-readable list', { scope: 'project' }],
      ['a read target without write', { scope: 'project', target }],
      ['write without a target', { scope: 'project', write: true }],
      ['a self route', { scope: 'self', target, write: true }],
      ['the tools route', { scope: 'tools', target, write: true }],
    ])('keeps the MEMBER floor for %s', async (_label, guestAccess) => {
      const { routeGuard, assertCanWrite, assertCanWriteProjectScoped } = build(guestAccess);
      await expect(routeGuard.canActivate(ctxFor(write()))).resolves.toBe(true);
      expect(assertCanWrite).toHaveBeenCalledWith(expect.anything(), RESOLVED);
      expect(assertCanWriteProjectScoped).not.toHaveBeenCalled();
    });
  });

  it('allows an active workspace write when every flag is off', async () => {
    const flagKeys = [
      'PROJECT_OPS_TENANCY_ENABLED',
      'PROVISIONING_ENABLED',
      'SELF_SIGNUP_DISABLED',
      'TIME_TRACKING_ENABLED',
      'BILLABLE_ROLLUP_LIVE',
    ] as const;
    const previous = new Map(flagKeys.map((key) => [key, process.env[key]]));
    for (const key of flagKeys) process.env[key] = 'false';

    try {
      expect(tenancyEnabled()).toBe(false);
      expect(provisioningEnabled()).toBe(false);
      expect(selfSignupDisabled()).toBe(false);
      expect(timeTrackingEnabled()).toBe(false);
      expect(billableRollupLive()).toBe(false);

      const workspaceId = '11111111-1111-4111-8111-111111111111';
      const findUnique = jest.fn().mockResolvedValue({ status: 'active' });
      const membershipLookup = jest.fn(() => {
        throw new Error('tenancy-off write must not consult membership');
      });
      const config = {
        get: (key: string, fallback?: string) =>
          key === 'PROJECT_OPS_TENANCY_ENABLED' ? 'false' : fallback,
      } as unknown as ConfigService;
      const membership = new MembershipService(
        {
          workspace: { findUnique },
          membership: {
            findUnique: membershipLookup,
            findMany: membershipLookup,
            findFirst: membershipLookup,
          },
        } as unknown as PrismaService,
        config,
      );
      const activeGuard = new WorkspaceMembershipGuard(membership, {
        getAllAndOverride: () => undefined,
      } as unknown as Reflector);
      const req: any = {
        method: 'POST',
        user: { id: 'u', role: 'STAFF' },
        headers: { 'x-workspace-id': workspaceId },
      };

      await expect(activeGuard.canActivate(ctxFor(req))).resolves.toBe(true);
      expect(req.workspaceId).toBe(workspaceId);
      expect(findUnique).toHaveBeenCalledWith({
        where: { id: workspaceId },
        select: { status: true },
      });
      expect(membershipLookup).not.toHaveBeenCalled();
    } finally {
      for (const key of flagKeys) {
        const value = previous.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

/**
 * Effective role stamping: once the workspace is resolved, the guard reads the
 * caller's membership there and stamps `__workspaceRole` + `__effectiveRole`
 * on the request user, so RolesGuard and the services see a workspace OWNER
 * who is STAFF globally as an ADMIN of THIS workspace.
 */
describe('WorkspaceMembershipGuard effective role stamp', () => {
  const ctxFor = (req: any): ExecutionContext =>
    ({
      getType: () => 'http',
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => () => undefined,
      getClass: () => class {},
    }) as unknown as ExecutionContext;

  function make(opts: {
    tenancy: boolean;
    workspaceRole: WorkspaceRole | null;
    workspaceActive?: boolean;
  }) {
    const projectCaller = jest.fn(async (user: any) => ({
      id: user.id,
      role: user.role,
      userKey: user.id,
      workspaceRole: opts.workspaceRole,
      workspaceActive: opts.workspaceActive ?? true,
    }));
    const guard = new WorkspaceMembershipGuard({
      assertWorkspaceOpen: jest.fn().mockResolvedValue(undefined),
      resolveAndAuthorize: jest.fn().mockResolvedValue('WS-A'),
      isTenancyEnabled: () => opts.tenancy,
      projectCaller,
    } as unknown as MembershipService);
    return { guard, projectCaller };
  }

  it('stamps ADMIN for a STAFF user who is OWNER of the resolved workspace', async () => {
    const { guard, projectCaller } = make({ tenancy: true, workspaceRole: WorkspaceRole.OWNER });
    const req: any = { user: { id: 'owner', role: UserRole.STAFF }, method: 'GET' };
    await expect(guard.canActivate(ctxFor(req))).resolves.toBe(true);
    expect(projectCaller).toHaveBeenCalledWith(req.user, 'WS-A');
    expect(req.user.__workspaceRole).toBe(WorkspaceRole.OWNER);
    expect(req.user.__effectiveRole).toBe(UserRole.ADMIN);
    expect(req.user.role).toBe(UserRole.STAFF);
  });

  it('leaves a MEMBER at their global role, and a suspended workspace grants nothing', async () => {
    const member = make({ tenancy: true, workspaceRole: WorkspaceRole.MEMBER });
    const req: any = { user: { id: 'm', role: UserRole.STAFF }, method: 'GET' };
    await member.guard.canActivate(ctxFor(req));
    expect(req.user.__effectiveRole).toBe(UserRole.STAFF);

    const paused = make({
      tenancy: true,
      workspaceRole: WorkspaceRole.OWNER,
      workspaceActive: false,
    });
    const req2: any = { user: { id: 'o', role: UserRole.STAFF }, method: 'GET' };
    await paused.guard.canActivate(ctxFor(req2));
    expect(req2.user.__workspaceRole).toBeNull();
    expect(req2.user.__effectiveRole).toBe(UserRole.STAFF);
  });

  it('does not consult the membership while tenancy is off', async () => {
    const { guard, projectCaller } = make({ tenancy: false, workspaceRole: WorkspaceRole.OWNER });
    const req: any = { user: { id: 'owner', role: UserRole.STAFF }, method: 'GET' };
    await guard.canActivate(ctxFor(req));
    expect(projectCaller).not.toHaveBeenCalled();
    expect(req.user.__effectiveRole).toBeUndefined();
  });
});
