import 'reflect-metadata';
import {
  ConflictException,
  ExecutionContext,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ProjectRole, UserRole, WorkspaceRole } from '@prisma/client';
import { GuestAccess, guestTarget } from './guest-access.decorator';
import { GuestAccessGuard } from './guest-access.guard';
import { GuestViewInterceptor } from './guest-view.interceptor';
import { ProjectCaller } from './project-visibility';
import { of, lastValueFrom } from 'rxjs';

/**
 * Default deny for a workspace GUEST: only routes marked @GuestAccess answer
 * one, and the request's target is checked against the guest's project row
 * before the handler runs.
 */
class Routes {
  unmarked() {}
  @GuestAccess('self')
  self() {}
  @GuestAccess('tools')
  tools() {}
  @GuestAccess('project')
  list() {}
  @GuestAccess('project', { target: guestTarget.projectParam('id') })
  readProject() {}
  @GuestAccess('project', { target: guestTarget.taskParam('id'), write: true })
  writeTask() {}
  @GuestAccess('project', { target: guestTarget.projectBody('projectId'), write: true })
  createInProject() {}
  @GuestAccess('project', { target: guestTarget.taskCommentParam('commentId'), write: true })
  editTaskComment() {}
  @GuestAccess('project', { target: guestTarget.documentParam('id') })
  readDocument() {}
  // GET /tasks/:id: the guard may resolve an 8+ hex id prefix under the
  // guest's own fence before its checks (task e2b85cd2, follow-up of #135).
  @GuestAccess('project', { target: guestTarget.taskParamWithPrefix('id') })
  readTaskByPrefix() {}
  @GuestAccess('project-manager', { target: guestTarget.projectParam('id'), write: true })
  manageMembers() {}
  // A target without `write: true` never makes a route guest-writable.
  @GuestAccess('project', { target: guestTarget.taskParam('id') })
  readOnlyTarget() {}
}

const caller = (workspaceRole: WorkspaceRole | null, role: UserRole = UserRole.STAFF) =>
  ({
    id: 'guest-user',
    role,
    userKey: 'kc-guest',
    workspaceRole,
    workspaceActive: true,
  }) satisfies ProjectCaller;

function make(options: {
  caller: ProjectCaller;
  /** projectId -> the guest's role on it */
  rows?: Record<string, ProjectRole>;
  tasks?: Record<string, string>;
  taskComments?: Record<string, { projectId: string; authorId: string }>;
  documents?: Record<string, string | null>;
}) {
  const hexOf = (id: string) => id.replace(/-/g, '').toLowerCase();
  const tx = {
    // The shared prefix resolver runs a parameterized LIKE through $queryRaw
    // on the workspace tx; simulate it against the fixture task ids.
    $queryRaw: jest.fn(async (_strings: unknown, like?: unknown) => {
      const prefix = String(like ?? '').replace(/%$/, '');
      return Object.keys(options.tasks ?? {})
        .filter((id) => hexOf(id).startsWith(prefix))
        .map((id) => ({ id }));
    }),
    projectMember: {
      findUnique: jest.fn(async ({ where }: any) => {
        const role = options.rows?.[where.projectId_userKey.projectId];
        return role ? { role } : null;
      }),
    },
    task: {
      findUnique: jest.fn(async ({ where }: any) =>
        options.tasks?.[where.id] ? { projectId: options.tasks[where.id] } : null,
      ),
      // The resolver's visibility follow-up: keep only ids whose project the
      // fence admits (`{ project: { members: { some: { userKey } } } }`).
      findMany: jest.fn(async ({ where }: any) => {
        const ids: string[] = where?.id?.in ?? [];
        const fenceUserKey = where?.project?.members?.some?.userKey as string | undefined;
        return ids
          .filter((id) => {
            const projectId = options.tasks?.[id];
            if (projectId === undefined) return false;
            if (fenceUserKey !== undefined && !options.rows?.[projectId]) return false;
            return true;
          })
          .map((id) => ({ id }));
      }),
    },
    taskComment: {
      findUnique: jest.fn(async ({ where }: any) => {
        const row = options.taskComments?.[where.id];
        return row ? { authorId: row.authorId, task: { projectId: row.projectId } } : null;
      }),
    },
    comment: { findUnique: jest.fn(async () => null) },
    document: {
      findUnique: jest.fn(async ({ where }: any) =>
        options.documents && where.id in options.documents
          ? { projectId: options.documents[where.id] }
          : null,
      ),
    },
  };
  const membership = { projectCaller: jest.fn(async () => options.caller) };
  const prisma = {
    withWorkspace: jest.fn(async (_ws: string, _uid: string, fn: any) => fn(tx)),
  };
  const guard = new GuestAccessGuard(membership as any, prisma as any, new Reflector());
  return { guard, membership, prisma, tx };
}

