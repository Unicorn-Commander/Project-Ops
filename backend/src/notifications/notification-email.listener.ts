import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { UserRole } from '@prisma/client';
import { EmailService } from '../email/email.service';
import type { EmailOpsMode } from '../email-ops/email-ops.port';
import { MembershipService } from '../common/workspace/membership.service';
import { NotificationsService } from './notifications.service';
import { NotificationEmailContent } from '../email/templates/notification.template';
import { shouldEmail } from './notification-preferences';

/**
 * EMAIL-on-notification fan-out (closes the Settings "Notifications — coming
 * soon" stub).
 *
 * This listener runs IN PARALLEL with {@link NotificationsListener}: that one
 * owns IN-APP notification creation (unchanged), this one owns the EMAIL side.
 * Keeping them separate means the email layer can never regress in-app
 * delivery — an email failure is fully isolated.
 *
 * For each notify-worthy Wave-2 domain event we:
 *   1. resolve the recipient (by local User.id) + their email + merged prefs,
 *   2. run the {@link shouldEmail} gate (master toggle ON + this event's key ON
 *      + recipient is NOT the actor),
 *   3. confirm email is configured for the deployment,
 *   4. render a concise branded email (subject + one-line body + deep link) and
 *      send it via {@link EmailService.sendNotificationEmail}.
 *
 * RESILIENCE: every handler is wrapped so an email failure (bad payload, SMTP
 * down, missing user) is logged and swallowed — it never throws out of the
 * listener and never touches the in-app notification path.
 *
 * SCOPE: immediate per-event email only. DIGEST / BATCHING IS OUT OF SCOPE —
 * the clean extension point is `notification-preferences.ts`'s reserved
 * `digest` block plus a future scheduled flusher; nothing here batches.
 */
@Injectable()
export class NotificationEmailListener {
  private readonly logger = new Logger(NotificationEmailListener.name);

  constructor(
    private readonly notifications: NotificationsService,
    private readonly email: EmailService,
    private readonly config: ConfigService,
    private readonly membership: MembershipService,
  ) {}

  // ── Event handlers ─────────────────────────────────────────────────────────

  @OnEvent('task.assigned')
  async onTaskAssigned(payload: {
    workspaceId?: string;
    taskId?: string;
    assignedToId?: string;
    actorId?: string | null;
    task?: { title?: string | null; projectId?: string | null; updatedAt?: Date | string | null };
  }): Promise<void> {
    await this.guard('task.assigned', async () => {
      if (!payload?.assignedToId || !payload?.taskId) return;
      const title = payload.task?.title ?? 'a task';
      await this.dispatch({
        eventName: 'task.assigned',
        recipientUserId: payload.assignedToId,
        actorUserId: payload.actorId ?? null,
        workspaceId: payload.workspaceId ?? null,
        entityId: payload.taskId ?? null,
        // F92: no instanceId meant a RETRIED task.assigned event shared the
        // Email-Ops idempotency key and the email sent twice. The assignee
        // change stamps task.updatedAt, so re-emitting the SAME assignment
        // carries the SAME updatedAt and dedupes, while a later re-assignment
        // (new updatedAt) is a distinct key and still delivers. Same
        // occurrenceId() the status_changed / project.status_changed handlers
        // use.
        instanceId: this.occurrenceId(undefined, payload.task?.updatedAt),
        content: (actorName) => ({
          subject: `New task assigned: ${title}`,
          headline: 'New task assigned',
          body: `${actorName} assigned you the task "${title}".`,
          url: this.taskUrl(payload.task?.projectId ?? null, payload.taskId!),
          cta: 'View task',
        }),
      });
    });
  }

