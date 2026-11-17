import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  MembershipStatus,
  Prisma,
  ProjectRole,
  User,
  UserRole,
  WorkspaceRole,
} from '@prisma/client';

/**
 * Who is asking, as far as project visibility is concerned. Built once per
 * call by `MembershipService.projectCaller(user, workspaceId)` from the
 * caller's global role and their membership row in THIS workspace.
 */
export interface ProjectCaller {
  /** `User.id`. */
  id: string;
  /** The global (app-wide) role. */
  role: UserRole;
  /** The membership key: `User.keycloakId ?? User.id`, as in `memberships.userKey`. */
  userKey: string;
  /**
   * The workspace role this rule honours:
   *  - GUEST whenever the membership row says GUEST, whatever its status and
   *    whether or not tenancy is switched on (fail closed);
   *  - otherwise the role of an ACTIVE membership while tenancy is on;
   *  - otherwise null (tenancy off, no membership, or a membership that is not
   *    active).
   */
  workspaceRole: WorkspaceRole | null;
  /** True when the workspace row's lifecycle status is `active`. */
  workspaceActive: boolean;
}

type MembershipForCaller = {
  role: WorkspaceRole;
  status: MembershipStatus;
  workspace?: { status: string } | null;
} | null;

/** Pure half of `MembershipService.projectCaller`, so the rule is unit-testable. */
export function projectCallerFrom(
  user: Pick<User, 'id' | 'role' | 'keycloakId'>,
  membership: MembershipForCaller,
  tenancyEnabled: boolean,
): ProjectCaller {
  const base = {
    id: user.id,
    role: user.role,
    userKey: user.keycloakId ?? user.id,
    workspaceActive: membership?.workspace?.status === 'active',
  };
  if (membership?.role === WorkspaceRole.GUEST) {
    return { ...base, workspaceRole: WorkspaceRole.GUEST };
  }
  if (!tenancyEnabled || membership?.status !== MembershipStatus.ACTIVE) {
    return { ...base, workspaceRole: null };
  }
  return { ...base, workspaceRole: membership.role };
}

/** A workspace GUEST: sees only the projects that hold a row for them. */
export function isGuest(caller: Pick<ProjectCaller, 'workspaceRole'>): boolean {
  return caller.workspaceRole === WorkspaceRole.GUEST;
}

/** "This caller has a `project_members` row on the project." */
export function projectMembershipWhere(
  caller: Pick<ProjectCaller, 'userKey'>,
): Prisma.ProjectWhereInput {
  return { members: { some: { userKey: caller.userKey } } };
}

const READ_ALL_WORKSPACE_ROLES: readonly WorkspaceRole[] = [
  WorkspaceRole.OWNER,
  WorkspaceRole.ADMIN,
  WorkspaceRole.MANAGER,
  // Decision A (task ed38db55): a workspace VIEWER reads every project.
  WorkspaceRole.VIEWER,
];

/**
 * May this caller read EVERY project of the workspace?
 *
 * The GUEST test comes first and nothing after it can undo it: a GUEST is
 * never read-all, whatever their global role is.
 */
export function canReadAllProjects(caller: ProjectCaller): boolean {
  if (isGuest(caller)) return false;
  // Global ADMIN / MANAGER read every project of a workspace they are a member
  // of. The approved design moves this to the workspace role alone, but agent
  // lanes hold a global role with a plain MEMBER membership and rely on it
  // today. Do not remove this line before checking, on each ring, which users
  // would lose projects (global ADMIN/MANAGER whose membership is MEMBER).
  if (caller.role === UserRole.ADMIN || caller.role === UserRole.MANAGER) return true;
  // A portal CLIENT is given a VIEWER membership (suite role map), so the
  // workspace-role branch must stay limited to STAFF or every client would
  // read every project.
  if (caller.role !== UserRole.STAFF) return false;
  return (
    caller.workspaceActive &&
    caller.workspaceRole !== null &&
    READ_ALL_WORKSPACE_ROLES.includes(caller.workspaceRole)
  );
}

