import { ConfigService } from '@nestjs/config';
import { HomeSummaryService } from '../../../src/home-summary/home-summary.service';
import { UsersService } from '../../../src/users/users.service';
import { dbSuite, TaskIsolationHarness } from './rls-only-harness';

dbSuite('PO-RLSONLY-3B home summary and user counts', () => {
  const h = new TaskIsolationHarness();
  beforeAll(() => h.start());
  afterAll(() => h.stop());

  for (const mode of ['owner', 'app'] as const) {
    it(`${mode}: excludes foreign-project tasks from home metrics and subtitle`, async () => {
      const f = await h.fixture();
      const foreign = await h.admin.task.create({
        data: {
          workspaceId: f.a,
          projectId: f.projectB.id,
          title: 'malformed home task',
          createdById: f.user.id,
        },
      });
      const prisma = mode === 'owner' ? h.owner : h.app;
      const home = new HomeSummaryService(
        prisma,
        new ConfigService({ FRONTEND_URL: 'https://example.com' }),
      );
      const summary = await home.summary(f.a, f.user.email);
      expect(
        summary.metrics.find((metric) => metric.label === 'Open tasks assigned to you')?.value,
      ).toBe(1);
      expect(summary.items.map((item) => item.title)).toContain(f.taskA.title);
      expect(JSON.stringify(summary)).not.toContain(foreign.id);
      expect(JSON.stringify(summary)).not.toContain(f.projectB.title);
    });

    it(`${mode}: user relation counts include only active workspace rows`, async () => {
      const f = await h.fixture();
      await h.admin.project.update({
        where: { id: f.projectA.id },
        data: { assignedToId: f.user.id },
      });
      await h.admin.project.update({
        where: { id: f.projectB.id },
        data: { assignedToId: f.user.id },
      });
      await h.admin.comment.create({
        data: { workspaceId: f.a, projectId: f.projectA.id, authorId: f.user.id, content: 'A' },
      });
      await h.admin.comment.create({
        data: { workspaceId: f.b, projectId: f.projectB.id, authorId: f.user.id, content: 'B' },
      });
      const prisma = mode === 'owner' ? h.owner : h.app;
      const user = await new UsersService(prisma).findOneInWorkspace(f.a, f.user.id);
      expect(user._count).toEqual(
        mode === 'owner'
          ? { createdProjects: 1, assignedProjects: 1, comments: 1 }
          : { createdProjects: 0, assignedProjects: 0, comments: 0 },
      );
    });
  }
});
