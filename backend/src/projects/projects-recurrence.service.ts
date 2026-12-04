import { setTimeout as delay } from 'timers/promises';
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma, Project } from '@prisma/client';
import { PrismaService, WorkspaceTxClient } from '../prisma/prisma.service';
import { redactError } from '../common/logging/redact-error';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { projectTemplateFields, ProjectsService } from './projects.service';
import { nextOccurrenceAfter, parseRecurrenceRule } from './recurrence.util';
import { BUSINESS_TIME_ZONE } from '../common/time/business-time';
import { RECURRING_INSTANCE_RETRY_DELAY_MS } from '../tasks/tasks-recurrence.service';

/**
 * Materializes recurring-project instances on a schedule (Wave 2).
 *
 * Mirrors TasksRecurrenceService one-to-one. A recurrence TEMPLATE is a project
 * with `recurrenceRule` set and `recurrenceParentId` null. Each spawned INSTANCE
 * copies the template's descriptive + classification + billing-policy fields,
 * gets a fresh workspace-scoped projectNumber, points `recurrenceParentId` at the
 * template, carries the computed `dueDate`, and has `recurrenceRule = null`
 * (instances never themselves spawn).
 *
 * SUITE TENANCY (§6, mirrors InvoiceStatusPoller / TasksRecurrenceService): the
 * cron runs with NO request user, and under live RLS a cross-workspace scan is
 * illegal. So we read the `workspaces` control-plane table directly via
 * PrismaService (it is NOT under RLS), then run ONE workspace-scoped pass per
 * active tenant inside that workspace's RLS tx via
 * WorkspaceContextService.runInWorkspace (app.uc_uid = '' — no acting user).
 *
 * IDEMPOTENCY: per template we anchor on the latest already-spawned instance
 * dueDate (or the template's own dueDate / createdAt when there are none),
 * compute the NEXT occurrence strictly after that anchor, and create it only
 * when (a) it is due within a one-day look-ahead, and (b) no sibling instance
 * already carries that dueDate. Re-running the cron never double-creates an
 * occurrence.
 */
@Injectable()
export class ProjectsRecurrenceService {
  private readonly logger = new Logger(ProjectsRecurrenceService.name);