/**
 * The caller's own relation to a project, for a caller who is neither a GUEST
 * nor read-all. A read path that predates this rule and uses a narrower
 * relation passes its own here, so adopting the helper neither narrows nor
 * widens what a plain member gets on that path.
 */
export interface OwnProjectRelation {
  staff?: (caller: ProjectCaller) => Prisma.ProjectWhereInput[];
  client?: (caller: ProjectCaller) => Prisma.ProjectWhereInput[];
}

const STAFF_RELATION = (caller: ProjectCaller): Prisma.ProjectWhereInput[] => [
  { assignedToId: caller.id },
  { createdById: caller.id },
  { tasks: { some: { assignedToId: caller.id } } },
];

const CLIENT_RELATION = (caller: ProjectCaller): Prisma.ProjectWhereInput[] => [
  { createdById: caller.id },
  { contact: { userId: caller.id } },
];

/**
 * Which projects a caller may READ inside one workspace. THE rule: every read
 * path that returns a project, or something that hangs off one, goes through
 * this function (or through `fenceLegacyProjectWhere` / `guestProjectFence`
 * below, which share its GUEST and `project_members` decisions), so REST and
 * MCP cannot drift and a narrower list can never be bypassed by asking for
 * the row directly.
 *
 *  - Workspace GUEST: only projects with a `project_members` row for them.
 *  - Global ADMIN / MANAGER: every project.
 *  - STAFF with workspace OWNER / ADMIN / MANAGER / VIEWER: every project.
 *  - STAFF otherwise (workspace MEMBER): projects they are assigned to,
 *    created, hold a task on, or have a `project_members` row on.
 *  - CLIENT, and any role this code does not know: projects they created or
 *    are the contact on, or have a `project_members` row on.
 *
 * The workspace fence itself is NOT part of this filter: callers run inside
 * the workspace RLS transaction, and this only narrows within it.
 */
export function projectReadWhere(
  caller: ProjectCaller,
  own: OwnProjectRelation = {},
): Prisma.ProjectWhereInput {
  if (isGuest(caller)) return projectMembershipWhere(caller);
  if (canReadAllProjects(caller)) return {};
  const relation =
    caller.role === UserRole.STAFF
      ? (own.staff ?? STAFF_RELATION)(caller)
      : (own.client ?? CLIENT_RELATION)(caller);
  return { OR: [...relation, projectMembershipWhere(caller)] };
}

/**
 * For a read path whose own filter differs from the rule in WHO is read-all
 * (the MCP tools' `buildVisibilityFilter` is the main one). Switching such a
 * path to `projectReadWhere` would widen or narrow an existing role, so it
 * keeps its filter and takes only the two decisions that are new:
 *
 *  - a GUEST gets the `project_members` clause INSTEAD of the legacy filter;
 *  - a caller the legacy filter narrows also gets their `project_members`
 *    projects. A legacy filter that is already "everything" stays as it is.
 */
export function fenceLegacyProjectWhere(
  caller: ProjectCaller,
  legacy: Prisma.ProjectWhereInput,
): Prisma.ProjectWhereInput {
  if (isGuest(caller)) return projectMembershipWhere(caller);
  if (Object.keys(legacy).length === 0) return legacy;
  return { OR: [legacy, projectMembershipWhere(caller)] };
}

/**
 * For a read path that applies NO project filter to members today (the REST
 * task, comment and document reads). Null for everyone except a GUEST, so the
 * path is byte-for-byte unchanged for existing roles; for a GUEST it is the
 * `project_members` clause the path must AND into its query.
 */
export function guestProjectFence(caller: ProjectCaller): Prisma.ProjectWhereInput | null {
  return isGuest(caller) ? projectMembershipWhere(caller) : null;
}

// ── Project roles (writes) ───────────────────────────────────────────────

/** Project roles that may create and edit tasks and comments on the project. */
export const PROJECT_WRITE_ROLES: readonly ProjectRole[] = [
  ProjectRole.PROJECT_CONTRIBUTOR,
  ProjectRole.PROJECT_MANAGER,
];

