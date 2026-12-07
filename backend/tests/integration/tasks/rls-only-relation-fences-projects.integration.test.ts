import { DocumentStatus } from '@prisma/client';
import { dbSuite, TaskIsolationHarness } from './rls-only-harness';

dbSuite('PO-RLSONLY-3B-1: project relation fences', () => {
  const h = new TaskIsolationHarness();
  beforeAll(() => h.start());
  afterAll(() => h.stop());

  for (const mode of ['owner', 'app'] as const) {
    it(`${mode}: project reads null foreign contact and exclude foreign content/counts`, async () => {
      const f = await h.fixture();
      const contactB = await h.admin.contact.create({
        data: {
          workspaceId: f.b,
          firstName: 'B',
          lastName: 'Contact',
          email: `contact-${f.taskB.id}@po-rlsonly-3b.example.com`,
          createdById: f.user.id,
        },
      });
      await h.admin.project.update({
        where: { id: f.projectA.id },
        data: { contactId: contactB.id },
      });
      const documentA = await h.admin.document.create({
        data: {
          workspaceId: f.a,
          projectId: f.projectA.id,
          uploadedById: f.user.id,
          fileName: 'A.pdf',
          fileSize: 10,
          mimeType: 'application/pdf',
          s3Key: `a-${f.projectA.id}.pdf`,
          s3Bucket: 'synthetic',
          tags: [],
          status: DocumentStatus.UPLOADED,
        },
      });
      await h.admin.document.create({
        data: {
          workspaceId: f.b,
          projectId: f.projectA.id,
          uploadedById: f.user.id,
          fileName: 'B.pdf',
          fileSize: 10,
          mimeType: 'application/pdf',
          s3Key: `b-${f.projectA.id}.pdf`,
          s3Bucket: 'synthetic',
          tags: [],
          status: DocumentStatus.UPLOADED,
        },
      });
      const commentA = await h.admin.comment.create({
        data: {
          workspaceId: f.a,
          projectId: f.projectA.id,
          authorId: f.user.id,
          content: 'A comment',
        },
      });
      await h.admin.comment.create({
        data: {
          workspaceId: f.b,
          projectId: f.projectA.id,
          authorId: f.user.id,
          content: 'B comment',
        },
      });
      const { projects } = h.service(mode, f.a);

      const detail = (await projects.findOne(f.a, f.user, f.projectA.id)) as any;
      expect(detail.contact).toBeNull();
      expect(detail.documents.map((document: { id: string }) => document.id)).toEqual([
        documentA.id,
      ]);
      expect(detail.comments.map((comment: { id: string }) => comment.id)).toEqual([commentA.id]);
      expect(detail._count).toMatchObject({ documents: 1, comments: 1 });

      const page = await projects.findAll(f.a, f.user, { where: { id: f.projectA.id } });
      expect(page.projects).toHaveLength(1);
      expect((page.projects[0] as any).contact).toBeNull();
      expect((page.projects[0] as any)._count).toMatchObject({ documents: 1, comments: 1 });
    });
  }
});
