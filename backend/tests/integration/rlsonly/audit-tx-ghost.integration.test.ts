import { randomUUID } from 'crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { AuditService } from '../../../src/audit/audit.service';
import { TimesheetService } from '../../../src/time-tracking/timesheet.service';
import { roles, suite, workspaceFixture } from './rlsonly.harness';

/**
 * PO-AUDIT-TX-1 — an audit row written inside a workspace transaction must die
 * with that transaction.
 *
 * TimesheetService.approve runs a real DB statement AFTER the in-tx audit call
 * (the recipient findMany at the end of the tx). A Prisma middleware aborts the
 * outer transaction right after the auditLog.create is observed: it throws on
 * the next timeEntry.findMany, so the whole approve transaction rolls back.
 *
 * - Unpatched, AuditService.log runs WITHOUT the caller's tx: it checks out a
 *   second pooled connection (runInWorkspace) and COMMITS the audit row even
 *   though the outer transaction aborts — a ghost audit row survives a request
 *   whose work was rolled back. RED.
 * - Patched, the audit insert rides the caller's tx and rolls back with it: no
 *   audit row survives the aborted request. GREEN.
 *
 * Real services, real interactive transactions, real RLS; the abort is
 * injected through the Prisma middleware, never by mocking $transaction.
 */
suite('PO-AUDIT-TX-1: an audit row cannot outlive the outer transaction abort', () => {
  for (const role of roles) {
    describe(`as the ${role} role`, () => {
      const fx = workspaceFixture(role);

      it('rolls the audit row back when the outer tx aborts after the audit call', async () => {
        const project = await fx.admin.project.create({
          data: {
            workspaceId: fx.wsA,
            projectNumber: randomUUID(),
            title: 'PO-AUDIT-TX-1 proof project',
            clientName: 'Example client',
            createdById: fx.user.id,
          },
        });
        const entry = await fx.admin.timeEntry.create({
          data: {
            workspaceId: fx.wsA,
            userId: fx.user.id,
            projectId: project.id,
            description: 'PO-AUDIT-TX-1 proof entry',
            startedAt: new Date(Date.now() - 7200_000),
            endedAt: new Date(Date.now() - 3600_000),
            durationSeconds: 3600,
            approvalStatus: 'SUBMITTED',
          },
        });

        try {
          let auditWriteSeen = false;
          fx.prisma.$use(async (params: Prisma.MiddlewareParams, next) => {
            if (params.model === 'AuditLog' && params.action === 'create') {
              auditWriteSeen = true;
            }
            if (auditWriteSeen && params.model === 'TimeEntry' && params.action === 'findMany') {
              throw new Error('PO-AUDIT-TX-1: outer transaction abort after the audit call');
            }
            return next(params);
          });

          const service = new TimesheetService(
            fx.prisma,
            new AuditService(fx.prisma, fx.workspace),
            new EventEmitter2(),
            fx.config,
            fx.workspace,
          );

          await expect(
            service.approve(fx.wsA, fx.user, { timeEntryIds: [entry.id] }),
          ).rejects.toThrow('PO-AUDIT-TX-1: outer transaction abort');

          // The outer transaction rolled back as a whole: the entry was never
          // approved, in either variant.
          const after = await fx.admin.timeEntry.findUnique({ where: { id: entry.id } });
          expect(after?.approvalStatus).toBe('SUBMITTED');

          // The audit row must not have committed on its own connection and
          // outlived the rolled-back request (the RED/GREEN line).
          const ghosts = await fx.admin.auditLog.findMany({
            where: { workspaceId: fx.wsA, resource: 'TimeEntry' },
          });
          expect(ghosts).toEqual([]);
        } finally {
          // The rlsonly harness deletes workspaces + the user but not the
          // project/timeEntry rows a test seeds (Project.workspaceId is a plain
          // column, so workspace deletion does not cascade to them). Remove
          // them here so the harness's user delete does not hit
          // projects_createdById_fkey.
          await fx.admin.timeEntry.deleteMany({ where: { id: entry.id } });
          await fx.admin.auditLog.deleteMany({ where: { workspaceId: fx.wsA } });
          await fx.admin.project.deleteMany({ where: { id: project.id } });
        }
      });
    });
  }
});
