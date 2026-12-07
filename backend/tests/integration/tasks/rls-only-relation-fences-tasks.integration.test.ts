import { dbSuite, TaskIsolationHarness } from './rls-only-harness';

dbSuite('PO-RLSONLY-3B-1: task relation fences', () => {
  const h = new TaskIsolationHarness();
  beforeAll(() => h.start());
  afterAll(() => h.stop());

  for (const mode of ['owner', 'app'] as const) {
    it(`${mode}: task reads exclude foreign comments, subtasks, rows, and counts`, async () => {
      const f = await h.fixture();
      const commentA = await h.admin.taskComment.create({
        data: { workspaceId: f.a, taskId: f.taskA.id, authorId: f.user.id, content: 'A comment' },
      });
      await h.admin.taskComment.create({
        data: { workspaceId: f.b, taskId: f.taskA.id, authorId: f.user.id, content: 'B comment' },
      });
      const childA = await h.admin.task.create({
        data: {
          workspaceId: f.a,
          projectId: f.projectA.id,
          parentTaskId: f.taskA.id,
          title: 'A child',
          createdById: f.user.id,
        },
      });
      await h.admin.task.create({
        data: {
          workspaceId: f.b,
          projectId: f.projectB.id,
          parentTaskId: f.taskA.id,
          title: 'B child',
          createdById: f.user.id,
        },
      });
      const foreignTaskOnAProject = await h.admin.task.create({
        data: {
          workspaceId: f.b,
          projectId: f.projectA.id,
          title: 'B task on A project',
          createdById: f.user.id,
        },
      });
      const { service } = h.service(mode, f.a);

      const detail = await service.findOne(f.a, f.user, f.taskA.id);
      expect(detail.comments.map((comment: { id: string }) => comment.id)).toEqual([commentA.id]);

      const list = await service.findAll(f.a, f.user, {});
      const listed = list.data.find((task) => task.id === f.taskA.id) as any;
      expect(list.data.map((task) => task.id)).not.toContain(f.taskB.id);
      expect(list.data.map((task) => task.id)).not.toContain(foreignTaskOnAProject.id);
      expect(listed._count).toMatchObject({ comments: 1, subtasks: 1 });

      const projectTasks = await service.getProjectTasks(f.a, f.user, f.projectA.id);
      expect(projectTasks.map((task) => task.id)).not.toContain(foreignTaskOnAProject.id);
      expect((projectTasks.find((task) => task.id === f.taskA.id) as any)._count.comments).toBe(1);
      expect(projectTasks.find((task) => task.id === childA.id)).toBeDefined();
    });
  }
});
