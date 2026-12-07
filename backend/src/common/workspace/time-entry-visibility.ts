import { Prisma, User, UserRole } from '@prisma/client';
import { effectiveRoleOf, WithEffectiveRole } from './effective-role';

/**
 * Workspace + role scoping for TimeEntry queries. Mirrors the project
 * visibility model (see buildVisibilityFilter in mcp.tools.ts) but expressed
 * against TimeEntry, and always pinned to the active workspace. Roles are the
 * EFFECTIVE ones (effective-role.ts): a workspace OWNER who is STAFF globally
 * reads as ADMIN here.
 *
 *   ADMIN / MANAGER : every entry in the workspace
 *   STAFF           : their own entries, plus entries on projects they
 *                     created or are assigned to
 *   CLIENT          : entries on projects where they are the linked contact
 *                     (read-only; cost/margin is additionally redacted on the
 *                     way out — see redactCost*)
 */
export function buildTimeEntryVisibilityFilter(
  user: Pick<User, 'id' | 'role'> & Partial<WithEffectiveRole>,
  workspaceId: string,
): Prisma.TimeEntryWhereInput {
  const base: Prisma.TimeEntryWhereInput = { workspaceId };
  // The effective role in the active workspace: a workspace OWNER / ADMIN /
  // MANAGER membership counts, a global ADMIN still does.
  const role = effectiveRoleOf(user);

  if (role === UserRole.ADMIN || role === UserRole.MANAGER) {
    return base;
  }

  if (role === UserRole.STAFF) {
    return {
      ...base,
      OR: [
        { userId: user.id },
        { project: { OR: [{ assignedToId: user.id }, { createdById: user.id }] } },
      ],
    };
  }

  // CLIENT — only entries on their own projects, never others'.
  return {
    ...base,
    project: { OR: [{ contactId: user.id }, { contact: { userId: user.id } }] },
  };
}

/** A malformed entry must not load a project or task from another workspace. */
export function timeEntryRelationFence(workspaceId: string): Prisma.TimeEntryWhereInput {
  return {
    project: { workspaceId },
    OR: [{ taskId: null }, { task: { workspaceId } }],
  };
}

// Fields that reveal internal cost / margin. CLIENT users must NEVER see them.
const COST_FIELDS = ['costRateApplied'] as const;

/**
 * Strip cost/margin fields from a time entry when the viewer is a CLIENT.
 * Returns a shallow copy; non-CLIENT roles get the object unchanged.
 */
export function redactCost<T extends Record<string, any>>(entry: T, role: UserRole): T {
  if (role !== UserRole.CLIENT || !entry) return entry;
  const copy: Record<string, any> = { ...entry };
  for (const f of COST_FIELDS) delete copy[f];
  return copy as T;
}

export function redactCostMany<T extends Record<string, any>>(entries: T[], role: UserRole): T[] {
  if (role !== UserRole.CLIENT) return entries;
  return entries.map((e) => redactCost(e, role));
}