function ctx(handler: keyof Routes, req: Record<string, any> = {}): ExecutionContext {
  const request = {
    method: 'GET',
    user: { id: 'guest-user', role: UserRole.STAFF, keycloakId: 'kc-guest' },
    workspaceId: 'ws-1',
    params: {},
    body: {},
    ...req,
  };
  return {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => Routes.prototype[handler],
    getClass: () => Routes,
  } as unknown as ExecutionContext;
}

describe('GuestAccessGuard', () => {
  describe('callers who are not a guest', () => {
    it.each([
      WorkspaceRole.OWNER,
      WorkspaceRole.ADMIN,
      WorkspaceRole.MANAGER,
      WorkspaceRole.MEMBER,
      WorkspaceRole.VIEWER,
      null,
    ])('passes workspace role %s on an unmarked route and stashes the caller', async (role) => {
      const { guard, prisma } = make({ caller: caller(role) });
      const context = ctx('unmarked', { method: 'POST' });
      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(context.switchToHttp().getRequest().projectCaller.workspaceRole).toBe(role);
      expect(prisma.withWorkspace).not.toHaveBeenCalled();
    });

    it('does nothing without a user, without a resolved workspace, or for a federation actor', async () => {
      const { guard, membership } = make({ caller: caller(WorkspaceRole.GUEST) });
      await expect(guard.canActivate(ctx('unmarked', { user: undefined }))).resolves.toBe(true);
      await expect(guard.canActivate(ctx('unmarked', { workspaceId: undefined }))).resolves.toBe(
        true,
      );
      await expect(
        guard.canActivate(ctx('unmarked', { federationActor: 'meeting-ops' })),
      ).resolves.toBe(true);
      expect(membership.projectCaller).not.toHaveBeenCalled();
    });

    it('skips non-HTTP contexts', async () => {
      const { guard } = make({ caller: caller(WorkspaceRole.GUEST) });
      await expect(
        guard.canActivate({ getType: () => 'ws' } as unknown as ExecutionContext),
      ).resolves.toBe(true);
    });
  });

  describe('a guest', () => {
    const guest = caller(WorkspaceRole.GUEST);

    it.each(['GET', 'POST', 'PATCH', 'DELETE'])(
      'is refused on an unmarked route (%s), whatever their global role',
      async (method) => {
        for (const role of [UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF, UserRole.CLIENT]) {
          const { guard } = make({ caller: caller(WorkspaceRole.GUEST, role) });
          await expect(guard.canActivate(ctx('unmarked', { method }))).rejects.toBeInstanceOf(
            ForbiddenException,
          );
        }
      },
    );

    it('reaches self and tools routes with any method', async () => {
      const { guard, prisma } = make({ caller: guest });
      await expect(guard.canActivate(ctx('self', { method: 'POST' }))).resolves.toBe(true);
      await expect(guard.canActivate(ctx('tools', { method: 'POST' }))).resolves.toBe(true);
      expect(prisma.withWorkspace).not.toHaveBeenCalled();
    });

    it('reads a list route (the service fences it) but cannot write to one', async () => {
      const { guard } = make({ caller: guest });
      await expect(guard.canActivate(ctx('list'))).resolves.toBe(true);
      await expect(guard.canActivate(ctx('list', { method: 'POST' }))).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('reads a project they are on with any project role, and gets 404 for any other', async () => {
      const { guard, prisma } = make({
        caller: guest,
        rows: { p1: ProjectRole.PROJECT_VIEWER },
      });
      await expect(guard.canActivate(ctx('readProject', { params: { id: 'p1' } }))).resolves.toBe(
        true,
      );
      expect(prisma.withWorkspace).toHaveBeenCalledWith('ws-1', 'kc-guest', expect.any(Function));
      await expect(
        guard.canActivate(ctx('readProject', { params: { id: 'p2' } })),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('resolves a task or a document to its project', async () => {
      const { guard } = make({
        caller: guest,
        rows: { p1: ProjectRole.PROJECT_VIEWER },
        tasks: { 't-on-p1': 'p1', 't-on-p2': 'p2' },
        documents: { 'd-on-p1': 'p1', 'd-on-p2': 'p2', 'd-orphan': null },
      });
      await expect(
        guard.canActivate(ctx('readOnlyTarget', { params: { id: 't-on-p1' } })),
      ).resolves.toBe(true);
      for (const id of ['t-on-p2', 't-missing']) {
        await expect(
          guard.canActivate(ctx('readOnlyTarget', { params: { id } })),
        ).rejects.toBeInstanceOf(NotFoundException);
      }
      await expect(
        guard.canActivate(ctx('readDocument', { params: { id: 'd-on-p1' } })),
      ).resolves.toBe(true);
      for (const id of ['d-on-p2', 'd-orphan', 'd-missing']) {
        await expect(
          guard.canActivate(ctx('readDocument', { params: { id } })),
        ).rejects.toBeInstanceOf(NotFoundException);
      }
    });

    describe('GET /tasks/:id resolves an 8+ hex id prefix under the guest fence', () => {
      // Fictional UUIDs only.
      const ON_P1 = '10d4736f-aaaa-4aaa-8aaa-111111111111';
      const ON_P1_B = '10d4736f-abab-4bab-8bab-333333333333';
      const ON_P2 = '10d4736f-bbbb-4bbb-8bbb-222222222222';
      const PREFIX = '10d4736f';

      it('a prefix of a task inside the fence passes like the full id would', async () => {
        const { guard, tx } = make({
          caller: guest,
          rows: { p1: ProjectRole.PROJECT_VIEWER },
          tasks: { [ON_P1]: 'p1' },
        });
        await expect(
          guard.canActivate(ctx('readTaskByPrefix', { params: { id: PREFIX } })),
        ).resolves.toBe(true);
        // The existing checks run on the RESOLVED id, never the raw prefix.
        const findUnique = tx.task.findUnique as jest.Mock;
        expect(findUnique.mock.calls.some((c) => c[0].where.id === ON_P1)).toBe(true);
        expect(findUnique.mock.calls.some((c) => c[0].where.id === PREFIX)).toBe(false);
      });

      it('a prefix of a task outside the fence is 404 with no existence leak', async () => {
        const { guard, tx } = make({
          caller: guest,
          rows: { p1: ProjectRole.PROJECT_VIEWER },
          tasks: { [ON_P2]: 'p2' },
        });
        await expect(
          guard.canActivate(ctx('readTaskByPrefix', { params: { id: PREFIX } })),
        ).rejects.toBeInstanceOf(NotFoundException);
        // The out-of-fence row is never fetched by its resolved id either.
        const findUnique = tx.task.findUnique as jest.Mock;
        expect(findUnique.mock.calls.some((c) => c[0].where.id === ON_P2)).toBe(false);
      });

      it('an ambiguous prefix inside the fence is 409, never a silent pick', async () => {
        const { guard } = make({
          caller: guest,
          rows: { p1: ProjectRole.PROJECT_VIEWER },
          tasks: { [ON_P1]: 'p1', [ON_P1_B]: 'p1' },
        });
        await expect(
          guard.canActivate(ctx('readTaskByPrefix', { params: { id: PREFIX } })),
        ).rejects.toBeInstanceOf(ConflictException);
      });

      it('ambiguity counts only tasks inside the fence: one visible match resolves', async () => {
        const { guard } = make({
          caller: guest,
          rows: { p1: ProjectRole.PROJECT_VIEWER },
          tasks: { [ON_P1]: 'p1', [ON_P2]: 'p2' },
        });
        await expect(
          guard.canActivate(ctx('readTaskByPrefix', { params: { id: PREFIX } })),
        ).resolves.toBe(true);
      });

      it('a full UUID still passes through with no prefix query', async () => {
        const { guard, tx } = make({
          caller: guest,
          rows: { p1: ProjectRole.PROJECT_VIEWER },
          tasks: { [ON_P1]: 'p1' },
        });
        await expect(
          guard.canActivate(ctx('readTaskByPrefix', { params: { id: ON_P1 } })),
        ).resolves.toBe(true);
        expect(tx.$queryRaw as jest.Mock).not.toHaveBeenCalled();
      });

      it('PATCH with a prefix stays exact-id: 404', async () => {
        const { guard, tx } = make({
          caller: guest,
          rows: { p1: ProjectRole.PROJECT_MANAGER },
          tasks: { [ON_P1]: 'p1' },
        });
        await expect(
          guard.canActivate(ctx('writeTask', { method: 'PATCH', params: { id: PREFIX } })),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(tx.$queryRaw as jest.Mock).not.toHaveBeenCalled();
      });
    });

    it('writes need contributor or manager on the target project', async () => {
      const tasks = { t1: 'p1', t2: 'p2' };
      const viewer = make({ caller: guest, rows: { p1: ProjectRole.PROJECT_VIEWER }, tasks });
      await expect(
        viewer.guard.canActivate(ctx('writeTask', { method: 'PATCH', params: { id: 't1' } })),
      ).rejects.toBeInstanceOf(ForbiddenException);

      for (const role of [ProjectRole.PROJECT_CONTRIBUTOR, ProjectRole.PROJECT_MANAGER]) {
        const { guard } = make({ caller: guest, rows: { p1: role }, tasks });
        await expect(
          guard.canActivate(ctx('writeTask', { method: 'PATCH', params: { id: 't1' } })),
        ).resolves.toBe(true);
        // Never outside their projects: the other project's task does not exist.
        await expect(
          guard.canActivate(ctx('writeTask', { method: 'PATCH', params: { id: 't2' } })),
        ).rejects.toBeInstanceOf(NotFoundException);
        await expect(
          guard.canActivate(ctx('createInProject', { method: 'POST', body: { projectId: 'p1' } })),
        ).resolves.toBe(true);
        await expect(
          guard.canActivate(ctx('createInProject', { method: 'POST', body: { projectId: 'p2' } })),
        ).rejects.toBeInstanceOf(NotFoundException);
        await expect(
          guard.canActivate(ctx('createInProject', { method: 'POST', body: {} })),
        ).rejects.toBeInstanceOf(NotFoundException);
      }
    });

    it('a read target alone never makes a route writable', async () => {
      const { guard } = make({
        caller: guest,
        rows: { p1: ProjectRole.PROJECT_MANAGER },
        tasks: { t1: 'p1' },
      });
      await expect(
        guard.canActivate(ctx('readOnlyTarget', { method: 'DELETE', params: { id: 't1' } })),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('changes only their own comments, even with a global ADMIN role', async () => {
      const { guard } = make({
        caller: caller(WorkspaceRole.GUEST, UserRole.ADMIN),
        rows: { p1: ProjectRole.PROJECT_CONTRIBUTOR },
        taskComments: {
          mine: { projectId: 'p1', authorId: 'guest-user' },
          theirs: { projectId: 'p1', authorId: 'someone-else' },
        },
      });
      await expect(
        guard.canActivate(
          ctx('editTaskComment', { method: 'PATCH', params: { commentId: 'mine' } }),
        ),
      ).resolves.toBe(true);
      await expect(
        guard.canActivate(
          ctx('editTaskComment', { method: 'PATCH', params: { commentId: 'theirs' } }),
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('changing who is on a project needs PROJECT_MANAGER', async () => {
      const contributor = make({ caller: guest, rows: { p1: ProjectRole.PROJECT_CONTRIBUTOR } });
      await expect(
        contributor.guard.canActivate(
          ctx('manageMembers', { method: 'POST', params: { id: 'p1' } }),
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      const manager = make({ caller: guest, rows: { p1: ProjectRole.PROJECT_MANAGER } });
      await expect(
        manager.guard.canActivate(ctx('manageMembers', { method: 'POST', params: { id: 'p1' } })),
      ).resolves.toBe(true);
      await expect(
        manager.guard.canActivate(ctx('manageMembers', { method: 'POST', params: { id: 'p2' } })),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});

describe('GuestViewInterceptor', () => {
  const body = { id: 't1', createdBy: { firstName: 'Fixture', email: 'a@fixture.example' } };
  const run = async (handler: keyof Routes, projectCaller?: ProjectCaller) => {
    const interceptor = new GuestViewInterceptor(new Reflector());
    const context = ctx(handler, { projectCaller });
    return lastValueFrom(interceptor.intercept(context, { handle: () => of(body) }));
  };

  it('leaves every caller who is not a guest untouched', async () => {
    expect(await run('list', caller(WorkspaceRole.MEMBER))).toBe(body);
    expect(await run('list', undefined)).toBe(body);
  });

  it('redacts a project-scoped response for a guest', async () => {
    expect(await run('list', caller(WorkspaceRole.GUEST))).toEqual({
      id: 't1',
      createdBy: { firstName: 'Fixture' },
    });
  });

  it('leaves a guest their own account data on a self route', async () => {
    expect(await run('self', caller(WorkspaceRole.GUEST))).toBe(body);
  });
});
