import { requestContext } from '../auth/web-app-session';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { MembershipStatus, ProjectRole, UserRole, WorkspaceRole } from '@prisma/client';
import { ProjectCaller } from '../common/workspace/project-visibility';
import { GUEST_ATTACH_REFUSED, ProjectMembersService } from './project-members.service';
import { ProjectsService } from './projects.service';

/**
 * Project members (task ed38db55): the project LIST on the shared visibility
 * rule, and the minimal members API.
 */
const USER_KEY = 'kc-user';
const MEMBERS_CLAUSE = { members: { some: { userKey: USER_KEY } } };

const userWith = (role: UserRole) => ({ id: 'user-1', role, keycloakId: USER_KEY }) as any;
const callerWith = (
  workspaceRole: WorkspaceRole | null,
  role: UserRole = UserRole.STAFF,
): ProjectCaller => ({
  id: 'user-1',
  role,
  userKey: USER_KEY,
  workspaceRole,
  workspaceActive: true,
});

describe('ProjectsService list and stats visibility', () => {
  function serviceFor(caller: ProjectCaller) {
    const findMany = jest.fn(async (_args: any) => []);
    const count = jest.fn(async (_args: any) => 0);
    const groupBy = jest.fn(async (_args: any) => []);
    const findFirst = jest.fn(async (_args: any) => null);
    const tx = { project: { findMany, count, groupBy, findFirst } };
    const workspaceContext = {
      runForUser: jest.fn(async (_u: any, fn: any) => fn(tx)),
      projectCaller: jest.fn(async () => caller),
    };
    const svc = new ProjectsService(
      {} as any,
      { log: jest.fn() } as any,
      workspaceContext as any,
      { emit: jest.fn() } as any,
    );
    return { svc, findMany, count, groupBy, findFirst };
  }
  const filters = { status: 'NEW', assignedToId: 'someone-else' } as any;

  it.each([
    ['global ADMIN', callerWith(WorkspaceRole.MEMBER, UserRole.ADMIN)],
    ['global MANAGER', callerWith(WorkspaceRole.MEMBER, UserRole.MANAGER)],
    ['STAFF + workspace OWNER', callerWith(WorkspaceRole.OWNER)],
    ['STAFF + workspace ADMIN', callerWith(WorkspaceRole.ADMIN)],
    ['STAFF + workspace MANAGER', callerWith(WorkspaceRole.MANAGER)],
  ])('%s: the filter reaches Prisma exactly as the caller built it', async (_label, caller) => {
    const { svc, findMany, count } = serviceFor(caller);
    await svc.findAll('ws-1', userWith(caller.role), { where: filters });
    expect(findMany.mock.calls[0][0].where).toBe(filters);
    expect(count.mock.calls[0][0].where).toBe(filters);
  });

  it('a plain member: assigned to them (as before), or a project_members row (new)', async () => {
    const { svc, findMany } = serviceFor(callerWith(WorkspaceRole.MEMBER));
    await svc.findAll('ws-1', userWith(UserRole.STAFF), { where: filters });
    expect(findMany.mock.calls[0][0].where).toEqual({
      // The role scope used to overwrite the caller's assignedToId filter.
      AND: [{ status: 'NEW' }, { OR: [{ assignedToId: 'user-1' }, MEMBERS_CLAUSE] }],
    });
  });

  it('STAFF with no workspace role (tenancy off) keeps the same narrow list', async () => {
    const { svc, findMany } = serviceFor(callerWith(null));
    await svc.findAll('ws-1', userWith(UserRole.STAFF), {});
    expect(findMany.mock.calls[0][0].where).toEqual({
      AND: [{}, { OR: [{ assignedToId: 'user-1' }, MEMBERS_CLAUSE] }],
    });
  });

  it('a workspace VIEWER lists every project (decision A; was assigned-only)', async () => {
    const { svc, findMany } = serviceFor(callerWith(WorkspaceRole.VIEWER));
    await svc.findAll('ws-1', userWith(UserRole.STAFF), { where: filters });
    expect(findMany.mock.calls[0][0].where).toBe(filters);
  });

  it.each([UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF])(
    'a GUEST with global role %s lists only projects that hold a row for them',
    async (role) => {
      const { svc, findMany, count } = serviceFor(callerWith(WorkspaceRole.GUEST, role));
      await svc.findAll('ws-1', userWith(role), { where: { status: 'NEW' } as any });
      const expected = { AND: [{ status: 'NEW' }, MEMBERS_CLAUSE] };
      expect(findMany.mock.calls[0][0].where).toEqual(expected);
      expect(count.mock.calls[0][0].where).toEqual(expected);
    },
  );

  it('the two stats routes use the same rule as the list', async () => {
    const member = serviceFor(callerWith(WorkspaceRole.MEMBER));
    await member.svc.getStatsByStatus('ws-1', userWith(UserRole.STAFF));
    expect(member.groupBy.mock.calls[0][0].where).toEqual({
      OR: [{ assignedToId: 'user-1' }, MEMBERS_CLAUSE],
    });
    const guest = serviceFor(callerWith(WorkspaceRole.GUEST, UserRole.ADMIN));
    await guest.svc.getStatsByPriority('ws-1', userWith(UserRole.ADMIN));
    expect(guest.groupBy.mock.calls[0][0].where).toEqual(MEMBERS_CLAUSE);
    const admin = serviceFor(callerWith(WorkspaceRole.MEMBER, UserRole.ADMIN));
    await admin.svc.getStatsByStatus('ws-1', userWith(UserRole.ADMIN));
    expect(admin.groupBy.mock.calls[0][0].where).toEqual({});
  });

  it('the budget read is fenced for a guest and unchanged for a member', async () => {
    const guest = serviceFor(callerWith(WorkspaceRole.GUEST, UserRole.MANAGER));
    await expect(
      guest.svc.getBudget('ws-1', userWith(UserRole.MANAGER), 'p2'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(guest.findFirst.mock.calls[0][0].where).toEqual({
      AND: [{ id: 'p2' }, MEMBERS_CLAUSE],
    });
    const member = serviceFor(callerWith(WorkspaceRole.MEMBER));
    await expect(
      member.svc.getBudget('ws-1', userWith(UserRole.STAFF), 'p2'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(member.findFirst.mock.calls[0][0].where).toEqual({ id: 'p2' });
  });
});

describe('ProjectMembersService', () => {
  function serviceFor(
    caller: ProjectCaller,
    state: {
      readable?: boolean;
      projectRole?: ProjectRole | null;
      targetMembership?: { status: MembershipStatus; role?: WorkspaceRole } | null;
      /** Does the target hold a row on one of the caller's projects? */
      sharesProjectWithCaller?: boolean;
      rows?: Array<{ userKey: string; role: ProjectRole; addedByKey: string; createdAt: Date }>;
    } = {},
  ) {
    const upsert = jest.fn(async ({ create, update }: any) => ({
      ...create,
      ...update,
      createdAt: new Date('2026-11-15T00:00:00Z'),
    }));
    const remove = jest.fn(async (_args: any) => undefined);
    const tx = {
      project: {
        findFirst: jest.fn(async (_args: any) => (state.readable === false ? null : { id: 'p1' })),
      },
      projectMember: {
        findUnique: jest.fn(async ({ where }: any) => {
          const key = where.projectId_userKey.userKey;
          if (key === caller.userKey) {
            return state.projectRole ? { role: state.projectRole, userKey: key } : null;
          }
          const row = state.rows?.find((r) => r.userKey === key);
          return row ? { role: row.role, userKey: row.userKey } : null;
        }),
        findMany: jest.fn(async (_args: any) => state.rows ?? []),
        findFirst: jest.fn(async (_args: any) =>
          state.sharesProjectWithCaller === false ? null : { projectId: 'p-shared' },
        ),
        upsert,
        delete: remove,
      },
      membership: {
        findUnique: jest.fn(async (_args: any) =>
          state.targetMembership === undefined
            ? { status: MembershipStatus.ACTIVE, role: WorkspaceRole.MEMBER }
            : state.targetMembership,
        ),
      },
      user: {
        findMany: jest.fn(async (_args: any) => [
          {
            id: 'user-2',
            keycloakId: 'kc-teammate',
            email: 'teammate@fixture.example',
            firstName: 'Fixture',
            lastName: 'Teammate',
          },
        ]),
        findFirst: jest.fn(async ({ where }: any) =>
          where.email.equals === 'teammate@fixture.example'
            ? { id: 'user-2', keycloakId: 'kc-teammate' }
            : null,
        ),
        findUnique: jest.fn(async ({ where }: any) =>
          where.id === 'user-2' ? { id: 'user-2', keycloakId: 'kc-teammate' } : null,
        ),
      },
    };
    const workspaceContext = {
      runForUser: jest.fn(async (_u: any, fn: any) => fn(tx)),
      projectCaller: jest.fn(async () => caller),
    };
    const audit = { log: jest.fn(async (_entry: any) => null) };
    const svc = new ProjectMembersService(workspaceContext as any, audit as any);
    return { svc, tx, upsert, remove, audit };
  }
  const row = {
    userKey: 'kc-teammate',
    role: ProjectRole.PROJECT_CONTRIBUTOR,
    addedByKey: 'kc-owner',
    createdAt: new Date('2026-11-15T00:00:00Z'),
  };

  describe('list', () => {
    it('follows the project visibility rule: an unreadable project is not found', async () => {
      const { svc, tx } = serviceFor(callerWith(WorkspaceRole.GUEST, UserRole.ADMIN), {
        readable: false,
      });
      await expect(svc.list('ws-1', userWith(UserRole.ADMIN), 'p2')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(tx.project.findFirst.mock.calls[0][0].where).toEqual({
        AND: [{ id: 'p2' }, MEMBERS_CLAUSE],
      });
      expect(tx.projectMember.findMany).not.toHaveBeenCalled();
    });

    it('gives a member the full rows', async () => {
      const { svc } = serviceFor(callerWith(WorkspaceRole.OWNER), { rows: [row] });
      expect(await svc.list('ws-1', userWith(UserRole.STAFF), 'p1')).toEqual([
        {
          userKey: 'kc-teammate',
          role: ProjectRole.PROJECT_CONTRIBUTOR,
          addedByKey: 'kc-owner',
          createdAt: row.createdAt,
          user: {
            id: 'user-2',
            email: 'teammate@fixture.example',
            firstName: 'Fixture',
            lastName: 'Teammate',
          },
        },
      ]);
    });

    it('gives a guest names and project roles only', async () => {
      const { svc } = serviceFor(callerWith(WorkspaceRole.GUEST), {
        projectRole: ProjectRole.PROJECT_VIEWER,
        rows: [row],
      });
      const list = await svc.list('ws-1', userWith(UserRole.STAFF), 'p1');
      expect(list).toEqual([
        {
          id: 'user-2',
          firstName: 'Fixture',
          lastName: 'Teammate',
          role: ProjectRole.PROJECT_CONTRIBUTOR,
        },
      ]);
      expect(JSON.stringify(list)).not.toMatch(/@|kc-/);
    });
  });

  describe('add', () => {
    const dto = { email: 'teammate@fixture.example', role: ProjectRole.PROJECT_CONTRIBUTOR };

    it.each([
      ['a global ADMIN', callerWith(WorkspaceRole.MEMBER, UserRole.ADMIN), null],
      ['a global MANAGER', callerWith(WorkspaceRole.MEMBER, UserRole.MANAGER), null],
      ['a workspace OWNER', callerWith(WorkspaceRole.OWNER), null],
      ['a workspace ADMIN', callerWith(WorkspaceRole.ADMIN), null],
      ['a workspace MANAGER', callerWith(WorkspaceRole.MANAGER), null],
      ['a member who manages the project', callerWith(WorkspaceRole.MEMBER), 'PROJECT_MANAGER'],
      ['a guest who manages the project', callerWith(WorkspaceRole.GUEST), 'PROJECT_MANAGER'],
    ] as Array<[string, ProjectCaller, ProjectRole | null]>)(
      '%s may add a workspace member to the project',
      async (_label, caller, projectRole) => {
        const { svc, upsert, audit } = serviceFor(caller, { projectRole });
        await svc.add('ws-1', userWith(caller.role), 'p1', dto);
        expect(upsert).toHaveBeenCalledWith({
          where: { projectId_userKey: { projectId: 'p1', userKey: 'kc-teammate' } },
          update: { role: ProjectRole.PROJECT_CONTRIBUTOR },
          create: {
            projectId: 'p1',
            userKey: 'kc-teammate',
            workspaceId: 'ws-1',
            role: ProjectRole.PROJECT_CONTRIBUTOR,
            addedByKey: USER_KEY,
          },
        });
        expect(audit.log).toHaveBeenCalledWith(
          expect.objectContaining({ resource: 'ProjectMember', projectId: 'p1' }),
        );
      },
    );

    it.each([
      ['a plain member', callerWith(WorkspaceRole.MEMBER), null],
      ['a workspace VIEWER', callerWith(WorkspaceRole.VIEWER), null],
      ['a member who only contributes', callerWith(WorkspaceRole.MEMBER), 'PROJECT_CONTRIBUTOR'],
      ['a guest contributor', callerWith(WorkspaceRole.GUEST), 'PROJECT_CONTRIBUTOR'],
      // The guest test comes first: a high global role does not help a guest.
      [
        'a guest with global ADMIN',
        callerWith(WorkspaceRole.GUEST, UserRole.ADMIN),
        'PROJECT_VIEWER',
      ],
    ] as Array<[string, ProjectCaller, ProjectRole | null]>)(
      '%s may not',
      async (_label, caller, projectRole) => {
        const { svc, upsert } = serviceFor(caller, { projectRole });
        await expect(svc.add('ws-1', userWith(caller.role), 'p1', dto)).rejects.toBeInstanceOf(
          ForbiddenException,
        );
        expect(upsert).not.toHaveBeenCalled();
      },
    );

    it('answers 400 for someone who is not in the workspace yet (the invitation flow is a later step)', async () => {
      const owner = callerWith(WorkspaceRole.OWNER);
      const unknown = serviceFor(owner);
      await expect(
        unknown.svc.add('ws-1', userWith(UserRole.STAFF), 'p1', {
          email: 'nobody@fixture.example',
          role: ProjectRole.PROJECT_VIEWER,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      for (const targetMembership of [null, { status: MembershipStatus.SUSPENDED }]) {
        const { svc, upsert } = serviceFor(owner, { targetMembership });
        await expect(svc.add('ws-1', userWith(UserRole.STAFF), 'p1', dto)).rejects.toThrow(
          /not a member of this workspace yet/,
        );
        expect(upsert).not.toHaveBeenCalled();
      }
    });

    // Review 219dcb63 finding 1: a guest manager must not learn from this
    // route who else is in the workspace.
    describe('a guest who manages the project', () => {
      const guest = callerWith(WorkspaceRole.GUEST);
      const user = userWith(UserRole.STAFF);
      const settle = async (
        state: Parameters<typeof serviceFor>[1],
        body: { email?: string; userKey?: string },
      ) => {
        const { svc, upsert } = serviceFor(guest, {
          projectRole: ProjectRole.PROJECT_MANAGER,
          ...state,
        });
        const error = await svc
          .add('ws-1', user, 'p1', { ...body, role: ProjectRole.PROJECT_VIEWER })
          .then(
            () => null,
            (err: any) => err,
          );
        expect(upsert).not.toHaveBeenCalled();
        return error && { type: error.constructor.name, response: error.getResponse() };
      };

      it('gets ONE identical answer for every person they may not attach', async () => {
        const answers = [
          // No such address, no such key.
          await settle({}, { email: 'nobody@fixture.example' }),
          await settle({ targetMembership: null }, { userKey: 'kc-nobody' }),
          // A real user outside the workspace.
          await settle(
            { targetMembership: null, sharesProjectWithCaller: false },
            { email: dto.email },
          ),
          // A workspace member the guest has never been shown.
          await settle({ sharesProjectWithCaller: false }, { email: dto.email }),
          await settle({ sharesProjectWithCaller: false }, { userKey: 'kc-teammate' }),
          // Paused or revoked, even on a shared project.
          await settle(
            {
              targetMembership: { status: MembershipStatus.SUSPENDED, role: WorkspaceRole.MEMBER },
            },
            { email: dto.email },
          ),
          await settle(
            { targetMembership: { status: MembershipStatus.REVOKED, role: WorkspaceRole.MEMBER } },
            { email: dto.email },
          ),
          // Another workspace GUEST, even one on a shared project, active or not.
          await settle(
            { targetMembership: { status: MembershipStatus.ACTIVE, role: WorkspaceRole.GUEST } },
            { email: dto.email },
          ),
          await settle(
            {
              targetMembership: { status: MembershipStatus.ACTIVE, role: WorkspaceRole.GUEST },
              sharesProjectWithCaller: false,
            },
            { userKey: 'kc-teammate' },
          ),
        ];
        const expected = {
          type: 'ForbiddenException',
          response: { statusCode: 403, message: GUEST_ATTACH_REFUSED, error: 'Forbidden' },
        };
        for (const answer of answers) expect(answer).toEqual(expected);
      });

      it('attaches an active non-guest member already on one of their projects', async () => {
        const { svc, tx, upsert } = serviceFor(guest, { projectRole: ProjectRole.PROJECT_MANAGER });
        expect(await svc.add('ws-1', user, 'p1', { ...dto })).toEqual({
          role: ProjectRole.PROJECT_CONTRIBUTOR,
        });
        expect(upsert).toHaveBeenCalled();
        expect(tx.projectMember.findFirst).toHaveBeenCalledWith({
          where: {
            workspaceId: 'ws-1',
            userKey: 'kc-teammate',
            project: { workspaceId: 'ws-1', members: { some: { userKey: USER_KEY } } },
          },
          select: { projectId: true },
        });
      });
    });

    it('a non-guest manager may still add any active workspace member', async () => {
      const { svc, tx, upsert } = serviceFor(callerWith(WorkspaceRole.MANAGER), {
        sharesProjectWithCaller: false,
        targetMembership: { status: MembershipStatus.ACTIVE, role: WorkspaceRole.GUEST },
      });
      await svc.add('ws-1', userWith(UserRole.STAFF), 'p1', dto);
      expect(upsert).toHaveBeenCalled();
      expect(tx.projectMember.findFirst).not.toHaveBeenCalled();
    });

    it('needs exactly one of userKey or email', async () => {
      const { svc } = serviceFor(callerWith(WorkspaceRole.OWNER));
      const user = userWith(UserRole.STAFF);
      await expect(
        svc.add('ws-1', user, 'p1', { role: ProjectRole.PROJECT_VIEWER }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        svc.add('ws-1', user, 'p1', { ...dto, userKey: 'kc-teammate' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('does not reveal a project the caller cannot read', async () => {
      const { svc } = serviceFor(callerWith(WorkspaceRole.MEMBER), { readable: false });
      await expect(svc.add('ws-1', userWith(UserRole.STAFF), 'p2', dto)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('remove', () => {
    it('removes by membership key, or by user id', async () => {
      for (const target of ['kc-teammate', 'user-2']) {
        const { svc, remove } = serviceFor(callerWith(WorkspaceRole.OWNER), { rows: [row] });
        await expect(svc.remove('ws-1', userWith(UserRole.STAFF), 'p1', target)).resolves.toEqual({
          removed: true,
        });
        expect(remove).toHaveBeenCalledWith({
          where: { projectId_userKey: { projectId: 'p1', userKey: 'kc-teammate' } },
        });
      }
    });

    it('is refused for a plain member and for a guest who is not a project manager', async () => {
      for (const caller of [
        callerWith(WorkspaceRole.MEMBER),
        callerWith(WorkspaceRole.GUEST, UserRole.ADMIN),
      ]) {
        const { svc, remove } = serviceFor(caller, {
          rows: [row],
          projectRole: isGuestCaller(caller) ? ProjectRole.PROJECT_CONTRIBUTOR : null,
        });
        await expect(
          svc.remove('ws-1', userWith(caller.role), 'p1', 'kc-teammate'),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(remove).not.toHaveBeenCalled();
      }
    });

    it('404s someone who is not on the project', async () => {
      const { svc } = serviceFor(callerWith(WorkspaceRole.OWNER));
      await expect(
        svc.remove('ws-1', userWith(UserRole.STAFF), 'p1', 'kc-nobody'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});

function isGuestCaller(caller: ProjectCaller): boolean {
  return caller.workspaceRole === WorkspaceRole.GUEST;
}

// Existing service cases exercise an authenticated Project-Ops web session.
beforeEach(() =>
  jest.spyOn(requestContext, 'getStore').mockReturnValue({ request: { callerClass: 'H1' } as any }),
);
afterEach(() => jest.restoreAllMocks());
