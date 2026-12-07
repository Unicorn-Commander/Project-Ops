import { BadRequestException, NotFoundException } from '@nestjs/common';
import { dbSuite, TaskIsolationHarness } from './rls-only-harness';

dbSuite('PO-RLSONLY-2C2 b: task comments', () => {
  const h = new TaskIsolationHarness();
  beforeAll(() => h.start());
  afterAll(() => h.stop());

  for (const mode of ['owner', 'app'] as const) {
    for (const action of ['read', 'add', 'edit', 'delete'] as const) {
      it(`${mode}: cannot ${action} a foreign task comment`, async () => {
        const f = await h.fixture();
        const comment = await h.admin.taskComment.create({
          data: {
            workspaceId: f.b,
            taskId: f.taskB.id,
            authorId: f.user.id,
            content: 'B original',
          },
        });
        const { service } = h.service(mode, f.a);
        const call = {
          read: () => service.getTaskComments(f.a, f.user, f.taskB.id),
          add: () => service.addComment(f.a, f.user, f.taskB.id, { content: 'A injection' }),
          edit: () => service.updateComment(f.a, f.user, comment.id, 'A edit'),
          delete: () => service.removeComment(f.a, f.user, comment.id),
        }[action];
        await expect(call()).rejects.toBeInstanceOf(NotFoundException);
        expect(
          await h.admin.taskComment.findUniqueOrThrow({ where: { id: comment.id } }),
        ).toMatchObject({ content: 'B original', workspaceId: f.b });
        expect(await h.admin.taskComment.count({ where: { taskId: f.taskB.id } })).toBe(1);
      });
    }

    it(`${mode}: lists only comments stamped with the active workspace`, async () => {
      const f = await h.fixture();
      await h.admin.taskComment.create({
        data: { workspaceId: f.b, taskId: f.taskA.id, authorId: f.user.id, content: 'Wrong stamp' },
      });
      const { service } = h.service(mode, f.a);
      expect(await service.getTaskComments(f.a, f.user, f.taskA.id)).toEqual([]);
    });

    it(`${mode}: absent workspace is refused before comment queries`, async () => {
      const f = await h.fixture();
      const { service } = h.service(mode, f.a);
      await expect(
        service.getTaskComments(undefined as any, f.user, f.taskB.id),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.removeComment('', f.user, 'missing')).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  }
});
