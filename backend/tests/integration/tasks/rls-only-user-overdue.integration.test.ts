import { randomUUID } from 'crypto';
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
      // Second malformed row (Luna round 3): a workspace-B task sitting on a
      // workspace-A project. The project.workspaceId relation filter matches
      // it, so ONLY the top-level workspaceId predicate keeps it out of an
      // A caller's list.
      await h.admin.task.create({
        data: {
          workspaceId: f.b,
          projectId: f.projectA.id,
          title: 'B task on A project',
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
      // Both leak rows still exist in B, untouched by this call.
      expect(
        await h.admin.task.findMany({ where: { workspaceId: f.b, assignedToId: f.user.id } }),
      ).toHaveLength(2);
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
      // Malformed B row on an A project (Luna round 3): the project filter
      // matches it, so ONLY the top-level workspaceId predicate keeps it out
      // of the A caller's overdue list.
      const bOverdueOnAProject = await h.admin.task.create({
        data: {
          workspaceId: f.b,
          projectId: f.projectA.id,
          title: 'B overdue on A project',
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
      // The B rows are untouched and still overdue.
      for (const bRow of [bOverdue, bOverdueOnAProject]) {
        expect((await h.admin.task.findUnique({ where: { id: bRow.id } }))?.dueDate).toEqual(past);
      }
    });

    it(`${mode}: an A task whose project sits in workspace B is not returned`, async () => {
      const f = await h.fixture();
      const past = new Date('2026-01-05T00:00:00.000Z');
      const cleanA = await h.admin.task.create({
        data: {
          workspaceId: f.a,
          projectId: f.projectA.id,
          title: 'A clean',
          status: TaskStatus.PENDING,
          dueDate: past,
          assignedToId: f.user.id,
          createdById: f.user.id,
        },
      });
      // Malformed row (Luna's probe): an A task whose projectId points at a
      // workspace-B project. RLS never fences to-one includes, so in owner
      // mode the B project used to ride back on the row; with the relation
      // filter the task itself is not returned at all. Forced by raw SQL
      // because Prisma would reject the cross-workspace project reference.
      const crossProject = await h.admin.task.create({
        data: {
          workspaceId: f.a,
          projectId: f.projectA.id,
          title: 'A task on B project',
          status: TaskStatus.PENDING,
          dueDate: past,
          assignedToId: f.user.id,
          createdById: f.user.id,
        },
      });
      await h.admin
        .$executeRaw`UPDATE "tasks" SET "projectId" = ${f.projectB.id} WHERE "id" = ${crossProject.id}`;
      const { service } = h.service(mode, f.a);
      const userRows = await service.getUserTasks(f.a, f.user, f.user.id);
      expect(userRows.map((r) => r.id)).toEqual([cleanA.id]);
      const overdueRows = await service.getOverdueTasks(f.a, f.user);
      expect(overdueRows.map((r) => r.id)).toEqual([cleanA.id]);
      // The malformed row is untouched in the database.
      expect((await h.admin.task.findUnique({ where: { id: crossProject.id } }))?.projectId).toBe(
        f.projectB.id,
      );
    });

    it(`${mode}: getUserTasks with organizationId keeps the org clause AND the workspace clause`, async () => {
      const f = await h.fixture();
      const org1 = await h.admin.organization.create({
        data: { workspaceId: f.a, name: 'A org 1', type: 'BUSINESS', createdById: f.user.id },
      });
      const org2 = await h.admin.organization.create({
        data: { workspaceId: f.a, name: 'A org 2', type: 'BUSINESS', createdById: f.user.id },
      });
      const projectOrg1 = await h.admin.project.create({
        data: {
          workspaceId: f.a,
          organizationId: org1.id,
          projectNumber: randomUUID(),
          title: 'A org1 project',
          clientName: 'Synthetic',
          createdById: f.user.id,
        },
      });
      const projectOrg2 = await h.admin.project.create({
        data: {
          workspaceId: f.a,
          organizationId: org2.id,
          projectNumber: randomUUID(),
          title: 'A org2 project',
          clientName: 'Synthetic',
          createdById: f.user.id,
        },
      });
      const inOrg1 = await h.admin.task.create({
        data: {
          workspaceId: f.a,
          projectId: projectOrg1.id,
          title: 'A org1 task',
          status: TaskStatus.PENDING,
          assignedToId: f.user.id,
          createdById: f.user.id,
        },
      });
      // Same workspace, different org: the merged project filter must still
      // exclude it (proves the workspace clause did not drop organizationId).
      await h.admin.task.create({
        data: {
          workspaceId: f.a,
          projectId: projectOrg2.id,
          title: 'A org2 task',
          status: TaskStatus.PENDING,
          assignedToId: f.user.id,
          createdById: f.user.id,
        },
      });
      const { service } = h.service(mode, f.a);
      const rows = await service.getUserTasks(f.a, f.user, f.user.id, org1.id);
      expect(rows.map((r) => r.id)).toEqual([inOrg1.id]);
      // Org rows outlive the harness workspace purge (no FK from Organization
      // to Workspace, but Organization.createdBy restricts user deletion), so
      // drop them here; Task -> Project cascades.
      await h.admin.project.deleteMany({
        where: { id: { in: [projectOrg1.id, projectOrg2.id] } },
      });
      await h.admin.organization.deleteMany({ where: { id: { in: [org1.id, org2.id] } } });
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
