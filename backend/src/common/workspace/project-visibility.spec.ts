import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { MembershipStatus, ProjectRole, UserRole, WorkspaceRole } from '@prisma/client';
import {
  assertGuestMayWriteProject,
  assertGuestTaskInput,
  canReadAllProjects,
  fenceLegacyProjectWhere,
  guestProjectFence,
  isGuest,
  ProjectCaller,
  projectCallerFrom,
  projectReadWhere,
  resolveProjectCaller,
} from './project-visibility';

/**
 * The project visibility rule (task ed38db55), as a table:
 * (global role x workspace role x relation to the project) -> readable or not.
 *
 * Two proofs:
 *  1. The table states what each combination may read now.
 *  2. THE ORACLE: the rule as it stood before this change is written out below,
 *     and every combination that existed before (no GUEST, no project_members
 *     row) must get exactly its answer, with ONE deliberate exception: a STAFF
 *     user whose workspace role is VIEWER now reads every project.
 */

// ── A project, and a tiny evaluator for the Prisma filters the rule returns ──

interface ProjectFixture {
  assignedToId: string | null;
  createdById: string;
  taskAssignees: string[];
  contactUserId: string | null;
  memberKeys: string[];
}

function matches(where: any, project: ProjectFixture): boolean {
  const keys = Object.keys(where);
  if (keys.length === 0) return true;
  return keys.every((key) => {
    const value = where[key];
    switch (key) {
      case 'OR':
        return (value as any[]).some((branch) => matches(branch, project));
      case 'AND':
        return (value as any[]).every((branch) => matches(branch, project));
      case 'assignedToId':
        return project.assignedToId === value;
      case 'createdById':
        return project.createdById === value;
      case 'tasks':
        return project.taskAssignees.includes(value.some.assignedToId);
      case 'contact':
        return project.contactUserId === value.userId;
      case 'members':
        return project.memberKeys.includes(value.some.userKey);
      default:
        throw new Error(`The evaluator does not know the filter key '${key}'`);
    }
  });
}

// ── The oracle: project-visibility.ts as it was before this change ──────────

function oldCanReadAllProjects(user: { role: UserRole }, hasManagementRole: boolean): boolean {
  if (user.role === UserRole.ADMIN || user.role === UserRole.MANAGER) return true;
  return user.role === UserRole.STAFF && hasManagementRole;
}

function oldProjectReadWhere(user: { id: string; role: UserRole }, hasManagementRole: boolean) {
  if (oldCanReadAllProjects(user, hasManagementRole)) return {};
  if (user.role === UserRole.STAFF) {
    return {
      OR: [
        { assignedToId: user.id },
        { createdById: user.id },
        { tasks: { some: { assignedToId: user.id } } },
      ],
    };
  }
  return {
    OR: [{ createdById: user.id }, { contact: { userId: user.id } }],
  };
}

// ── The table ───────────────────────────────────────────────────────────────

const USER_ID = 'user-1';
const USER_KEY = 'kc-user-1';

const GLOBAL_ROLES = [UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF, UserRole.CLIENT];
const WORKSPACE_ROLES: Array<WorkspaceRole | null> = [
  WorkspaceRole.OWNER,
  WorkspaceRole.ADMIN,
  WorkspaceRole.MANAGER,
  WorkspaceRole.MEMBER,
  WorkspaceRole.VIEWER,
  WorkspaceRole.GUEST,
  null, // tenancy off, or no active membership
];

type Relation = 'none' | 'assigned' | 'creator' | 'taskHolder' | 'contact' | 'projectMember';
const RELATIONS: Relation[] = [
  'none',
  'assigned',
  'creator',
  'taskHolder',
  'contact',
  'projectMember',
];

function projectFor(relation: Relation): ProjectFixture {
  return {
    assignedToId: relation === 'assigned' ? USER_ID : 'someone-else',
    createdById: relation === 'creator' ? USER_ID : 'someone-else',
    taskAssignees: relation === 'taskHolder' ? [USER_ID] : ['someone-else'],
    contactUserId: relation === 'contact' ? USER_ID : null,
    memberKeys: relation === 'projectMember' ? [USER_KEY] : ['kc-someone-else'],
  };
}

function callerFor(role: UserRole, workspaceRole: WorkspaceRole | null): ProjectCaller {
  return { id: USER_ID, role, userKey: USER_KEY, workspaceRole, workspaceActive: true };
}

const MANAGEMENT: Array<WorkspaceRole | null> = [
  WorkspaceRole.OWNER,
  WorkspaceRole.ADMIN,
  WorkspaceRole.MANAGER,
];