  @OnEvent('task.comment.created')
  async onTaskCommentCreated(payload: {
    workspaceId?: string;
    taskId?: string;
    commentId?: string;
    authorId?: string;
    content?: string;
  }): Promise<void> {
    await this.guard('task.comment.created', async () => {
      if (!payload?.workspaceId || !payload?.taskId || !payload?.authorId) return;
      if (typeof payload.content !== 'string' || !payload.content) return;

      // Resolve the SAME @mention recipients the in-app fan-out uses, so the
      // email audience exactly matches the in-app one.
      const recipientIds = await this.notifications.resolveMentionRecipients({
        workspaceId: payload.workspaceId,
        content: payload.content,
        authorId: payload.authorId,
      });
      if (recipientIds.length === 0) return;

      const snippet = this.snippet(payload.content);
      // Each recipient is gated + sent independently; one failure can't block the rest.
      await Promise.all(
        recipientIds.map((recipientUserId) =>
          this.dispatch({
            eventName: 'task.comment.created',
            recipientUserId,
            actorUserId: payload.authorId ?? null,
            workspaceId: payload.workspaceId ?? null,
            entityId: payload.taskId ?? null,
            instanceId: payload.commentId ?? null,
            content: (actorName) => ({
              subject: `${actorName} mentioned you in a comment`,
              headline: 'You were mentioned',
              body: `${actorName} mentioned you: "${snippet}"`,
              url: this.taskUrl(null, payload.taskId!),
              cta: 'View comment',
            }),
          }),
        ),
      );
    });
  }

  @OnEvent('task.status_changed')
  async onTaskStatusChanged(payload: {
    workspaceId?: string;
    taskId?: string;
    eventId?: string | null;
    fromStatus?: string;
    toStatus?: string;
    actorId?: string | null;
    task?: {
      title?: string | null;
      assignedToId?: string | null;
      projectId?: string | null;
      updatedAt?: Date | string | null;
    };
  }): Promise<void> {
    await this.guard('task.status_changed', async () => {
      // A move to COMPLETED emits BOTH task.status_changed and task.completed
      // (see tasks.service emitStatusEvents). Only task.completed emails the
      // assignee for that transition: handling it here too would send TWO
      // emails per completion. Every OTHER status flip emails exactly once,
      // from this handler. Other listeners still see both events.
      if (payload?.toStatus === 'COMPLETED') return;
      const recipient = payload.task?.assignedToId;
      if (!recipient || !payload?.taskId) return;
      const title = payload.task?.title ?? 'a task';
      await this.dispatch({
        eventName: 'task.status_changed',
        recipientUserId: recipient,
        actorUserId: payload.actorId ?? null,
        workspaceId: payload.workspaceId ?? null,
        entityId: payload.taskId ?? null,
        instanceId: this.occurrenceId(payload.eventId, payload.task?.updatedAt),
        content: (actorName) => ({
          subject: `Task status updated: ${title}`,
          headline: 'Task status updated',
          body: `${actorName} changed "${title}" from ${this.pretty(payload.fromStatus)} to ${this.pretty(payload.toStatus)}.`,
          url: this.taskUrl(payload.task?.projectId ?? null, payload.taskId!),
          cta: 'View task',
        }),
      });
    });
  }

  @OnEvent('task.completed')
  async onTaskCompleted(payload: {
    workspaceId?: string;
    taskId?: string;
    actorId?: string | null;
    task?: { title?: string | null; assignedToId?: string | null; projectId?: string | null };
  }): Promise<void> {
    await this.guard('task.completed', async () => {
      const recipient = payload.task?.assignedToId;
      if (!recipient || !payload?.taskId) return;
      const title = payload.task?.title ?? 'a task';
      await this.dispatch({
        eventName: 'task.completed',
        recipientUserId: recipient,
        actorUserId: payload.actorId ?? null,
        workspaceId: payload.workspaceId ?? null,
        entityId: payload.taskId ?? null,
        content: (actorName) => ({
          subject: `Task completed: ${title}`,
          headline: 'Task completed',
          body: `${actorName} marked "${title}" complete.`,
          url: this.taskUrl(payload.task?.projectId ?? null, payload.taskId!),
          cta: 'View task',
        }),
      });
    });
  }

  @OnEvent('task.created')
  async onTaskCreated(payload: {
    workspaceId?: string;
    taskId?: string;
    actorId?: string | null;
    task?: { title?: string | null; assignedToId?: string | null; projectId?: string | null };
  }): Promise<void> {
    await this.guard('task.created', async () => {
      // A created-with-assignee task already fires task.assigned (handled above);
      // task.created email is OFF by default and only addresses the assignee.
      const recipient = payload.task?.assignedToId;
      if (!recipient || !payload?.taskId) return;
      const title = payload.task?.title ?? 'a task';
      await this.dispatch({
        eventName: 'task.created',
        recipientUserId: recipient,
        actorUserId: payload.actorId ?? null,
        workspaceId: payload.workspaceId ?? null,
        entityId: payload.taskId ?? null,
        content: (actorName) => ({
          subject: `New task: ${title}`,
          headline: 'New task created',
          body: `${actorName} created the task "${title}".`,
          url: this.taskUrl(payload.task?.projectId ?? null, payload.taskId!),
          cta: 'View task',
        }),
      });
    });
  }

