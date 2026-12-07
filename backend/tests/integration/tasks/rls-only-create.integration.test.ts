import { BadRequestException, NotFoundException } from '@nestjs/common';
import { dbSuite, TaskIsolationHarness } from './rls-only-harness';

dbSuite('PO-RLSONLY-2C2 d: task create targets', () => {
  const h = new TaskIsolationHarness();
  beforeAll(() => h.start());
  afterAll(() => h.stop());

  for (const mode of ['owner', 'app'] as const) {
    for (const target of ['project', 'parent'] as const) {
      it(`${mode}: createInTx refuses a B ${target} without inserting`, async () => {
        const f = await h.fixture();
        const { service, context } = h.service(mode, f.a);
        const before = await h.admin.task.count({ where: { workspaceId: f.a } });
        const dto =
          target === 'project'
            ? { projectId: f.projectB.id, title: 'Foreign project' }
            : { projectId: f.projectA.id, parentTaskId: f.taskB.id, title: 'Foreign parent' };
        await expect(
          context.runForUser(f.user, (tx) => service.createInTx(tx, f.a, f.user, dto), f.a),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(await h.admin.task.count({ where: { workspaceId: f.a } })).toBe(before);
      });
    }

    it(`${mode}: createInTx rejects undefined workspace before querying`, async () => {
      const f = await h.fixture();
      const { service, context } = h.service(mode, f.a);
      await expect(
        context.runForUser(
          f.user,
          (tx) =>
            service.createInTx(tx, undefined as any, f.user, {
              projectId: f.projectB.id,
              title: 'No workspace',
            }),
          f.a,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  }
});