/** What the approved design says, written independently of the implementation. */
function expectedReadable(
  role: UserRole,
  workspaceRole: WorkspaceRole | null,
  relation: Relation,
): boolean {
  if (workspaceRole === WorkspaceRole.GUEST) return relation === 'projectMember';
  if (role === UserRole.ADMIN || role === UserRole.MANAGER) return true;
  if (role === UserRole.STAFF) {
    if (MANAGEMENT.includes(workspaceRole) || workspaceRole === WorkspaceRole.VIEWER) return true;
    return ['assigned', 'creator', 'taskHolder', 'projectMember'].includes(relation);
  }
  // CLIENT
  return ['creator', 'contact', 'projectMember'].includes(relation);
}

describe('projectReadWhere: global role x workspace role x relation', () => {
  const rows: Array<[UserRole, WorkspaceRole | null, Relation]> = [];
  for (const role of GLOBAL_ROLES) {
    for (const workspaceRole of WORKSPACE_ROLES) {
      for (const relation of RELATIONS) rows.push([role, workspaceRole, relation]);
    }
  }

  it.each(rows)('%s / workspace %s / %s', (role, workspaceRole, relation) => {
    const where = projectReadWhere(callerFor(role, workspaceRole));
    expect(matches(where, projectFor(relation))).toBe(
      expectedReadable(role, workspaceRole, relation),
    );
  });

  it('covers every combination (4 global x 7 workspace x 6 relations)', () => {
    expect(rows).toHaveLength(4 * 7 * 6);
  });
});

describe('projectReadWhere against the rule it replaces (the oracle)', () => {
  // Combinations that existed before this change: no GUEST role, and no
  // project_members row (the table did not exist).
  const before: Array<[UserRole, WorkspaceRole | null, Relation]> = [];
  for (const role of GLOBAL_ROLES) {
    for (const workspaceRole of WORKSPACE_ROLES) {
      if (workspaceRole === WorkspaceRole.GUEST) continue;
      for (const relation of RELATIONS) {
        if (relation === 'projectMember') continue;
        before.push([role, workspaceRole, relation]);
      }
    }
  }

  const isTheOneWidening = (role: UserRole, workspaceRole: WorkspaceRole | null) =>
    role === UserRole.STAFF && workspaceRole === WorkspaceRole.VIEWER;

  it.each(before)('%s / workspace %s / %s is unchanged', (role, workspaceRole, relation) => {
    const project = projectFor(relation);
    const manages = MANAGEMENT.includes(workspaceRole);
    const was = matches(oldProjectReadWhere({ id: USER_ID, role }, manages), project);
    const now = matches(projectReadWhere(callerFor(role, workspaceRole)), project);
    if (isTheOneWidening(role, workspaceRole)) {
      // Decision A: a workspace VIEWER reads every project. Before, a STAFF
      // viewer got the narrow staff rule. Never narrower than before.
      expect(now).toBe(true);
      expect(was).toBe(['assigned', 'creator', 'taskHolder'].includes(relation));
    } else {
      expect(now).toBe(was);
    }
  });

  it('the widening is exactly STAFF + VIEWER, nothing else', () => {
    const changed = before.filter(([role, workspaceRole, relation]) => {
      const project = projectFor(relation);
      const was = matches(
        oldProjectReadWhere({ id: USER_ID, role }, MANAGEMENT.includes(workspaceRole)),
        project,
      );
      const now = matches(projectReadWhere(callerFor(role, workspaceRole)), project);
      return was !== now;
    });
    expect(changed.length).toBeGreaterThan(0);
    for (const [role, workspaceRole] of changed) {
      expect([role, workspaceRole]).toEqual([UserRole.STAFF, WorkspaceRole.VIEWER]);
    }
  });

  it('a portal CLIENT with the VIEWER membership the suite gives clients stays narrow', () => {
    const client = callerFor(UserRole.CLIENT, WorkspaceRole.VIEWER);
    expect(canReadAllProjects(client)).toBe(false);
    expect(matches(projectReadWhere(client), projectFor('none'))).toBe(false);
  });

  it('management and VIEWER read-all need an active workspace, as hasManagementRole did', () => {
    for (const workspaceRole of [...MANAGEMENT, WorkspaceRole.VIEWER]) {
      const caller = { ...callerFor(UserRole.STAFF, workspaceRole), workspaceActive: false };
      expect(canReadAllProjects(caller)).toBe(false);
    }
  });
});

