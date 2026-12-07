import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma, User, UserRole } from '@prisma/client';
import { PrismaService, WorkspaceTxClient } from '../prisma/prisma.service';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import {
  buildTimeEntryVisibilityFilter,
  timeEntryRelationFence,
} from '../common/workspace/time-entry-visibility';
import { assertOrganizationInWorkspace } from '../common/workspace/organization-scope';
import { decToNum } from './serialize';
import { INVOICED_WHERE, NOT_INVOICED_WHERE, billedState, isClaimRef } from './billing/claim-ref';

export interface Period {
  from?: string;
  to?: string;
}

function hours(seconds: number | null | undefined): number {
  return Math.round(((seconds || 0) / 3600) * 100) / 100;
}

/** PO-DOS-1c: hard row cap for the CSV export (it is built fully in memory). */
export const MAX_EXPORT_ROWS = 50_000;

@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly workspaceContext: WorkspaceContextService,
  ) {}

  private periodWhere(
    user: User,
    workspaceId: string,
    period: Period & { organizationId?: string },
  ): Prisma.TimeEntryWhereInput {
    // The client filter ANDs into the where; it must never assign `where.project`,
    // which would replace the CLIENT contact fence from the visibility filter.
    const and: Prisma.TimeEntryWhereInput[] = [
      buildTimeEntryVisibilityFilter(user, workspaceId),
      timeEntryRelationFence(workspaceId),
    ];
    if (period.organizationId) and.push({ project: { organizationId: period.organizationId } });
    const where: Prisma.TimeEntryWhereInput = {
      AND: and,
      endedAt: { not: null },
    };
    if (period.from || period.to) {
      const range: Prisma.DateTimeNullableFilter = { not: null };
      if (period.from) range.gte = new Date(period.from);
      if (period.to) range.lte = new Date(period.to);
      where.endedAt = range;
    }
    return where;
  }

  /** B3 tenancy: narrow the report to one client, or 404 on a foreign id.
   * Runs on the workspace tx (RLS on); a foreign id throws before the caller's
   * rows are read. The read paths AND the filter into the same tx. */
  private assertClientScopeInTx(
    tx: WorkspaceTxClient,
    workspaceId: string,
    organizationId: string | undefined,
  ): Promise<void> {
    if (!organizationId) return Promise.resolve();
    return assertOrganizationInWorkspace(tx, workspaceId, organizationId);
  }

  /** Utilization = billable hours / total hours, per user. */
  async getUtilization(
    workspaceId: string,
    user: User,
    period: Period & { userId?: string; organizationId?: string },
  ) {
    const where = this.periodWhere(user, workspaceId, period);
    if (period.userId) where.userId = period.userId;

    const { totals, billableByUser, userById } = await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        await this.assertClientScopeInTx(tx, workspaceId, period.organizationId);
        const [totalsRows, billables] = await Promise.all([
          tx.timeEntry.groupBy({ by: ['userId'], where, _sum: { durationSeconds: true } }),
          tx.timeEntry.groupBy({
            by: ['userId'],
            where: { ...where, billable: true },
            _sum: { durationSeconds: true },
          }),
        ]);

        const billableMap = new Map(billables.map((b) => [b.userId, b._sum.durationSeconds || 0]));
        const userIds = totalsRows.map((t) => t.userId);
        const users = await tx.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, firstName: true, lastName: true, email: true },
        });
        const usersById = new Map(users.map((u) => [u.id, u]));
        return { totals: totalsRows, billableByUser: billableMap, userById: usersById };
      },
      workspaceId,
    );

    const rows = totals.map((t) => {
      const totalSeconds = t._sum.durationSeconds || 0;
      const billableSeconds = billableByUser.get(t.userId) || 0;
      const u = userById.get(t.userId);
      return {
        userId: t.userId,
        name: u ? `${u.firstName} ${u.lastName}`.trim() : t.userId,
        email: u?.email,
        totalHours: hours(totalSeconds),
        billableHours: hours(billableSeconds),
        utilization:
          totalSeconds > 0 ? Math.round((billableSeconds / totalSeconds) * 1000) / 10 : 0,
      };
    });

    return { period, rows };
  }

  /** Realization = billed amount / billable amount over the period. */
  async getRealization(workspaceId: string, user: User, period: Period) {
    const where = this.periodWhere(user, workspaceId, period);

    const [billable, billed] = await this.workspaceContext.runForUser(
      user,
      (tx) =>
        Promise.all([
          tx.timeEntry.aggregate({
            where: { ...where, billable: true },
            _sum: { billableAmount: true },
          }),
          tx.timeEntry.aggregate({
            // AND the whole where in, never spread it: periodWhere carries its
            // own AND when a client is picked, and a sibling `AND:` would replace it.
            where: { AND: [where, { billable: true }, INVOICED_WHERE] },
            _sum: { billableAmount: true },
          }),
        ]),
      workspaceId,
    );

    const billableAmount = decToNum(billable._sum.billableAmount) || 0;
    const billedAmount = decToNum(billed._sum.billableAmount) || 0;
    return {
      period,
      billableAmount,
      billedAmount,
      realization: billableAmount > 0 ? Math.round((billedAmount / billableAmount) * 1000) / 10 : 0,
    };
  }

  /** WIP = approved, billable, unbilled value, grouped by project. */
  async getWip(workspaceId: string, user: User, organizationId?: string) {
    // The client filter ANDs into the where alongside the unbilled clause; it
    // must never replace the visibility filter's `project` fence.
    const and: Prisma.TimeEntryWhereInput[] = [
      buildTimeEntryVisibilityFilter(user, workspaceId),
      timeEntryRelationFence(workspaceId),
      NOT_INVOICED_WHERE,
    ];
    if (organizationId) and.push({ project: { organizationId } });
    const where: Prisma.TimeEntryWhereInput = {
      AND: and,
      approvalStatus: 'APPROVED',
      billable: true,
    };

    const { grouped, byId } = await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        await this.assertClientScopeInTx(tx, workspaceId, organizationId);
        const groupedRows = await tx.timeEntry.groupBy({
          by: ['projectId'],
          where,
          _sum: { billableAmount: true, roundingAppliedSeconds: true },
        });

        const projects = await tx.project.findMany({
          where: { workspaceId, id: { in: groupedRows.map((g) => g.projectId) } },
          select: { id: true, projectNumber: true, title: true, clientName: true },
        });
        return { grouped: groupedRows, byId: new Map(projects.map((p) => [p.id, p])) };
      },
      workspaceId,
    );

    const rows = grouped.map((g) => ({
      projectId: g.projectId,
      project: byId.get(g.projectId),
      wipAmount: decToNum(g._sum.billableAmount) || 0,
      wipHours: hours(g._sum.roundingAppliedSeconds),
    }));
    const totalWip = rows.reduce((s, r) => s + r.wipAmount, 0);

    return { totalWip: Math.round(totalWip * 100) / 100, rows };
  }

  /** CSV export of entries in scope. Never includes cost/margin columns. */
  async exportCsv(workspaceId: string, user: User, period: Period & { projectId?: string }) {
    const where = this.periodWhere(user, workspaceId, period);
    if (period.projectId) where.projectId = period.projectId;

    const entries = await this.workspaceContext.runForUser(
      user,
      (tx) =>
        tx.timeEntry.findMany({
          where,
          orderBy: { startedAt: 'asc' },
          take: MAX_EXPORT_ROWS + 1,
          include: {
            user: { select: { firstName: true, lastName: true, email: true } },
            project: { select: { projectNumber: true, title: true } },
            task: { select: { title: true } },
          },
        }),
      workspaceId,
    );
    if (entries.length > MAX_EXPORT_ROWS) {
      throw new BadRequestException(
        `Export exceeds ${MAX_EXPORT_ROWS} rows; narrow the from/to window or filter by project.`,
      );
    }

    const headers = [
      'Date',
      'User',
      'Project',
      'Task',
      'Description',
      'Hours',
      'Billable',
      'Bill Rate',
      'Amount',
      'Currency',
      'Approval',
      'Billed',
      'Invoice Ref',
    ];
    const lines = [headers.join(',')];
    const isClient = user.role === UserRole.CLIENT;
    for (const e of entries) {
      const row = [
        e.startedAt.toISOString().slice(0, 10),
        e.user ? `${e.user.firstName} ${e.user.lastName}`.trim() : e.userId,
        e.project ? e.project.projectNumber : e.projectId,
        e.task?.title ?? '',
        e.description ?? '',
        // CSV-PO-3 (F121): pass the financials as numbers so the CSV keeps
        // them numeric (null -> empty cell); csvCell skips the prefix for
        // numbers and quotes only if needed.
        hours(e.roundingAppliedSeconds ?? e.durationSeconds),
        e.billable ? 'yes' : 'no',
        isClient ? '' : decToNum(e.billRateApplied),
        decToNum(e.billableAmount),
        e.currency,
        e.approvalStatus,
        billedState(e),
        isClaimRef(e.invoiceRef) ? '' : (e.invoiceRef ?? ''),
      ].map((c) => this.csvCell(c));
      lines.push(row.join(','));
    }
    return lines.join('\n');
  }

  private csvCell(value: string | number | bigint | null | undefined): string {
    if (value === null || value === undefined) return '';
    // CSV-PO-3 (F121): numbers (and bigints) must stay numbers in the CSV —
    // credits, adjustments and hour totals would otherwise break spreadsheet
    // sums, so they skip the formula-injection prefix entirely.
    if (typeof value === 'number' || typeof value === 'bigint') {
      const s = String(value);
      if (/[",\n\r]/.test(s)) return `"${s}"`;
      return s;
    }
    let s = String(value);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  }
}
