import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { BUSINESS_TIME_ZONE } from '../../common/time/business-time';
import { PrismaService } from '../../prisma/prisma.service';
import { BillableRollupService } from './billable-rollup.service';
import { ACCOUNTING_OPS_PORT, AccountingOpsPort } from './accounting-ops.port';

/**
 * Accounting-Ops exposes no webhooks, so invoice status (sent/partial/paid/
 * overdue) is pulled on a schedule and mirrored onto the Project billing
 * fields. Requires a service bearer (ACCOUNTING_OPS_SERVICE_TOKEN) that is a
 * member of the AO workspace with >= viewer. Users can also force a sync on
 * demand via the REST/MCP trigger using their own token.
 *
 * SUITE TENANCY (§6): the cron runs with NO request user, and under live RLS a
 * cross-workspace scan is illegal. So the poller iterates active Workspace rows
 * (the `workspaces` control-plane table is NOT under RLS — reading it directly
 * via PrismaService is correct) and runs ONE workspace-scoped sync per tenant,
 * each fenced inside its own RLS tx by BillableRollupService.syncInvoiceStatuses.
 */
@Injectable()
export class InvoiceStatusPoller {
  private readonly logger = new Logger(InvoiceStatusPoller.name);
  private warnedNoToken = false;

  constructor(
    private readonly rollup: BillableRollupService,
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    @Inject(ACCOUNTING_OPS_PORT) private readonly ao: AccountingOpsPort,
  ) {}

  @Cron(CronExpression.EVERY_30_MINUTES, { timeZone: BUSINESS_TIME_ZONE })
  async poll(): Promise<void> {
    if (!this.ao.isLive()) return;
    const token = this.config.get<string>('ACCOUNTING_OPS_SERVICE_TOKEN');
    if (!token) {
      // PO-SILENT-3: WARN once per process start, not DEBUG every run.
      if (!this.warnedNoToken) {
        this.warnedNoToken = true;
        this.logger.warn(
          'Invoice status poll disabled: ACCOUNTING_OPS_SERVICE_TOKEN not set; invoice statuses will not update',
        );
      }
      return;
    }

    // Control-plane read (not RLS-scoped): every active tenant workspace.
    const workspaces = await this.prisma.workspace.findMany({
      where: { status: 'active' },
      select: { id: true },
    });

    let total = 0;
    let failed = 0;
    let deniedCount = 0;
    let deniedStatus = 0;
    for (const ws of workspaces) {
      try {
        const res = await this.rollup.syncInvoiceStatuses(token, { workspaceId: ws.id });
        total += res.synced;
        failed += res.failed ?? 0;
        if (res.denied) {
          deniedCount += 1;
          deniedStatus = res.denied.status;
        }
      } catch (err) {
        this.logger.warn(`Invoice status poll failed for ws=${ws.id}: ${(err as Error).message}`);
      }
    }
    if (deniedCount > 0) {
      // PO-SILENT-3: ONE error per run, however many workspaces were refused.
      this.logger.error(
        `Invoice status poll: Accounting-Ops refused the service token (${deniedStatus}) for ${deniedCount} of ${workspaces.length} workspace(s); invoice statuses are NOT being updated`,
      );
    }
    if (failed > 0) {
      // PO-MSD2-FOLLOWUP-1: the service counts unparseable invoices as failed;
      // surface the run total (no invoice ids or amounts in this log line).
      this.logger.warn(
        `Invoice status poll: ${failed} invoice(s) not mirrored (unparseable amounts) across ${workspaces.length} workspace(s); their statuses are stale until the next run`,
      );
    }
    if (total)
      this.logger.log(
        `Invoice status poll mirrored ${total} invoice(s) with ${failed} failed across ${workspaces.length} workspace(s)`,
      );
  }
}
