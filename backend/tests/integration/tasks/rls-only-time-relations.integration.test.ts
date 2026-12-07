import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { dbSuite, TaskIsolationHarness } from './rls-only-harness';
import { TimeEntryService } from '../../../src/time-tracking/time-entry.service';
import { TimerService } from '../../../src/time-tracking/timer.service';
import { ReportsService } from '../../../src/time-tracking/reports.service';

dbSuite('PO-RLSONLY-3B time entry relations', () => {
  const h = new TaskIsolationHarness();
  beforeAll(() => h.start());
  afterAll(() => h.stop());

  for (const mode of ['owner', 'app'] as const) {
    it(`${mode}: excludes foreign project and task from responses and CSV`, async () => {
      const f = await h.fixture();
      const foreignProjectTitle = 'Foreign project private title';
      const foreignTaskTitle = 'Foreign task private title';
      await h.admin.project.update({
        where: { id: f.projectB.id },
        data: { title: foreignProjectTitle },
      });
      await h.admin.task.update({
        where: { id: f.taskB.id },
        data: { title: foreignTaskTitle },
      });
      const { context } = h.service(mode, f.a);
      const entries = new TimeEntryService(
        h.owner,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        context,
      );
      const timer = new TimerService(
        h.owner,
        { resolveBillablePolicy: jest.fn().mockResolvedValue({ projectId: f.projectA.id }) } as any,
        {} as any,
        {} as any,
        new ConfigService({ TIMER_START_STOPS_RUNNING: 'true' }),
        context,
      );
      const reports = new ReportsService(h.owner, context);
      const malformedTask = await h.admin.task.create({
        data: {
          workspaceId: f.a,
          projectId: f.projectB.id,
          title: 'A task pointing to a foreign project',
          createdById: f.user.id,
        },
      });
      await expect(
        entries.logTime(f.a, f.user, { taskId: malformedTask.id, durationMinutes: 60 }),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        timer.startTimer(f.a, f.user, { taskId: malformedTask.id }),
      ).rejects.toBeInstanceOf(NotFoundException);
      const make = (projectId: string, taskId: string | null, endedAt: Date | null) =>
        h.admin.timeEntry.create({
          data: {
            workspaceId: f.a,
            userId: f.user.id,
            projectId,
            taskId,
            startedAt: new Date('2026-11-01T10:00:00Z'),
            endedAt,
            durationSeconds: endedAt ? 3600 : null,
            description: 'synthetic entry',
          },
        });
      const good = await make(f.projectA.id, f.taskA.id, new Date('2026-11-01T11:00:00Z'));
      const foreignProject = await make(
        f.projectB.id,
        f.taskB.id,
        new Date('2026-11-01T11:00:00Z'),
      );
      const foreignTask = await make(f.projectA.id, f.taskB.id, new Date('2026-11-01T11:00:00Z'));
      await make(f.projectB.id, null, null);
      await h.admin.timeEntry.updateMany({
        where: { id: { in: [good.id, foreignProject.id, foreignTask.id] } },
        data: { approvalStatus: 'APPROVED', billableAmount: 10 },
      });

      const listed = await entries.list(f.a, f.user, {});
      expect(listed.meta.total).toBe(1);
      expect(listed.data.map((row) => row.id)).toEqual([good.id]);
      for (const secret of [f.projectB.id, f.taskB.id, foreignProjectTitle, foreignTaskTitle]) {
        expect(JSON.stringify(listed)).not.toContain(secret);
      }
      await expect(entries.findOne(f.a, f.user, foreignProject.id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await expect(entries.findOne(f.a, f.user, foreignTask.id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(await timer.getRunning(f.a, f.user)).toBeNull();
      await expect(timer.startTimer(f.a, f.user, { projectId: f.projectA.id })).rejects.toThrow(
        'A timer is already running',
      );
      const csv = await reports.exportCsv(f.a, f.user, {});
      expect(csv).toContain(f.projectA.projectNumber);
      expect(csv).not.toContain(f.projectB.projectNumber);
      expect(csv).not.toContain(f.taskB.title);
      expect(csv).not.toContain(foreignProjectTitle);
      expect(csv).not.toContain(foreignTaskTitle);
      expect(csv).not.toContain(f.projectB.id);
      expect(csv).not.toContain(f.taskB.id);
      const wip = await reports.getWip(f.a, f.user);
      expect(wip.rows.map((row) => row.projectId)).toEqual([f.projectA.id]);
      expect(JSON.stringify(wip)).not.toContain(f.projectB.projectNumber);
      expect(wip.totalWip).toBe(10);
    });
  }
});
