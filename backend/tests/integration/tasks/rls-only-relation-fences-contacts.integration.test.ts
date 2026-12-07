import { OrgType } from '@prisma/client';
import { dbSuite, TaskIsolationHarness } from './rls-only-harness';

dbSuite('PO-RLSONLY-3B-1: contact relation fences', () => {
  const h = new TaskIsolationHarness();
  beforeAll(() => h.start());
  afterAll(() => h.stop());

  for (const mode of ['owner', 'app'] as const) {
    it(`${mode}: contact reads null foreign organization and exclude foreign projects/counts`, async () => {
      const f = await h.fixture();
      const organizationB = await h.admin.organization.create({
        data: {
          workspaceId: f.b,
          name: 'B organization',
          type: OrgType.BUSINESS,
          createdById: f.user.id,
        },
      });
      await h.admin.contact.update({
        where: { id: f.contactA.id },
        data: { organizationId: organizationB.id },
      });
      await h.admin.project.update({
        where: { id: f.projectB.id },
        data: { contactId: f.contactA.id },
      });
      const documentA = await h.admin.document.create({
        data: {
          workspaceId: f.a,
          projectId: f.projectA.id,
          uploadedById: f.user.id,
          fileName: 'A.pdf',
          fileSize: 10,
          mimeType: 'application/pdf',
          s3Key: `a-contact-${f.projectA.id}.pdf`,
          s3Bucket: 'synthetic',
          tags: [],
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
          s3Key: `b-contact-${f.projectA.id}.pdf`,
          s3Bucket: 'synthetic',
          tags: [],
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
      const { contacts } = h.service(mode, f.a);

      const detail = (await contacts.findOne(f.a, f.user, f.contactA.id)) as any;
      expect(detail.organization).toBeNull();
      expect(detail.organizationId).toBeNull();
      expect(detail._count.projects).toBe(1);

      const page = await contacts.findAll(f.a, f.user);
      const listed = page.data.find((contact) => contact.id === f.contactA.id) as any;
      expect(listed.organization).toBeNull();
      expect(listed.organizationId).toBeNull();
      expect(listed._count.projects).toBe(1);

      const projectPage = await contacts.findContactProjects(f.a, f.user, f.contactA.id);
      expect(projectPage.data.map((project) => project.id)).toEqual([f.projectA.id]);
      expect((projectPage.data[0] as any)._count).toMatchObject({ documents: 1, comments: 1 });
      expect(projectPage.total).toBe(1);
      expect(projectPage.data[0].id).not.toBe(f.projectB.id);

      const stats = (await contacts.getContactStats(f.a, f.user)) as any;
      expect(stats.totalContacts).toBe(1);
      expect(stats.topContacts).toEqual([
        expect.objectContaining({ id: f.contactA.id, projectsCount: 1 }),
      ]);
      expect(commentA.id).toBeDefined();
      expect(documentA.id).toBeDefined();
      for (const foreignId of [organizationB.id, f.projectB.id]) {
        expect(JSON.stringify(detail)).not.toContain(foreignId);
        expect(JSON.stringify(page)).not.toContain(foreignId);
        expect(JSON.stringify(projectPage)).not.toContain(foreignId);
        expect(JSON.stringify(stats)).not.toContain(foreignId);
      }
    });
  }
});
