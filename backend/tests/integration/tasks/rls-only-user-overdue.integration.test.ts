import { BadRequestException } from '@nestjs/common';
import { TaskStatus } from '@prisma/client';
import { TasksService } from '../../../src/tasks/tasks.service';
import { dbSuite, TaskIsolationHarness } from './rls-only-harness';

dbSuite('PO-RLSONLY-2E: user task lists + overdue reads', () => {
  const h = new TaskIsolationHarness();
  beforeAll(() => h.start());
  afterAll(() => h.stop());

  for (const mode of ['owner', 'app'] as const) {
    it(`${mode}: getUserTasks lists only A tasks and counts only A comments`, async () => {
      const f = await h.fixture();
      // An A task assigned to the A user: the one row this call may return.
      const mineA = await h.admin.task.create({
        data: {
          workspaceId: f.a,
          projectId: f.projectA.id,
          title: 'A mine',
          status: TaskStatus.PENDING,
          assignedToId: f.user.id,
          createdById: f.user.id,
        },
      });
      // Malformed legacy row (the #245 probe fixture): a workspace-B task
      // assigned to the A user. The app role cannot write B rows (RLS), so it
      // can only exist as pre-tenancy data; the owner client inserts it.
      await h.admin.task.create({
        data: {
          workspaceId: f.b,
          projectId: f.projectB.id,
          title: 'B leak',
          status: TaskStatus.PENDING,
          assignedToId: f.user.id,
          createdById: f.user.id,
        },
      });
      // Both comments hang off the RETURNED row, one per workspace, so the
      // _count.comments fence is what the assertion below exercises.
      await h.admin.taskComment.create({
        data: { workspaceId: f.a, taskId: mineA.id, authorId: f.user.id, content: 'A comment' },
      });
      await h.admin.taskComment.create({
        data: { workspaceId: f.b, taskId: mineA.id, authorId: f.user.id, content: 'B comment' },
      });
      const { service } = h.service(mode, f.a);
      const rows = await service.getUserTasks(f.a, f.user, f.user.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe(mineA.id);
      expect((rows[0] as any)._count.comments).toBe(1);
      // The leak row still exists in B, untouched by this call.
      expect(
        await h.admin.task.findMany({ where: { workspaceId: f.b, assignedToId: f.user.id } }),
      ).toHaveLength(1);
    });

    it(`${mode}: getOverdueTasks lists only A overdue rows`, async () => {
      const f = await h.fixture();
      const past = new Date('2026-01-05T00:00:00.000Z');
      const mineOverdueA = await h.admin.task.create({
        data: {
          workspaceId: f.a,
          projectId: f.projectA.id,
          title: 'A overdue',
          status: TaskStatus.PENDING,
          dueDate: past,
          assignedToId: f.user.id,
          createdById: f.user.id,
        },
      });
      // Malformed B row: overdue and (coincidentally) assigned to the A user.
      const bOverdue = await h.admin.task.create({
        data: {
          workspaceId: f.b,
          projectId: f.projectB.id,
          title: 'B overdue',
          status: TaskStatus.PENDING,
          dueDate: past,
          assignedToId: f.user.id,
          createdById: f.user.id,
        },
      });
      const { service } = h.service(mode, f.a);
      const rows = await service.getOverdueTasks(f.a, f.user);
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe(mineOverdueA.id);
      // The B row is untouched and still overdue.
      expect((await h.admin.task.findUnique({ where: { id: bOverdue.id } }))?.dueDate).toEqual(
        past,
      );
    });

    it(`${mode}: an absent workspace id is refused before any query`, async () => {
      const f = await h.fixture();
      const { service } = h.service(mode, f.a);
      await expect(service.getUserTasks('' as any, f.user, f.user.id)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(service.getOverdueTasks('   ' as any, f.user)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  }
});

describe('PO-RLSONLY-2E: workspace guard (no DB)', () => {
  function makeService() {
    const tx: any = {
      task: { findMany: jest.fn(async () => []) },
      taskDependency: { findMany: jest.fn(async () => []) },
      organization: { findFirst: jest.fn(async () => ({ id: 'org' })) },
    };
    const service = new TasksService(
      tx,
      { runForUser: jest.fn(async (_u: any, fn: any) => fn(tx)) } as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
    );
    return { service, tx };
  }

  for (const bad of [undefined, null, '', '   '] as const) {
    for (const call of [
      (s: TasksService, u: any) => s.getUserTasks(bad as any, u, 'c1'),
      (s: TasksService, u: any) => s.getOverdueTasks(bad as any, u),
    ] as const) {
      it(`workspace id ${JSON.stringify(bad)} throws before any query`, async () => {
        const { service, tx } = makeService();
        await expect(call(service, { id: 'c1' } as any)).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(tx.task.findMany).not.toHaveBeenCalled();
      });
    }
  }
});
