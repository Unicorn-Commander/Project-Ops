import { randomUUID } from 'crypto';
import { BillableRollupService } from '../../../src/time-tracking/billing/billable-rollup.service';
import { dbSuite, TaskIsolationHarness } from './rls-only-harness';

dbSuite('PO-RLSONLY-3B billing relations', () => {
  const h = new TaskIsolationHarness();
  beforeAll(() => h.start());
  afterAll(() => h.stop());

  for (const mode of ['owner', 'app'] as const) {
    it(`${mode}: foreign task, project, and contact never enter rollup entries`, async () => {
      const f = await h.fixture();
      const contactB = await h.admin.contact.create({
        data: {
          workspaceId: f.b,
          firstName: 'Foreign',
          lastName: 'Private',
          email: `foreign-${randomUUID()}@example.com`,
          createdById: f.user.id,
        },
      });
      const projectWithForeignContact = await h.admin.project.create({
        data: {
          workspaceId: f.a,
          projectNumber: randomUUID(),
          title: 'A project with malformed contact',
          clientName: 'Synthetic',
          createdById: f.user.id,
          contactId: contactB.id,
          flatFeeAmount: 50,
        },
      });
      const make = (projectId: string, taskId: string | null) =>
        h.admin.timeEntry.create({
          data: {
            workspaceId: f.a,
            userId: f.user.id,
            projectId,
            taskId,
            startedAt: new Date('2026-11-02T10:00:00Z'),
            endedAt: new Date('2026-11-02T11:00:00Z'),
            durationSeconds: 3600,
            approvalStatus: 'APPROVED',
            billable: true,
          },
        });
      const good = await make(f.projectA.id, f.taskA.id);
      await make(f.projectB.id, f.taskB.id);
      await make(f.projectA.id, f.taskB.id);
      await make(projectWithForeignContact.id, null);
      const { context } = h.service(mode, f.a);
      const service = new BillableRollupService(
        h.owner,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        context,
      );
      const rows: Array<{ id: string }> = await context.runForUser(
        f.user,
        (tx) => (service as any).gatherEntries(tx, f.a, {}) as Promise<Array<{ id: string }>>,
        f.a,
      );
      expect(rows.map((row: { id: string }) => row.id)).toEqual([good.id]);
      const clientRows: Array<{ id: string }> = await context.runForUser(
        f.user,
        (tx) =>
          (service as any).gatherEntries(tx, f.a, { clientId: f.contactA.id }) as Promise<
            Array<{ id: string }>
          >,
        f.a,
      );
      expect(clientRows.map((row) => row.id)).toEqual([good.id]);
      const body = JSON.stringify(rows);
      for (const secret of [
        contactB.id,
        contactB.email,
        f.projectB.id,
        f.taskB.id,
        f.taskB.title,
      ]) {
        expect(body).not.toContain(secret);
      }
      const fees: { projects: Array<{ id: string }> } = await context.runForUser(
        f.user,
        (tx) =>
          (service as any).gatherFixedFees(tx, f.a, {}) as Promise<{
            projects: Array<{ id: string }>;
          }>,
        f.a,
      );
      expect(fees.projects.map((project) => project.id)).not.toContain(
        projectWithForeignContact.id,
      );
    });
  }
});
