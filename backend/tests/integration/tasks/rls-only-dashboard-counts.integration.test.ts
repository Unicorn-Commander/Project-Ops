import { randomUUID } from 'crypto';
import { DashboardService } from '../../../src/dashboard/dashboard.service';
import { dbSuite, TaskIsolationHarness } from './rls-only-harness';

dbSuite('PO-RLSONLY-3B dashboard project counts', () => {
  const h = new TaskIsolationHarness();
  beforeAll(() => h.start());
  afterAll(() => h.stop());

  for (const mode of ['owner', 'app'] as const) {
    it(`${mode}: counts only documents and comments in the active workspace`, async () => {
      const f = await h.fixture();
      for (const workspaceId of [f.a, f.b]) {
        await h.admin.document.create({
          data: {
            workspaceId,
            projectId: f.projectA.id,
            uploadedById: f.user.id,
            fileName: `${workspaceId}.pdf`,
            fileSize: 1,
            mimeType: 'application/pdf',
            s3Key: randomUUID(),
            s3Bucket: 'synthetic',
            tags: [],
          },
        });
        await h.admin.comment.create({
          data: {
            workspaceId,
            projectId: f.projectA.id,
            authorId: f.user.id,
            content: 'synthetic',
          },
        });
      }
      const { context } = h.service(mode, f.a);
      const dashboard = new DashboardService(h.owner, context);
      const rows = await context.runForUser(
        f.user,
        (tx) => dashboard.getRecentProjects(tx, f.a, 10, f.user),
        f.a,
      );
      expect(rows.find((row) => row.id === f.projectA.id)?._count).toEqual({
        documents: 1,
        comments: 1,
      });
    });
  }
});
