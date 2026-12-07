import { DashboardService } from '../../../src/dashboard/dashboard.service';
import { dbSuite, TaskIsolationHarness } from './rls-only-harness';

dbSuite('PO-RLSONLY-3B dashboard activity', () => {
  const h = new TaskIsolationHarness();
  beforeAll(() => h.start());
  afterAll(() => h.stop());

  for (const mode of ['owner', 'app'] as const) {
    it(`${mode}: excludes an A audit row linked to a B project`, async () => {
      const f = await h.fixture();
      const good = await h.admin.auditLog.create({
        data: {
          workspaceId: f.a,
          userId: f.user.id,
          projectId: f.projectA.id,
          action: 'CREATE',
          resource: 'Project',
        },
      });
      await h.admin.auditLog.create({
        data: {
          workspaceId: f.a,
          userId: f.user.id,
          projectId: f.projectB.id,
          action: 'CREATE',
          resource: 'Project',
        },
      });
      const { context } = h.service(mode, f.a);
      const rows = await new DashboardService(h.owner, context).getRecentActivity(f.a, f.user);
      expect(rows.map((row) => row.id)).toEqual([good.id]);
      expect(JSON.stringify(rows)).not.toContain(f.projectB.id);
      expect(JSON.stringify(rows)).not.toContain(f.projectB.title);
    });
  }
});