  @OnEvent('project.status_changed')
  async onProjectStatusChanged(payload: {
    workspaceId?: string;
    projectId?: string;
    eventId?: string | null;
    fromStatus?: string;
    toStatus?: string;
    actorId?: string | null;
    project?: {
      title?: string | null;
      assignedToId?: string | null;
      updatedAt?: Date | string | null;
    };
  }): Promise<void> {
    await this.guard('project.status_changed', async () => {
      const recipient = payload.project?.assignedToId;
      if (!recipient || !payload?.projectId) return;
      const title = payload.project?.title ?? 'a project';
      await this.dispatch({
        eventName: 'project.status_changed',
        recipientUserId: recipient,
        actorUserId: payload.actorId ?? null,
        workspaceId: payload.workspaceId ?? null,
        entityId: payload.projectId ?? null,
        instanceId: this.occurrenceId(payload.eventId, payload.project?.updatedAt),
        content: (actorName) => ({
          subject: `Project status updated: ${title}`,
          headline: 'Project status updated',
          body: `${actorName} changed "${title}" from ${this.pretty(payload.fromStatus)} to ${this.pretty(payload.toStatus)}.`,
          url: this.projectUrl(payload.projectId!),
          cta: 'View project',
        }),
      });
    });
  }

  @OnEvent('project.created')
  async onProjectCreated(payload: {
    workspaceId?: string;
    projectId?: string;
    actorId?: string | null;
    project?: { title?: string | null; assignedToId?: string | null };
  }): Promise<void> {
    await this.guard('project.created', async () => {
      const recipient = payload.project?.assignedToId;
      if (!recipient || !payload?.projectId) return;
      const title = payload.project?.title ?? 'a project';
      await this.dispatch({
        eventName: 'project.created',
        recipientUserId: recipient,
        actorUserId: payload.actorId ?? null,
        workspaceId: payload.workspaceId ?? null,
        entityId: payload.projectId ?? null,
        content: (actorName) => ({
          subject: `New project: ${title}`,
          headline: 'New project created',
          body: `${actorName} created the project "${title}".`,
          url: this.projectUrl(payload.projectId!),
          cta: 'View project',
        }),
      });
    });
  }