  // Spawn an instance once we are within this window of its due date, so a
  // project due tomorrow appears today. One day matches the daily cron cadence.
  private static readonly LOOKAHEAD_MS = 24 * 60 * 60 * 1000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly workspaceContext: WorkspaceContextService,
    private readonly projects: ProjectsService,
  ) {}

  /**
   * Daily at ~02:00 (offset from the tasks recurrence cron at 01:00 so the two
   * sweeps don't contend). Iterates active workspaces and materializes due
   * recurring project instances in each. Named so it can be triggered directly
   * in tests.
   */
  @Cron(CronExpression.EVERY_DAY_AT_2AM, { timeZone: BUSINESS_TIME_ZONE })
  async materializeDueRecurrences(now: Date = new Date()): Promise<void> {
    // PO-SILENT-5 (same shape as the pending-upload sweeper): the control-plane
    // read is inside the try, so a DB error ends the sweep run cleanly (logged
    // at ERROR) instead of killing the whole run with an unhandled rejection.
    let workspaces: { id: string }[];
    try {
      // Control-plane read (NOT RLS-scoped): every active tenant workspace.
      workspaces = await this.prisma.workspace.findMany({
        where: { status: 'active' },
        select: { id: true },
      });
    } catch (error) {
      this.logger.error(
        `Project recurrence sweep could not list workspaces: ${redactError(error)}`,
      );
      return;
    }

    let totalCreated = 0;
    for (const ws of workspaces) {
      try {
        totalCreated += await this.materializeForWorkspace(ws.id, now);
      } catch (err) {
        this.logger.warn(
          `Recurrence materialization failed for ws=${ws.id}: ${(err as Error).message}`,
        );
      }
    }

    if (totalCreated) {
      this.logger.log(
        `Recurrence: spawned ${totalCreated} project instance(s) across ${workspaces.length} workspace(s)`,
      );
    }
  }

  /**
   * Run one workspace's recurrence pass inside its RLS tx. Returns the number of
   * instances created. Exposed (non-private) so it can be unit-tested directly.
   */
  async materializeForWorkspace(workspaceId: string, now: Date = new Date()): Promise<number> {
    return this.workspaceContext.runInWorkspace(workspaceId, '', async (tx) => {
      // Templates: rule set + not themselves an instance. RLS already fences to
      // this workspace; the workspaceId filter is belt-and-suspenders.
      const templates = await tx.project.findMany({
        where: {
          workspaceId,
          recurrenceParentId: null,
          NOT: { recurrenceRule: null },
        },
      });

      let created = 0;
      for (const template of templates) {
        if (await this.spawnNextInstance(tx, workspaceId, template, now)) {
          created++;
        }
      }
      return created;
    });
  }

  /**
   * Idempotency guard: is there already an instance of this template carrying
   * this occurrence's dueDate? PO-SW-3 re-runs this on a retry so a partial
   * first attempt (row committed, response lost) is never written twice.
   */
  private async existingInstanceAt(
    tx: WorkspaceTxClient,
    templateId: string,
    dueDate: Date,
  ): Promise<{ id: string } | null> {
    return tx.project.findFirst({
      where: { recurrenceParentId: templateId, dueDate },
      select: { id: true },
    });
  }

  /**
   * Materialize the next due instance for a single template, if any. Returns
   * true when an instance was created. Idempotent: anchors on the latest
   * existing instance dueDate and skips if an instance already exists at the
   * computed occurrence. PO-SW-3: the create is retried once (with a short
   * back-off and a fresh idempotency re-read) when it fails transiently, so a
   * one-off DB hiccup does not drop an occurrence for the whole day.
   */
  private async spawnNextInstance(
    tx: WorkspaceTxClient,
    workspaceId: string,
    template: Project,
    now: Date,
  ): Promise<boolean> {
    const parsed = parseRecurrenceRule(template.recurrenceRule);
    if (!parsed) {
      // Unparseable / unsupported rule → not a spawning template.
      return false;
    }

    // Anchor = latest spawned instance dueDate, else the template's own dueDate,
    // else its createdAt. The cadence walks forward from the anchor.
    const latestInstance = await tx.project.findFirst({
      where: { recurrenceParentId: template.id },
      orderBy: { dueDate: 'desc' },
      select: { dueDate: true },
    });

    const anchor = latestInstance?.dueDate ?? template.dueDate ?? template.createdAt;

    const nextDue = nextOccurrenceAfter(template.recurrenceRule, anchor, anchor);
    if (!nextDue) {
      return false;
    }

    // Only spawn once we're within the look-ahead window of the due date.
    if (nextDue.getTime() > now.getTime() + ProjectsRecurrenceService.LOOKAHEAD_MS) {
      return false;
    }

    // Idempotency guard: never create two instances for the same occurrence.
    if (await this.existingInstanceAt(tx, template.id, nextDue)) {
      return false;
    }

    // Mint the instance's number through the canonical (workspace-scoped)
    // sequence, in this same tx.
    const projectNumber = await this.projects.nextProjectNumber(tx);

    const data = {
      workspaceId,
      projectNumber,
      // Copy the descriptive + classification + billing-policy fields; the
      // instance is a concrete, NON-template project.
      ...projectTemplateFields(template),
      // status defaults to NEW; the instance is a fresh, open project.
      createdById: template.createdById,
      // Instance-specific:
      recurrenceParentId: template.id,
      recurrenceRule: null,
      dueDate: nextDue,
    } as Prisma.ProjectUncheckedCreateInput;

    try {
      await tx.project.create({ data });
    } catch (error) {
      // PO-SW-3: retry once after a short back-off. Re-read the idempotency
      // probe first: if the first attempt actually committed, there is now a
      // sibling at this occurrence and we must NOT write it a second time.
      await delay(RECURRING_INSTANCE_RETRY_DELAY_MS);
      if (await this.existingInstanceAt(tx, template.id, nextDue)) {
        this.logger.warn(
          `Recurrence: instance of template ${template.projectNumber} due ${nextDue.toISOString()} already exists after a failed write (ws=${workspaceId}); treating as created`,
        );
        return true;
      }
      try {
        await tx.project.create({ data });
      } catch (retryError) {
        // Both attempts failed: log at ERROR with the parent id so the dropped
        // occurrence is visible, and rethrow so the workspace pass (and the
        // sweep summary) records the failure.
        this.logger.error(
          `Recurrence: failed to spawn instance of template ${template.projectNumber} (parent=${template.id}) due ${nextDue.toISOString()} (ws=${workspaceId}) after retry: ${redactError(retryError)}`,
        );
        throw retryError;
      }
    }

    this.logger.log(
      `Recurrence: spawned instance of template ${template.projectNumber} due ${nextDue.toISOString()} (ws=${workspaceId})`,
    );
    return true;
  }
}