type ProjectMemberReader = {
  projectMember: {
    findUnique(args: {
      where: { projectId_userKey: { projectId: string; userKey: string } };
      select: { role: true };
    }): Promise<{ role: ProjectRole } | null>;
  };
};

/** The caller's role on one project, or null. Run inside the workspace tx. */
export async function projectRoleOf(
  tx: ProjectMemberReader,
  caller: Pick<ProjectCaller, 'userKey'>,
  projectId: string,
): Promise<ProjectRole | null> {
  const row = await tx.projectMember.findUnique({
    where: { projectId_userKey: { projectId, userKey: caller.userKey } },
    select: { role: true },
  });
  return row?.role ?? null;
}

/**
 * The write rule for a GUEST, shared by REST and MCP. A no-op for every other
 * caller: existing members' write rules are unchanged.
 *
 *  - no row on the project: not found (an id cannot be used to probe);
 *  - PROJECT_VIEWER: refused;
 *  - PROJECT_CONTRIBUTOR / PROJECT_MANAGER: allowed.
 */
export async function assertGuestMayWriteProject(
  tx: ProjectMemberReader,
  caller: ProjectCaller,
  projectId: string | null | undefined,
): Promise<void> {
  if (!isGuest(caller)) return;
  const role = projectId ? await projectRoleOf(tx, caller, projectId) : null;
  if (!role) throw new NotFoundException('Project not found');
  if (!PROJECT_WRITE_ROLES.includes(role)) {
    throw new ForbiddenException('Your role on this project is read-only.');
  }
}

// ── Resolving the caller from a service ──────────────────────────────────

type CallerSource =
  | {
      projectCaller?: (user: any, workspaceId: string) => Promise<ProjectCaller>;
      hasManagementRole?: (user: any, workspaceId: string) => Promise<boolean>;
    }
  | null
  | undefined;

/**
 * Resolve the `ProjectCaller` from whichever collaborator a service holds
 * (`MembershipService` or `WorkspaceContextService`; both expose
 * `projectCaller`). In the application one of them is always the real service,
 * so the membership row is always read.
 *
 * The second branch exists only for hand-rolled unit-test doubles that predate
 * `projectCaller` and carry `hasManagementRole` alone (the same accommodation
 * `canOverrideDependencies` makes). It can never yield a GUEST, which is why
 * it must stay a test-only path.
 */
export async function resolveProjectCaller(
  sources: CallerSource[],
  user: Pick<User, 'id' | 'role' | 'keycloakId'>,
  workspaceId: string,
): Promise<ProjectCaller> {
  for (const source of sources) {
    if (source && typeof source.projectCaller === 'function') {
      return source.projectCaller(user, workspaceId);
    }
  }
  let manages = false;
  for (const source of sources) {
    if (source && typeof source.hasManagementRole === 'function') {
      manages = !!(await source.hasManagementRole(user, workspaceId));
      break;
    }
  }
  return {
    id: user.id,
    role: user.role,
    userKey: user.keycloakId ?? user.id,
    workspaceRole: manages ? WorkspaceRole.MANAGER : null,
    workspaceActive: true,
  };
}

// ── Guest scope for read paths that do not filter members by project ─────

/**
 * What a service needs to fence a GUEST on a path that shows every other
 * caller the whole workspace (REST tasks, comments, documents). Null for
 * everyone who is not a guest, so those paths run exactly as before.
 */
export interface GuestScope {
  caller: ProjectCaller;
  /** The `project_members` clause to AND into the query. */
  fence: Prisma.ProjectWhereInput;
}

export async function resolveGuestScope(
  sources: CallerSource[],
  user: Pick<User, 'id' | 'role' | 'keycloakId'>,
  workspaceId: string,
): Promise<GuestScope | null> {
  const caller = await resolveProjectCaller(sources, user, workspaceId);
  const fence = guestProjectFence(caller);
  return fence ? { caller, fence } : null;
}

