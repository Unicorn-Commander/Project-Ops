import { NotFoundException, BadRequestException } from '@nestjs/common';
import { TaskStatus, UserRole } from '@prisma/client';
import { dbSuite, TaskIsolationHarness } from './rls-only-harness';

dbSuite('PO-RLSONLY-2C2 a: task writes', () => {
  const h = new TaskIsolationHarness();
  beforeAll(() => h.start());
  afterAll(() => h.stop());

  for (const mode of ['owner', 'app'] as const) {
    it(`${mode}: foreign task writes return 404 and preserve the row`, async () => {
      const f = await h.fixture();
      const { service } = h.service(mode, f.a);
      const before = await h.admin.task.findUniqueOrThrow({ where: { id: f.taskB.id } });
      const calls = [
        () => service.update(f.a, f.user, f.taskB.id, { title: 'changed' }, UserRole.ADMIN),
        () => service.updateStatus(f.a, f.user, f.taskB.id, TaskStatus.IN_PROGRESS),
        () => service.assignTask(f.a, f.user, f.taskB.id, f.user.id),
        () => service.markComplete(f.a, f.user, f.taskB.id),
        () => service.remove(f.a, f.user, f.taskB.id),
      ];
      for (const call of calls) await expect(call()).rejects.toBeInstanceOf(NotFoundException);
      const after = await h.admin.task.findUniqueOrThrow({ where: { id: f.taskB.id } });
      expect(after).toEqual(before);
    });

    it(`${mode}: missing workspace fails before task queries`, async () => {
      const f = await h.fixture();
      const { service } = h.service(mode, f.a);
      await expect(
        service.update(undefined as any, f.user, f.taskB.id, { title: 'changed' }, UserRole.ADMIN),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.remove('', f.user, f.taskB.id)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  }

  it('owner: moving a task after its pre-read prevents the update', async () => {
    const f = await h.fixture();
    const { service, context } = h.service('owner', f.a);
    const original = context.runForUser.bind(context);
    let moved = false;
    context.runForUser = ((user: any, fn: any, ws: string) =>
      original(
        user,
        async (tx) => {
          const task = new Proxy(tx.task, {
            get(target, key) {
              if (key === 'update') {
                return async (args: any) => {
                  if (!moved) {
                    moved = true;
                    await h.admin.task.update({
                      where: { id: f.taskA.id },
                      data: { workspaceId: f.b },
                    });
                  }
                  return target.update(args);
                };
              }
              return (target as any)[key];
            },
          });
          return fn(
            new Proxy(tx, { get: (target, key) => (key === 'task' ? task : (target as any)[key]) }),
          );
        },
        ws,
      )) as any;
    await expect(
      service.update(f.a, f.user, f.taskA.id, { title: 'changed' }, UserRole.ADMIN),
    ).rejects.toThrow();
    expect(moved).toBe(true);
    expect((await h.admin.task.findUniqueOrThrow({ where: { id: f.taskA.id } })).title).toBe(
      'A task',
    );
  });
});