  @OnEvent('timesheet.submitted')
  async onTimesheetSubmitted(payload: {
    approverId?: string | null;
    reviewerId?: string | null;
    actorId?: string | null;
    userId?: string | null;
    periodId?: string;
    timesheetPeriodId?: string;
  }): Promise<void> {
    await this.guard('timesheet.submitted', async () => {
      // The submitted timesheet is a request for an APPROVER to act. Email that
      // approver (whatever the payload calls them); never email the submitter.
      const recipient = payload.approverId ?? payload.reviewerId ?? null;
      const periodId = payload.periodId ?? payload.timesheetPeriodId ?? null;
      if (!recipient) return;
      await this.dispatch({
        eventName: 'timesheet.submitted',
        recipientUserId: recipient,
        actorUserId: payload.actorId ?? payload.userId ?? null,
        content: (actorName) => ({
          subject: 'Approval requested: timesheet submitted',
          headline: 'Approval requested',
          body: `${actorName} submitted a timesheet for your approval.`,
          url: periodId
            ? `${this.baseUrl()}/dashboard/time/approvals?period=${periodId}`
            : `${this.baseUrl()}/dashboard/time/approvals`,
          cta: 'Review timesheet',
        }),
      });
    });
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  /**
   * The shared send pipeline for one (event, recipient) pair: resolve the
   * recipient + prefs, gate, confirm email is configured, render, send. Every
   * step is null-safe and the whole thing is invoked under {@link guard}.
   */
  private async dispatch(params: {
    eventName: string;
    recipientUserId: string;
    actorUserId: string | null;
    workspaceId?: string | null;
    entityId?: string | null;
    /** Per-occurrence discriminator (e.g. comment id, status transition) so two
     *  DISTINCT emails of the same type on the same entity to the same recipient
     *  never share an idempotency key. Omitted for once-per-entity events. */
    instanceId?: string | null;
    content: (actorName: string) => NotificationEmailContent;
  }): Promise<void> {
    const { eventName, recipientUserId, actorUserId } = params;

    // Cheap, synchronous gate first (actor-is-recipient short-circuits before any DB).
    if (actorUserId && actorUserId === recipientUserId) return;

    const recipient = await this.notifications.resolveEmailRecipient(recipientUserId);
    if (!recipient) return;

    if (
      !shouldEmail({
        eventName,
        prefs: recipient.preferences,
        recipientUserId,
        actorUserId,
      })
    ) {
      return;
    }

    // Only hit mail config once the prefs gate passes. `canSend` is true when
    // EITHER the local SMTP config OR the Email-Ops port is available, so a
    // deployment routing exclusively through Email-Ops still delivers.
    if (!(await this.email.canSend())) return;

    const actorName = actorUserId
      ? ((await this.notifications.resolveEmailRecipient(actorUserId))?.name ?? 'Someone')
      : 'Project Ops';

    // Email-Ops routing uses an idempotency key of
    // (workspaceId, 'project-ops', externalRef). The ref
    // disambiguates distinct occurrences via `instanceId` (comment id or
    // event/updatedAt) so a later status flip is a DIFFERENT key and still
    // delivers. `send` is only allowed for a proven non-CLIENT member; a
    // missing membership or CLIENT recipient is staged as `draft`. When the
    // flag or workspace/entity is unknown, routing is omitted and
    // sendNotificationEmail keeps its local SMTP path.
    const routing =
      this.email.isEmailOpsConfigured() && params.workspaceId && params.entityId
        ? {
            workspaceId: params.workspaceId,
            externalRef:
              `${eventName}:${params.entityId}:${recipientUserId}` +
              (params.instanceId ? `:${params.instanceId}` : ''),
            mode: await this.emailOpsMode(recipientUserId, recipient, params.workspaceId),
          }
        : undefined;

    const result = await this.email.sendNotificationEmail(
      recipient.email,
      recipient.name,
      params.content(actorName),
      routing,
    );
    if (!result.success) {
      // sendNotificationEmail already logged; record the gated-but-failed send.
      this.logger.warn(`Notification email for ${eventName} not delivered: ${result.message}`);
    }
  }

  /**
   * Wrap a handler so NOTHING escapes: a thrown error (malformed payload, DB or
   * SMTP failure) is logged and swallowed. The in-app notification path lives in
   * a different listener and is unaffected regardless.
   */
  private async guard(eventName: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.logger.error(
        `Email listener for ${eventName} failed (swallowed): ${(err as Error).message}`,
      );
    }
  }

  /** App base URL from config (same key + default the rest of the app uses). */
  private baseUrl(): string {
    return this.config.get<string>('FRONTEND_URL', 'https://projectops.unicorncommander.ai');
  }

  /** Deep link to a task (mirrors tasks.service: project page focused on the task). */
  private taskUrl(projectId: string | null, taskId: string): string {
    return projectId
      ? `${this.baseUrl()}/dashboard/projects/${projectId}?task=${taskId}`
      : `${this.baseUrl()}/dashboard/tasks/${taskId}`;
  }

  /** Deep link to a project. */
  private projectUrl(projectId: string): string {
    return `${this.baseUrl()}/dashboard/projects/${projectId}`;
  }

  /** Title-case a SCREAMING_SNAKE status for human-readable email copy. */
  private pretty(status?: string | null): string {
    if (!status) return 'updated';
    return status
      .toLowerCase()
      .split('_')
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
      .join(' ');
  }

  /** A short single-line snippet of comment content for the email body. */
  private snippet(content: string, max = 120): string {
    const oneLine = content.replace(/\s+/g, ' ').trim();
    return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
  }

  private async emailOpsMode(
    recipientUserId: string,
    recipient: { keycloakId: string | null; role: UserRole },
    workspaceId: string,
  ): Promise<EmailOpsMode> {
    const workspaceRole = await this.membership.getActiveMembershipRole(
      { id: recipientUserId, keycloakId: recipient.keycloakId },
      workspaceId,
    );
    return recipient.role !== undefined && recipient.role !== UserRole.CLIENT && workspaceRole
      ? 'send'
      : 'draft';
  }

  private occurrenceId(eventId?: string | null, updatedAt?: Date | string | null): string | null {
    if (eventId?.trim()) return eventId.trim();
    if (updatedAt instanceof Date) return updatedAt.toISOString();
    if (updatedAt?.trim()) return updatedAt.trim();
    return null;
  }
}
