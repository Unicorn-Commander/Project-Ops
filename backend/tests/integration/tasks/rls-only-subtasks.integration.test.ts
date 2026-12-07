import { BadRequestException, NotFoundException } from '@nestjs/common';
import { TasksService } from '../../../src/tasks/tasks.service';
import { dbSuite, TaskIsolationHarness } from './rls-only-harness';

dbSuite('PO-RLSONLY-2D: task subtask reads', () => {
  const h = new TaskIsolationHarness();
  beforeAll(() => h.start());
  afterAll(() => h.stop());

  for (const mode of ['owner', 'app'] as const) {
    it(`${mode}: subtasks of a B parent 404 and leak no B rows`, async () => {
      const f = await h.fixture();
      const childB = await h.admin.task.create({
        data: {
          workspaceId: f.b,
          projectId: f.projectB.id,
          title: 'B child',
          parentTaskId: f.taskB.id,
          createdById: f.user.id,
        },
      });
      const { service } = h.service(mode, f.a);
      await expect(service.getSubtasks(f.a, f.user, f.taskB.id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(await h.admin.task.findMany({ where: { parentTaskId: f.taskB.id } })).toHaveLength(1);
      expect((await h.admin.task.findUnique({ where: { id: childB.id } }))?.title).toBe('B child');
    });

    it(`${mode}: only the A child is listed and the count excludes B`, async () => {
      const f = await h.fixture();
      const parent = await h.admin.task.create({
        data: {
          workspaceId: f.a,
          projectId: f.projectA.id,
          title: 'A parent',
          createdById: f.user.id,
        },
      });
      const childA = await h.admin.task.create({
        data: {
          workspaceId: f.a,
          projectId: f.projectA.id,
          title: 'A child',
          parentTaskId: parent.id,
          createdById: f.user.id,
        },
      });
      // Forced by raw SQL: the app role cannot write B rows (RLS), so the
      // cross-workspace child can only exist as legacy/malformed data.
      await h.admin.$executeRawUnsafe(
        `UPDATE tasks SET "parentTaskId" = $1 WHERE id = $2`,
        parent.id,
        f.taskB.id,
      );
      // Malformed nested rows hanging off the RETURNED child: one B comment
      // and one B subtask, inserted with the owner/admin client (bypasses
      // RLS, like the fixture above), plus one A comment and one A subtask.
      // These make _count.comments/_count.subtasks non-zero, so the
      // workspaceId fence on the count relation filters is what the
      // assertions below actually exercise.
      await h.admin.taskComment.create({
        data: { workspaceId: f.b, taskId: childA.id, authorId: f.user.id, content: 'B comment' },
      });
      await h.admin.task.create({
        data: {
          workspaceId: f.b,
          projectId: f.projectB.id,
          title: 'B sub',
          parentTaskId: childA.id,
          createdById: f.user.id,
        },
      });
      await h.admin.taskComment.create({
        data: { workspaceId: f.a, taskId: childA.id, authorId: f.user.id, content: 'A comment' },
      });
      await h.admin.task.create({
        data: {
          workspaceId: f.a,
          projectId: f.projectA.id,
          title: 'A sub',
          parentTaskId: childA.id,
          createdById: f.user.id,
        },
      });
      const { service } = h.service(mode, f.a);
      const rows = await service.getSubtasks(f.a, f.user, parent.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe(childA.id);
      // Only the A rows count: the B comment and B subtask are excluded by
      // the workspaceId fence on the _count relation filters.
      expect((rows[0] as any)._count.subtasks).toBe(1);
      expect((rows[0] as any)._count.comments).toBe(1);
    });
  }
});

describe('PO-RLSONLY-2D: getSubtasks workspace guard (no DB)', () => {
  function makeService() {
    const tx: any = {
      task: {
        findUnique: jest.fn(async () => ({ id: 'parent' })),
        findMany: jest.fn(async () => []),
      },
      taskDependency: { findMany: jest.fn(async () => []) },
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
    it(`workspace id ${JSON.stringify(bad)} throws before any query`, async () => {
      const { service, tx } = makeService();
      await expect(
        service.getSubtasks(bad as any, { id: 'u1' } as any, 'parent'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(tx.task.findUnique).not.toHaveBeenCalled();
      expect(tx.task.findMany).not.toHaveBeenCalled();
      expect(tx.taskDependency.findMany).not.toHaveBeenCalled();
    });
  }
});
