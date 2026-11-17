import { User, UserRole, WorkspaceRole } from '@prisma/client';

/**
 * The EFFECTIVE app role of a caller inside ONE workspace.
 *
 * `User.role` is global (one value for every workspace the account belongs
 * to). Until this change every Ops-Center org OWNER was minted a global
 * `UserRole.ADMIN` at JIT sign-in, so every paying customer was an ADMIN
 * everywhere, including inside the operator workspace and on every
 * `@Roles(UserRole.ADMIN)` route that touches shared state. Owners are now
 * `STAFF` globally and carry their authority in their workspace membership
 * (`WorkspaceRole.OWNER`).
 *
 * This helper is how the rest of the app keeps working for them: the
 * membership guard resolves the caller's workspace, reads their membership
 * role there, and stamps `__workspaceRole` + `__effectiveRole` on `req.user`.
 * `RolesGuard` and every service that branches on ADMIN / MANAGER read the
 * effective role, so a workspace OWNER (or workspace ADMIN) is an app ADMIN in
 * THAT workspace and nothing more anywhere else.
 *
 * Rules:
 *  - a global ADMIN stays ADMIN (instance operators; they keep the global role);
 *  - a CLIENT is never raised (portal identity, VIEWER membership);
 *  - OWNER / ADMIN membership -> ADMIN; MANAGER membership -> MANAGER;
 *  - anything else (MEMBER, VIEWER, GUEST, no membership, tenancy off) keeps
 *    the global role.
 *
 * Instance-operator surfaces (OperatorUsersController, EmailController) are
 * fenced by InstanceOperatorGuard on the WORKSPACE, so an effective ADMIN in a
 * customer workspace still cannot reach them.
 */

/** Request-scoped, never persisted. Set by WorkspaceMembershipGuard. */
export type WithEffectiveRole = User & {
  __workspaceRole?: WorkspaceRole | null;
  __effectiveRole?: UserRole;
};

const RANK: Record<UserRole, number> = {
  [UserRole.CLIENT]: 0,
  [UserRole.STAFF]: 1,
  [UserRole.MANAGER]: 2,
  [UserRole.ADMIN]: 3,
};

/** Pure rule: the app role `globalRole` becomes with `workspaceRole` in the active workspace. */
export function effectiveUserRole(
  globalRole: UserRole,
  workspaceRole: WorkspaceRole | null | undefined,
): UserRole {
  if (globalRole === UserRole.ADMIN || globalRole === UserRole.CLIENT) return globalRole;
  let raised: UserRole | null = null;
  if (workspaceRole === WorkspaceRole.OWNER || workspaceRole === WorkspaceRole.ADMIN) {
    raised = UserRole.ADMIN;
  } else if (workspaceRole === WorkspaceRole.MANAGER) {
    raised = UserRole.MANAGER;
  }
  if (raised && RANK[raised] > RANK[globalRole]) return raised;
  return globalRole;
}

/**
 * The effective role of a request user: the stamped value when the membership
 * guard ran, else the global role (non-HTTP paths, tenancy off, test doubles).
 */
export function effectiveRoleOf(user: Pick<User, 'role'> & Partial<WithEffectiveRole>): UserRole {
  return user.__effectiveRole ?? user.role;
}

export function isEffectiveAdmin(user: Pick<User, 'role'> & Partial<WithEffectiveRole>): boolean {
  return effectiveRoleOf(user) === UserRole.ADMIN;
}

export function isEffectiveManagerOrAdmin(
  user: Pick<User, 'role'> & Partial<WithEffectiveRole>,
): boolean {
  const role = effectiveRoleOf(user);
  return role === UserRole.ADMIN || role === UserRole.MANAGER;
}

/**
 * Stamp the effective role for `workspaceRole` onto `user` (mutates the
 * request user, like JwtStrategy's `__workspaceClaim`). Returns the stamped role.
 */
export function stampEffectiveRole(
  user: Partial<WithEffectiveRole> & Pick<User, 'role'>,
  workspaceRole: WorkspaceRole | null | undefined,
): UserRole {
  const effective = effectiveUserRole(user.role, workspaceRole);
  user.__workspaceRole = workspaceRole ?? null;
  user.__effectiveRole = effective;
  return effective;
}
