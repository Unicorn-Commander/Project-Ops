import { Prisma, User, UserRole } from '@prisma/client';

/**
 * Which projects a user may READ inside one workspace.
 *
 * One rule, shared by every "open a project by id" and "list things that hang
 * off a project" read path, so a narrower list can never be bypassed by asking
 * for the row directly. Call it with the result of
 * `MembershipService.hasManagementRole(user, workspaceId)`.
 *
 *  - ADMIN / MANAGER (global role), or STAFF holding a workspace management
 *    role (OWNER / ADMIN / MANAGER): every project in the workspace.
 *  - STAFF: projects they are assigned to, created, or hold a task on.
 *  - CLIENT: projects they created or are the contact on.
 *
 * The workspace fence itself is NOT part of this filter: callers run inside
 * the workspace RLS transaction, and this only narrows within it.
 */
export function canReadAllProjects(user: Pick<User, 'role'>, hasManagementRole: boolean): boolean {
  if (user.role === UserRole.ADMIN || user.role === UserRole.MANAGER) return true;
  return user.role === UserRole.STAFF && hasManagementRole;
}

export function projectReadWhere(
  user: Pick<User, 'id' | 'role'>,
  hasManagementRole: boolean,
): Prisma.ProjectWhereInput {
  if (canReadAllProjects(user, hasManagementRole)) return {};
  if (user.role === UserRole.STAFF) {
    return {
      OR: [
        { assignedToId: user.id },
        { createdById: user.id },
        { tasks: { some: { assignedToId: user.id } } },
      ],
    };
  }
  // CLIENT, and any role this code does not know: the narrowest rule.
  return {
    OR: [{ createdById: user.id }, { contact: { userId: user.id } }],
  };
}