describe('a workspace GUEST', () => {
  it.each(GLOBAL_ROLES)('with global role %s is never read-all', (role) => {
    const guest = callerFor(role, WorkspaceRole.GUEST);
    expect(isGuest(guest)).toBe(true);
    expect(canReadAllProjects(guest)).toBe(false);
    expect(projectReadWhere(guest)).toEqual({ members: { some: { userKey: USER_KEY } } });
    for (const relation of RELATIONS) {
      expect(matches(projectReadWhere(guest), projectFor(relation))).toBe(
        relation === 'projectMember',
      );
    }
  });

  it('gets the project_members clause INSTEAD of a legacy filter, even an empty one', () => {
    const guest = callerFor(UserRole.ADMIN, WorkspaceRole.GUEST);
    expect(fenceLegacyProjectWhere(guest, {})).toEqual({
      members: { some: { userKey: USER_KEY } },
    });
    expect(guestProjectFence(guest)).toEqual({ members: { some: { userKey: USER_KEY } } });
  });

  it('keeps a path-specific relation out of a guest filter too', () => {
    const guest = callerFor(UserRole.STAFF, WorkspaceRole.GUEST);
    const where = projectReadWhere(guest, { staff: (c) => [{ assignedToId: c.id }] });
    expect(matches(where, projectFor('assigned'))).toBe(false);
  });
});

describe('legacy paths', () => {
  it('fenceLegacyProjectWhere leaves "everything" alone and adds project_members to a narrow filter', () => {
    const member = callerFor(UserRole.STAFF, WorkspaceRole.MEMBER);
    expect(fenceLegacyProjectWhere(member, {})).toEqual({});
    const legacy = { OR: [{ assignedToId: USER_ID }, { createdById: USER_ID }] };
    expect(fenceLegacyProjectWhere(member, legacy)).toEqual({
      OR: [legacy, { members: { some: { userKey: USER_KEY } } }],
    });
  });

  it('guestProjectFence is null for everyone who is not a guest', () => {
    for (const role of GLOBAL_ROLES) {
      for (const workspaceRole of WORKSPACE_ROLES) {
        if (workspaceRole === WorkspaceRole.GUEST) continue;
        expect(guestProjectFence(callerFor(role, workspaceRole))).toBeNull();
      }
    }
  });

  it('a path-specific relation replaces the canonical one for a narrowed member only', () => {
    const listRelation = { staff: (c: ProjectCaller) => [{ assignedToId: c.id }] };
    const member = callerFor(UserRole.STAFF, WorkspaceRole.MEMBER);
    expect(projectReadWhere(member, listRelation)).toEqual({
      OR: [{ assignedToId: USER_ID }, { members: { some: { userKey: USER_KEY } } }],
    });
    expect(projectReadWhere(callerFor(UserRole.ADMIN, WorkspaceRole.MEMBER), listRelation)).toEqual(
      {},
    );
  });
});

describe('projectCallerFrom', () => {
  const user = { id: USER_ID, role: UserRole.MANAGER, keycloakId: USER_KEY };
  const row = (role: WorkspaceRole, status: MembershipStatus, workspaceStatus = 'active') => ({
    role,
    status,
    workspace: { status: workspaceStatus },
  });

  it('uses the membership key (keycloakId, else the local id)', () => {
    expect(projectCallerFrom(user, null, true).userKey).toBe(USER_KEY);
    expect(projectCallerFrom({ ...user, keycloakId: null }, null, true).userKey).toBe(USER_ID);
  });

  it('reports GUEST whatever the tenancy flag and the membership status say', () => {
    for (const tenancy of [true, false]) {
      for (const status of [
        MembershipStatus.ACTIVE,
        MembershipStatus.SUSPENDED,
        MembershipStatus.REVOKED,
      ]) {
        const caller = projectCallerFrom(user, row(WorkspaceRole.GUEST, status), tenancy);
        expect(caller.workspaceRole).toBe(WorkspaceRole.GUEST);
        expect(canReadAllProjects(caller)).toBe(false);
      }
    }
  });

  it('reports no workspace role while tenancy is off, as hasManagementRole did', () => {
    const caller = projectCallerFrom(
      { ...user, role: UserRole.STAFF },
      row(WorkspaceRole.OWNER, MembershipStatus.ACTIVE),
      false,
    );
    expect(caller.workspaceRole).toBeNull();
    expect(canReadAllProjects(caller)).toBe(false);
  });

  it('reports no workspace role for a membership that is not active, or missing', () => {
    expect(
      projectCallerFrom(user, row(WorkspaceRole.OWNER, MembershipStatus.SUSPENDED), true)
        .workspaceRole,
    ).toBeNull();
    expect(projectCallerFrom(user, null, true).workspaceRole).toBeNull();
  });

  it('carries the workspace lifecycle status', () => {
    expect(
      projectCallerFrom(user, row(WorkspaceRole.OWNER, MembershipStatus.ACTIVE, 'suspended'), true)
        .workspaceActive,
    ).toBe(false);
  });
});

