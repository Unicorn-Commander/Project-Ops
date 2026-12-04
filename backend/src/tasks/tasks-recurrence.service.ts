import { setTimeout as delay } from 'timers/promises';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService, WorkspaceTxClient } from '../prisma/prisma.service';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { assertAssigneeInWorkspace } from '../common/workspace/assignee-membership';
import { tenancyEnabled } from '../common/workspace/feature-flags';
import { redactError } from '../common/logging/redact-error';
import { nextOccurrenceAfter, parseRecurrenceRule } from './recurrence.util';
import { Prisma, Task } from '@prisma/client';
import { BUSINESS_TIME_ZONE } from '../common/time/business-time';

// PO-SW-3: transient DB hiccups (connection resets, lock waits) used to drop an
// occurrence for the whole day. Retry the instance write once after a short
// back-off; on the retry re-read the idempotency probe first so a partial first
// attempt (row committed, response lost) is never written twice.
export const RECURRING_INSTANCE_RETRY_DELAY_MS = 250;

/**
 * Materializes recurring-task instances on a schedule (Wave 2).
 *
 * A recurrence TEMPLATE is a task with `recurrenceRule` set and
 * `recurrenceParentId` null. Each spawned INSTANCE copies the template's
 * content, points `recurrenceParentId` at the template, carries the computed
 * `dueDate`, and has `recurrenceRule = null` (instances never themselves spawn).
 *
 * SUITE TENANCY (§6, mirrors InvoiceStatusPoller): the cron runs with NO request
 * user, and under live RLS a cross-workspace scan is illegal. So we read the
 * `workspaces` control-plane table directly via PrismaService (it is NOT under
 * RLS), then run ONE workspace-scoped pass per active tenant inside that
 * workspace's RLS tx via WorkspaceContextService.runInWorkspace. The system pass
 * sets app.uc_uid = '' (no acting user).
 *
 * IDEMPOTENCY: per template we anchor on the latest already-spawned instance
 * dueDate (or the template's own dueDate / createdAt when there are none),
 * compute the NEXT occurrence strictly after that anchor, and create it only
 * when (a) it is due — its dueDate is at or before a small look-ahead horizon —
 * and (b) no sibling instance already carries that dueDate. Re-running the cron
 * (or running it twice in a day) therefore never double-creates an occurrence.
 */
@Injectable()
export class TasksRecurrenceService {
  private readonly logger = new Logger(TasksRecurrenceService.name);

