import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ClientApprovalStatus, DocumentStatus } from '@prisma/client';
import { randomUUID } from 'crypto';
import { dbSuite, TaskIsolationHarness } from './rls-only-harness';

dbSuite('PO-RLSONLY-2F approvals and project fences', () => {
  const h = new TaskIsolationHarness();

  beforeAll(() => h.start());
  afterAll(() => h.stop());

  describe('approvals root predicates', () => {
    for (const mode of ['owner', 'app'] as const) {
      it(`${mode}: never reads or changes workspace B approvals`, async () => {
        const f = await h.fixture();
        const { approvals } = h.service(mode, f.a);
        const approvalA = await h.admin.approval.create({
          data: {
            workspaceId: f.a,
            entityType: 'DOCUMENT',
            entityId: randomUUID(),
            projectId: f.projectA.id,
            approverContactId: f.contactA.id,
            requestedById: f.user.id,
          },
        });
        const approvalB = await h.admin.approval.create({
          data: {
            workspaceId: f.b,
            entityType: 'DOCUMENT',
            entityId: randomUUID(),
            projectId: f.projectB.id,
            requestedById: f.user.id,
          },
        });
        await h.admin.approval.create({
          data: {
            workspaceId: f.a,
            entityType: 'DOCUMENT',
            entityId: randomUUID(),
            projectId: f.projectB.id,
            approverContactId: f.contactA.id,
            requestedById: f.user.id,
          },
        });
        const beforeB = await h.admin.approval.findUniqueOrThrow({ where: { id: approvalB.id } });

        await expect(approvals.listForProject(f.a, f.user, f.projectA.id)).resolves.toMatchObject({
          data: [{ id: approvalA.id }],
          total: 1,
        });
        await expect(approvals.listForProject(f.a, f.user, f.projectB.id)).rejects.toBeInstanceOf(
          NotFoundException,
        );
        await expect(approvals.listForContact(f.a, f.user)).resolves.toMatchObject({
          data: [{ id: approvalA.id }],
          total: 1,
        });
        await expect(
          approvals.decide(f.a, f.user, approvalB.id, {
            decision: ClientApprovalStatus.APPROVED,
          }),
        ).rejects.toBeInstanceOf(NotFoundException);
        await expect(
          approvals.request(f.a, f.user, {
            entityType: 'DOCUMENT',
            entityId: randomUUID(),
            projectId: f.projectB.id,
          }),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(await h.admin.approval.findUniqueOrThrow({ where: { id: approvalB.id } })).toEqual(
          beforeB,
        );
      });
    }

    for (const mode of ['owner', 'app'] as const) {
      it(`${mode}: rejects a missing workspace before approval queries`, async () => {
        const f = await h.fixture();
        const { approvals } = h.service(mode, f.a);
        await expect(
          approvals.listForProject(undefined as any, f.user, f.projectA.id),
        ).rejects.toBeInstanceOf(BadRequestException);
        await expect(approvals.listForContact('', f.user)).rejects.toBeInstanceOf(
          BadRequestException,
        );
        await expect(
          approvals.decide(undefined as any, f.user, randomUUID(), {
            decision: ClientApprovalStatus.APPROVED,
          }),
        ).rejects.toBeInstanceOf(BadRequestException);
      });
    }
  });

  describe('triage proposal root and proposed-project predicates', () => {
    for (const mode of ['owner', 'app'] as const) {
      it(`${mode}: excludes a workspace A proposal pointing at project B`, async () => {
        const f = await h.fixture();
        const { triage } = h.service(mode, f.a);
        const visible = await h.admin.triageProposal.create({
          data: {
            workspaceId: f.a,
            rawText: 'A proposal',
            proposedTitle: 'A proposal',
            proposedProjectId: f.projectA.id,
            createdById: f.user.id,
          },
        });
        await h.admin.triageProposal.create({
          data: {
            workspaceId: f.a,
            rawText: 'Malformed proposal',
            proposedTitle: 'Malformed proposal',
            proposedProjectId: f.projectB.id,
            createdById: f.user.id,
          },
        });
        await h.admin.triageProposal.create({
          data: {
            workspaceId: f.b,
            rawText: 'B proposal',
            proposedTitle: 'B proposal',
            proposedProjectId: f.projectB.id,
            createdById: f.user.id,
          },
        });

        await expect(triage.listProposals(f.a, f.user)).resolves.toMatchObject([
          { id: visible.id },
        ]);
      });
    }

    for (const mode of ['owner', 'app'] as const) {
      it(`${mode}: rejects a missing workspace before proposal reads`, async () => {
        const f = await h.fixture();
        const { triage } = h.service(mode, f.a);
        await expect(triage.listProposals(undefined as any, f.user)).rejects.toBeInstanceOf(
          BadRequestException,
        );
        await expect(triage.listInbox('', f.user)).rejects.toBeInstanceOf(BadRequestException);
      });
    }
  });

  describe('documents, client portal, and tasks project fences', () => {
    for (const mode of ['owner', 'app'] as const) {
      it(`${mode}: excludes malformed foreign-project rows`, async () => {
        const f = await h.fixture();
        const { documents, clientPortal, service: tasks } = h.service(mode, f.a);
        await h.admin.project.update({
          where: { id: f.projectB.id },
          data: { contactId: f.contactA.id },
        });
        const makeDocument = (projectId: string, name: string) =>
          h.admin.document.create({
            data: {
              workspaceId: f.a,
              projectId,
              uploadedById: f.user.id,
              fileName: name,
              fileSize: 10,
              mimeType: 'application/pdf',
              s3Key: `${randomUUID()}/${name}`,
              s3Bucket: 'synthetic',
              tags: [],
              isClientVisible: true,
              status: DocumentStatus.UPLOADED,
            },
          });
        const normalDocument = await makeDocument(f.projectA.id, 'a.pdf');
        const malformedDocument = await makeDocument(f.projectB.id, 'foreign.pdf');
        const malformedTask = await h.admin.task.create({
          data: {
            workspaceId: f.a,
            projectId: f.projectB.id,
            title: 'Malformed task',
            createdById: f.user.id,
          },
        });

        await expect(documents.findAll(f.a, f.user)).resolves.toMatchObject({
          documents: [{ id: normalDocument.id }],
          total: 1,
        });
        await expect(documents.findOne(f.a, f.user, malformedDocument.id)).rejects.toBeInstanceOf(
          NotFoundException,
        );
        await expect(
          documents.update(f.a, f.user, malformedDocument.id, { description: 'changed' }),
        ).rejects.toBeInstanceOf(NotFoundException);

        await expect(clientPortal.getDocuments(f.a, f.user)).resolves.toMatchObject([
          { id: normalDocument.id },
        ]);
        await expect(tasks.findAll(f.a, f.user, {})).resolves.toMatchObject({
          data: [{ id: f.taskA.id }],
          total: 1,
        });
        await expect(tasks.findOne(f.a, f.user, malformedTask.id)).rejects.toBeInstanceOf(
          NotFoundException,
        );
      });
    }
  });

  describe('task guest fence composition', () => {
    for (const mode of ['owner', 'app'] as const) {
      it(`${mode}: retains the main guest-visible task set and workspace fence`, async () => {
        const f = await h.fixture();
        const hiddenProject = await h.admin.project.create({
          data: {
            workspaceId: f.a,
            projectNumber: randomUUID(),
            title: 'Hidden from guest',
            clientName: 'Synthetic',
            createdById: f.user.id,
          },
        });
        const hiddenTask = await h.admin.task.create({
          data: {
            workspaceId: f.a,
            projectId: hiddenProject.id,
            title: 'Hidden from guest',
            createdById: f.user.id,
          },
        });
        const { service: tasks } = h.service(mode, f.a);

        await expect(tasks.findAll(f.a, f.guestUser, {})).resolves.toMatchObject({
          data: [{ id: f.taskA.id }],
          total: 1,
        });
        await expect(tasks.findOne(f.a, f.guestUser, hiddenTask.id)).rejects.toBeInstanceOf(
          NotFoundException,
        );
        await expect(tasks.findOne(f.a, f.guestUser, f.taskB.id)).rejects.toBeInstanceOf(
          NotFoundException,
        );
      });
    }
  });

  describe('public document user fields', () => {
    for (const mode of ['owner', 'app'] as const) {
      it(`${mode}: never returns tokenVersion or other private user fields`, async () => {
        const f = await h.fixture();
        const { documents, clientPortal } = h.service(mode, f.a);
        const document = await h.admin.document.create({
          data: {
            workspaceId: f.a,
            projectId: f.projectA.id,
            uploadedById: f.user.id,
            fileName: 'public.pdf',
            fileSize: 10,
            mimeType: 'application/pdf',
            s3Key: `${randomUUID()}/public.pdf`,
            s3Bucket: 'synthetic',
            tags: [],
            isClientVisible: true,
            status: DocumentStatus.UPLOADED,
          },
        });
        const checkStaffDocument = (row: any) => {
          expect(row.uploadedBy).toEqual({
            id: f.user.id,
            email: f.user.email,
            firstName: f.user.firstName,
            lastName: f.user.lastName,
          });
          expect(row.uploadedBy.tokenVersion).toBeUndefined();
        };
        const checkPortalDocument = (row: any) => {
          expect(row.uploadedBy).toEqual({
            firstName: f.user.firstName,
            lastName: f.user.lastName,
            role: f.user.role,
          });
          expect(row.uploadedBy.id).toBeUndefined();
          expect(row.uploadedBy.email).toBeUndefined();
          expect(row.uploadedBy.tokenVersion).toBeUndefined();
        };

        const page = await documents.findAll(f.a, f.user);
        checkStaffDocument(page.documents.find((row: any) => row.id === document.id));
        checkStaffDocument(await documents.findOne(f.a, f.user, document.id));
        checkStaffDocument(
          await documents.update(f.a, f.user, document.id, { description: 'updated' }),
        );
        checkPortalDocument(
          (await clientPortal.getDocuments(f.a, f.user)).find((row: any) => row.id === document.id),
        );
      });
    }
  });
});