type TaskProjectReader = ProjectMemberReader & {
  task: {
    findFirst(args: {
      where: Prisma.TaskWhereInput;
      select: { projectId: true };
    }): Promise<{ projectId: string } | null>;
  };
};

/**
 * A GUEST may read a task only when it sits on one of their projects; any
 * other task is reported as not found. No-op when `scope` is null.
 */
export async function assertGuestTaskReadable(
  tx: Pick<TaskProjectReader, 'task'>,
  scope: GuestScope | null,
  taskId: string,
): Promise<void> {
  if (!scope) return;
  const task = await tx.task.findFirst({
    where: { AND: [{ id: taskId }, { project: scope.fence }] },
    select: { projectId: true },
  });
  if (!task) throw new NotFoundException(`Task with ID ${taskId} not found`);
}

/**
 * A GUEST may change a task only on a project where they are a contributor or
 * a manager. Not on their project: not found. Read-only role: refused. No-op
 * when `scope` is null.
 */
export async function assertGuestTaskWritable(
  tx: TaskProjectReader,
  scope: GuestScope | null,
  taskId: string,
): Promise<void> {
  if (!scope) return;
  const task = await tx.task.findFirst({
    where: { AND: [{ id: taskId }, { project: scope.fence }] },
    select: { projectId: true },
  });
  if (!task) throw new NotFoundException(`Task with ID ${taskId} not found`);
  await assertGuestMayWriteProject(tx, scope.caller, task.projectId);
}

/** Task fields a GUEST may never set, on create or on update. */
const GUEST_FORBIDDEN_TASK_FIELDS = [
  'fixedAmount',
  'billable',
  'billRate',
  'invoicedAt',
  'invoiceExternalRef',
  'recurrenceRule',
] as const;

/** Flags a GUEST may send as false (clients send them by default), never as true. */
const GUEST_FORBIDDEN_TASK_FLAGS = ['force', 'overrideDependencies'] as const;

type GuestTaskInputReader = ProjectMemberReader & {
  user: {
    findUnique(args: {
      where: { id: string };
      select: { id: true; keycloakId: true };
    }): Promise<{ id: string; keycloakId: string | null } | null>;
  };
};

/**
 * What a GUEST contributor may put in a task create or update, shared by REST
 * and MCP. No-op when `scope` is null.
 *
 *  - no money, recurrence, or dependency-override fields;
 *  - the task stays on its project (`currentProjectId` is the task's project
 *    on an update, the target project on a create);
 *  - an assignee must be the guest or someone who is on that project, so a
 *    guest cannot use assignment to test who else is in the workspace.
 */
export async function assertGuestTaskInput(
  tx: GuestTaskInputReader,
  scope: GuestScope | null,
  currentProjectId: string,
  input: Record<string, unknown>,
): Promise<void> {
  if (!scope) return;
  for (const field of GUEST_FORBIDDEN_TASK_FIELDS) {
    if (input[field] !== undefined) {
      throw new ForbiddenException(`A project guest cannot set '${field}'.`);
    }
  }
  for (const flag of GUEST_FORBIDDEN_TASK_FLAGS) {
    if (input[flag] === true) {
      throw new ForbiddenException(`A project guest cannot set '${flag}'.`);
    }
  }
  if (typeof input.projectId === 'string' && input.projectId !== currentProjectId) {
    throw new ForbiddenException('A project guest cannot move a task to another project.');
  }
  const assignee = input.assignedToId;
  if (typeof assignee === 'string' && assignee && assignee !== scope.caller.id) {
    const target = await tx.user.findUnique({
      where: { id: assignee },
      select: { id: true, keycloakId: true },
    });
    const role = target
      ? await projectRoleOf(tx, { userKey: target.keycloakId ?? target.id }, currentProjectId)
      : null;
    if (!role) {
      throw new ForbiddenException(
        'A project guest can assign a task only to someone who is on the project.',
      );
    }
  }
}