  // Spawn an instance once we are within this window of its due date, so a task
  // due tomorrow appears today. One day matches the daily cron cadence.
  private static readonly LOOKAHEAD_MS = 24 * 60 * 60 * 1000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly workspaceContext: WorkspaceContextService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Daily at ~01:00. Iterates active workspaces and materializes due recurring
   * task instances in each. Named so it can be triggered directly in tests.
   */
  @Cron(CronExpression.EVERY_DAY_AT_1AM, { timeZone: BUSINESS_TIME_ZONE })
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
      this.logger.error(`Task recurrence sweep could not list workspaces: ${redactError(error)}`);
      return;
    }

    let totalCreated = 0;
    let failures = 0;
    for (const ws of workspaces) {
      try {
        totalCreated += await this.materializeForWorkspace(ws.id, now);
      } catch (err) {
        failures += 1;
        this.logger.error(`Recurrence materialization failed for ws=${ws.id}: ${redactError(err)}`);
      }
    }

    // One summary line for the sweep so a single failing tenant cannot hide
    // behind a quiet run (PO-SW-3).
    this.logger.log(
      `Recurrence sweep: ${workspaces.length} workspace(s), ${totalCreated} instance(s) spawned, ${failures} failure(s)`,
    );
  }

  /**
   * Run one workspace's recurrence pass inside its RLS tx. Returns the number of
   * instances created. Exposed (non-private) so it can be unit-tested directly.
   */
  async materializeForWorkspace(workspaceId: string, now: Date = new Date()): Promise<number> {
    return this.workspaceContext.runInWorkspace(workspaceId, '', async (tx) => {
      // Templates: rule set + not themselves an instance. RLS already fences to
      // this workspace; the workspaceId filter is belt-and-suspenders.
      const templates = await tx.task.findMany({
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
   * PO-154-P3b: resolve the assignee to store on a newly spawned instance.
   *
   * Reuses the shared assignee-membership rule (assertAssigneeInWorkspace),
   * the same lookup the task create/update path uses, instead of inventing a
   * new one. The template's assignee is kept only when they still hold an
   * ACTIVE membership of this workspace; otherwise the instance is created
   * UNASSIGNED (null) so it is never pointed at a non-member. A real database
   * error still propagates and fails the workspace pass as before; only the
   * expected "no such user / not a member" 404 is absorbed. Runs inside the
   * same workspace-scoped tx the create already uses.
   */
  private async resolveInstanceAssignee(
    tx: WorkspaceTxClient,
    workspaceId: string,
    template: Task,
  ): Promise<string | null> {
    if (template.assignedToId == null) return null;
    const enforce = tenancyEnabled((k) => this.configService.get<string>(k));
    try {
      await assertAssigneeInWorkspace(tx, workspaceId, template.assignedToId, enforce);
      return template.assignedToId;
    } catch (error) {
      if (error instanceof NotFoundException) {
        this.logger.warn(
          `Recurrence: assignee of template ${template.id} is no longer an active member of ws=${workspaceId}; instance created unassigned`,
        );
        return null;
      }
      throw error;
    }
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
    return tx.task.findFirst({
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
    template: Task,
    now: Date,
  ): Promise<boolean> {
    const parsed = parseRecurrenceRule(template.recurrenceRule);
    if (!parsed) {
      // Unparseable / unsupported rule → not a spawning template.
      return false;
    }

    // Anchor = latest spawned instance dueDate, else the template's own dueDate,
    // else its createdAt. The cadence walks forward from the anchor.
    const latestInstance = await tx.task.findFirst({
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
    if (nextDue.getTime() > now.getTime() + TasksRecurrenceService.LOOKAHEAD_MS) {
      return false;
    }

    // Idempotency guard: never create two instances for the same occurrence.
    if (await this.existingInstanceAt(tx, template.id, nextDue)) {
      return false;
    }

    // PO-154-P3b: the template's assignee may have left the workspace since the
    // template was created. Re-validate them against the instance's workspace
    // with the same rule the task create/update path uses; when they are no
    // longer an active member the instance is created UNASSIGNED (null) rather
    // than pointing at a non-member. The template row itself is never touched.
    const assignedToId = await this.resolveInstanceAssignee(tx, workspaceId, template);

    try {
      await tx.task.create({
        data: {
          workspaceId,
          projectId: template.projectId,
          title: template.title,
          description: template.description,
          type: template.type,
          priority: template.priority,
          assignedToId,
          estimatedHours: template.estimatedHours,
          createdById: template.createdById,
          recurrenceParentId: template.id,
          recurrenceRule: null,
          dueDate: nextDue,
          // status defaults to PENDING; the instance is a fresh, open task.
          metadata: template.metadata === null ? Prisma.JsonNull : template.metadata,
        },
      });
    } catch (error) {
      // PO-SW-3: retry once after a short back-off. Re-read the idempotency
      // probe first: if the first attempt actually committed, there is now a
      // sibling at this occurrence and we must NOT write it a second time.
      await delay(RECURRING_INSTANCE_RETRY_DELAY_MS);
      if (await this.existingInstanceAt(tx, template.id, nextDue)) {
        this.logger.warn(
          `Recurrence: instance of template ${template.id} due ${nextDue.toISOString()} already exists after a failed write (ws=${workspaceId}); treating as created`,
        );
        return true;
      }
      try {
        await tx.task.create({
          data: {
            workspaceId,
            projectId: template.projectId,
            title: template.title,
            description: template.description,
            type: template.type,
            priority: template.priority,
            assignedToId,
            estimatedHours: template.estimatedHours,
            createdById: template.createdById,
            recurrenceParentId: template.id,
            recurrenceRule: null,
            dueDate: nextDue,
            metadata: template.metadata === null ? Prisma.JsonNull : template.metadata,
          },
        });
      } catch (retryError) {
        // Both attempts failed: log at ERROR with the parent id so the dropped
        // occurrence is visible, and rethrow so the workspace pass (and the
        // sweep summary) records the failure.
        this.logger.error(
          `Recurrence: failed to spawn instance of template ${template.id} (parent=${template.id}) due ${nextDue.toISOString()} (ws=${workspaceId}) after retry: ${redactError(retryError)}`,
        );
        throw retryError;
      }
    }

    this.logger.log(
      `Recurrence: spawned instance of template ${template.id} due ${nextDue.toISOString()} (ws=${workspaceId})`,
    );
    return true;
  }
}
