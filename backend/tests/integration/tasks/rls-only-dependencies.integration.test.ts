import { BadRequestException, NotFoundException } from '@nestjs/common';
import { TaskDependencyType } from '@prisma/client';
import { DependencyDirection } from '../../../src/tasks/dto/create-task-dependency.dto';
import { dbSuite, TaskIsolationHarness } from './rls-only-harness';

dbSuite('PO-RLSONLY-2C2 c: task dependencies', () => {
  const h = new TaskIsolationHarness();
  beforeAll(() => h.start());
  afterAll(() => h.stop());

  for (const mode of ['owner', 'app'] as const) {
    for (const check of ['detail', 'edges', 'page'] as const) {
      it(`${mode}: a B edge is absent from A ${check}`, async () => {
        const f = await h.fixture();
        await h.admin.taskDependency.create({
          data: {
            workspaceId: f.b,
            predecessorId: f.taskB.id,
            successorId: f.taskA.id,
            type: TaskDependencyType.FINISH_TO_START,
            createdById: f.user.id,
          },
        });
        const { service } = h.service(mode, f.a);
        if (check === 'detail') {
          expect((await service.findOne(f.a, f.user, f.taskA.id)).isBlocked).toBe(false);
        } else if (check === 'edges') {
          expect(await service.getDependencies(f.a, f.user, f.taskA.id)).toMatchObject({
            dependsOn: [],
            blocks: [],
          });
        } else {
          const rows = await service.getProjectTasks(f.a, f.user, f.projectA.id);
          expect(rows.find((row) => row.id === f.taskA.id)?.isBlocked).toBe(false);
        }
      });
    }

    it(`${mode}: B edges cannot cause false cycle detection in A`, async () => {
      const f = await h.fixture();
      const second = await h.admin.task.create({
        data: {
          workspaceId: f.a,
          projectId: f.projectA.id,
          title: 'A second',
          createdById: f.user.id,
        },
      });
      await h.admin.taskDependency.create({
        data: {
          workspaceId: f.b,
          predecessorId: second.id,
          successorId: f.taskA.id,
          createdById: f.user.id,
        },
      });
      const { service } = h.service(mode, f.a);
      const added = await service.addDependency(f.a, f.user, second.id, {
        taskId: f.taskA.id,
        direction: DependencyDirection.DEPENDS_ON,
      });
      expect(added.workspaceId).toBe(f.a);
    });

    if (mode === 'owner') {
      it('ignores an A-stamped cycle path through a B task', async () => {
        const f = await h.fixture();
        const second = await h.admin.task.create({
          data: {
            workspaceId: f.a,
            projectId: f.projectA.id,
            title: 'A second',
            createdById: f.user.id,
          },
        });
        // Legacy/malformed edges can carry A's stamp while touching a B task.
        // Without the endpoint predicates, the walk reaches second via B and
        // falsely rejects the new A-only edge as a cycle.
        await h.admin.taskDependency.createMany({
          data: [
            {
              workspaceId: f.a,
              predecessorId: f.taskB.id,
              successorId: f.taskA.id,
              createdById: f.user.id,
            },
            {
              workspaceId: f.a,
              predecessorId: second.id,
              successorId: f.taskB.id,
              createdById: f.user.id,
            },
          ],
        });
        const { service } = h.service('owner', f.a);
        await expect(
          service.addDependency(f.a, f.user, second.id, {
            taskId: f.taskA.id,
            direction: DependencyDirection.DEPENDS_ON,
          }),
        ).resolves.toMatchObject({ workspaceId: f.a });
      });
    }

    for (const action of ['read', 'remove'] as const) {
      it(`${mode}: cannot ${action} a B dependency`, async () => {
        const f = await h.fixture();
        const edge = await h.admin.taskDependency.create({
          data: {
            workspaceId: f.b,
            predecessorId: f.taskA.id,
            successorId: f.taskB.id,
            createdById: f.user.id,
          },
        });
        const { service } = h.service(mode, f.a);
        const call =
          action === 'read'
            ? service.getDependencies(f.a, f.user, f.taskB.id)
            : service.removeDependency(f.a, f.user, f.taskA.id, edge.id);
        await expect(call).rejects.toBeInstanceOf(NotFoundException);
        expect(await h.admin.taskDependency.findUnique({ where: { id: edge.id } })).not.toBeNull();
      });
    }

    it(`${mode}: removes an edge whose endpoints and stamp are in A`, async () => {
      const f = await h.fixture();
      const second = await h.admin.task.create({
        data: {
          workspaceId: f.a,
          projectId: f.projectA.id,
          title: 'A second',
          createdById: f.user.id,
        },
      });
      const edge = await h.admin.taskDependency.create({
        data: {
          workspaceId: f.a,
          predecessorId: f.taskA.id,
          successorId: second.id,
          createdById: f.user.id,
        },
      });
      const { service } = h.service(mode, f.a);
      await expect(
        service.removeDependency(f.a, f.user, f.taskA.id, edge.id),
      ).resolves.toMatchObject({ message: 'Dependency deleted successfully' });
      expect(await h.admin.taskDependency.findUnique({ where: { id: edge.id } })).toBeNull();
    });

    it(`${mode}: missing workspace fails before dependency queries`, async () => {
      const f = await h.fixture();
      const { service } = h.service(mode, f.a);
      await expect(
        service.getDependencies(undefined as any, f.user, f.taskA.id),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.removeDependency('', f.user, f.taskA.id, 'missing'),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.findOne('', f.user, f.taskA.id)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(service.getProjectTasks('', f.user, f.projectA.id)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  }
});