describe('resolveProjectCaller', () => {
  const user = { id: USER_ID, role: UserRole.STAFF, keycloakId: USER_KEY };

  it('uses the first collaborator that can read the membership row', async () => {
    const real = callerFor(UserRole.STAFF, WorkspaceRole.GUEST);
    const membership = { projectCaller: jest.fn(async () => real) };
    const caller = await resolveProjectCaller([undefined, membership], user, 'ws-1');
    expect(caller).toBe(real);
    expect(membership.projectCaller).toHaveBeenCalledWith(user, 'ws-1');
  });

  it('prefers a real lookup over a double that only knows hasManagementRole', async () => {
    const real = callerFor(UserRole.STAFF, WorkspaceRole.GUEST);
    const legacy = { hasManagementRole: jest.fn(async () => true) };
    const caller = await resolveProjectCaller(
      [legacy, { projectCaller: async () => real }],
      user,
      'ws-1',
    );
    expect(isGuest(caller)).toBe(true);
    expect(legacy.hasManagementRole).not.toHaveBeenCalled();
  });

  it('falls back to hasManagementRole for unit-test doubles', async () => {
    const manages = await resolveProjectCaller(
      [{ hasManagementRole: async () => true }],
      user,
      'ws-1',
    );
    expect(canReadAllProjects(manages)).toBe(true);
    const plain = await resolveProjectCaller([{ hasManagementRole: async () => false }], user, 'w');
    expect(canReadAllProjects(plain)).toBe(false);
    expect(isGuest(plain)).toBe(false);
  });
});

describe('guest writes', () => {
  const guest = callerFor(UserRole.MANAGER, WorkspaceRole.GUEST);
  const txWith = (role: ProjectRole | null, people: Record<string, ProjectRole> = {}) => ({
    projectMember: {
      findUnique: jest.fn(async ({ where }: any) => {
        const key = where.projectId_userKey.userKey;
        if (key === USER_KEY) return role ? { role } : null;
        return people[key] ? { role: people[key] } : null;
      }),
    },
    user: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'teammate' ? { id: 'teammate', keycloakId: 'kc-teammate' } : null,
      ),
    },
  });

  it('is a no-op for everyone who is not a guest', async () => {
    const tx = txWith(null);
    await expect(
      assertGuestMayWriteProject(tx, callerFor(UserRole.STAFF, WorkspaceRole.MEMBER), 'p1'),
    ).resolves.toBeUndefined();
    expect(tx.projectMember.findUnique).not.toHaveBeenCalled();
  });

  it('reports a project the guest is not on as not found', async () => {
    await expect(assertGuestMayWriteProject(txWith(null), guest, 'p2')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(assertGuestMayWriteProject(txWith(null), guest, undefined)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('refuses PROJECT_VIEWER and allows contributor and manager', async () => {
    await expect(
      assertGuestMayWriteProject(txWith(ProjectRole.PROJECT_VIEWER), guest, 'p1'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    for (const role of [ProjectRole.PROJECT_CONTRIBUTOR, ProjectRole.PROJECT_MANAGER]) {
      await expect(assertGuestMayWriteProject(txWith(role), guest, 'p1')).resolves.toBeUndefined();
    }
  });

  describe('assertGuestTaskInput', () => {
    const scope = { caller: guest, fence: guestProjectFence(guest)! };
    const tx = () =>
      txWith(ProjectRole.PROJECT_CONTRIBUTOR, { 'kc-teammate': ProjectRole.PROJECT_VIEWER });

    it('is a no-op without a guest scope', async () => {
      await expect(
        assertGuestTaskInput(tx(), null, 'p1', { fixedAmount: 100, projectId: 'p2' }),
      ).resolves.toBeUndefined();
    });

    it.each(['fixedAmount', 'billable', 'billRate', 'recurrenceRule'])(
      'refuses %s',
      async (field) => {
        await expect(
          assertGuestTaskInput(tx(), scope, 'p1', { [field]: 1 }),
        ).rejects.toBeInstanceOf(ForbiddenException);
      },
    );

    it('refuses a dependency override, and accepts the flag sent as false', async () => {
      await expect(assertGuestTaskInput(tx(), scope, 'p1', { force: true })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(
        assertGuestTaskInput(tx(), scope, 'p1', { force: false, overrideDependencies: false }),
      ).resolves.toBeUndefined();
    });

    it('refuses moving the task to another project', async () => {
      await expect(
        assertGuestTaskInput(tx(), scope, 'p1', { projectId: 'p2' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        assertGuestTaskInput(tx(), scope, 'p1', { projectId: 'p1' }),
      ).resolves.toBeUndefined();
    });

    it('lets a guest assign to themselves or to someone on the project, nobody else', async () => {
      await expect(
        assertGuestTaskInput(tx(), scope, 'p1', { assignedToId: USER_ID }),
      ).resolves.toBeUndefined();
      await expect(
        assertGuestTaskInput(tx(), scope, 'p1', { assignedToId: 'teammate' }),
      ).resolves.toBeUndefined();
      await expect(
        assertGuestTaskInput(tx(), scope, 'p1', { assignedToId: 'stranger' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});
