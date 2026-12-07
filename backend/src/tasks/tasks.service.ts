import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  Logger,
  Optional,
  Inject,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService, WorkspaceTxClient } from '../prisma/prisma.service';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { EmailService } from '../email/email.service';
import { AuditService } from '../audit/audit.service';
import { CreateTaskDto } from './dto/create-task.dto';
import { UpdateTaskDto } from './dto/update-task.dto';
import { CreateTaskCommentDto } from './dto/create-task-comment.dto';
import { CreateTaskDependencyDto, DependencyDirection } from './dto/create-task-dependency.dto';
import { TaskSortBy, TaskSortDir } from './dto/query-tasks.dto';
import { CUSTOM_FIELDS_SERVICE, CustomFieldsValidator } from './custom-fields.contract';
import { clampLimit, clampOffset } from '../common/pagination/clamp';
import {
  TaskStatus,
  TaskPriority,
  TaskDependencyType,
  AuditAction,
  UserRole,
  User,
  Prisma,
  MembershipStatus,
} from '@prisma/client';
import { isEffectiveAdmin, isEffectiveManagerOrAdmin } from '../common/workspace/effective-role';
import { withTaskMetadataForRole } from '../common/serializers/client-metadata';
import { Decimal } from '@prisma/client/runtime/library';
import { acceptancePin, withAcceptancePin } from './acceptance-pin';
import {
  coerceDateOnly,
  dateOnlyToUtcDate,
  overdueDateCutoffUtc,
} from '../common/time/business-time';
import { EXCLUDED_FROM_OPEN_WORK } from './open-work-statuses';
import {
  assertGuestMayWriteProject,
  assertGuestTaskInput,
  assertGuestTaskReadable,
  assertGuestTaskWritable,
  GuestScope,
  resolveGuestScope,
} from '../common/workspace/project-visibility';
import { tenancyEnabled } from '../common/workspace/feature-flags';
import { assertOrganizationInWorkspace } from '../common/workspace/organization-scope';
import { AmbiguousIdPrefixError, resolveTaskIdByPrefix } from '../common/workspace/task-id-prefix';

/**
 * SUITE TENANCY (Phase 2, B2): Task + TaskComment are RLS-scoped tables, so
 * EVERY read/write runs inside `WorkspaceContextService.runForUser(user, tx =>
 * ..., workspaceId)`. All task-owned DB access goes through the passed `tx`,
 * never `this.prisma` — that is what scopes the GUC to the active workspace.
 * Side effects that are NOT DB access (the assignment email) stay OUTSIDE the
 * tx so a slow/failing mail send never holds or rolls back the transaction.
 * Additive + inert while PROJECT_OPS_TENANCY_ENABLED is off (membership
 * resolution is a no-op and withWorkspace runs under the BYPASSRLS owner
 * connection).
 *
 * `createInTx(tx, workspaceId, user, dto)` exposes the creation logic so other
 * modules (the triage agent) can create a Task inside their OWN workspace tx,
 * in one transaction and one membership authorization.
 *
 * WAVE 2 additions:
 *   - Domain events (`task.created` / `task.status_changed` / `task.assigned` /
 *     `task.completed`) emitted AFTER the tx commits — same shape as the
 *     existing `task.comment.created` emit — for the automations + webhooks
 *     engines to consume. The emit is OUTSIDE the workspace tx so a listener
 *     re-querying the DB sees a committed row and a slow/failing listener can
 *     never hold or roll back the write.
 *   - `estimatedHours` (Decimal) accepted/returned for capacity planning.
 *   - `recurrenceRule` (RRULE subset) accepted; a daily cron
 *     (TasksRecurrenceService) materializes the next instance of each template.
 *   - `customFields` validated + normalized via the injected CustomFieldsService
 *     and merged into `metadata.customFields`.
 */
@Injectable()
export class TasksService {
  private readonly logger = new Logger(TasksService.name);

  constructor(
    private prisma: PrismaService,
    private workspaceContext: WorkspaceContextService,
    private emailService: EmailService,
    private configService: ConfigService,
    private eventEmitter: EventEmitter2,
    // Provided by the CustomFieldsModule (bound to the CUSTOM_FIELDS_SERVICE
    // token by the integrator). @Optional so task creation/updates still work —
    // simply skipping custom-field normalization — if the module isn't wired.
    @Optional()
    @Inject(CUSTOM_FIELDS_SERVICE)
    private readonly customFields?: CustomFieldsValidator,
    // Optional keeps the hand-rolled service tests and minimal integrations
    // compatible; the application module wires AuditModule for real writes.
    @Optional()
    private readonly auditService?: AuditService,
  ) {}

  /** Prisma drops undefined filter keys, so validate before any scoped query. */
  private requireWorkspaceId(workspaceId: string): string {
    if (typeof workspaceId !== 'string' || !workspaceId.trim()) {
      throw new BadRequestException('workspaceId is required');
    }
    return workspaceId;
  }

  private async loadOpenBlockers(
    tx: WorkspaceTxClient,
    workspaceId: string,
    taskId: string,
  ): Promise<Array<{ id: string; title: string; status: TaskStatus }>> {
    this.requireWorkspaceId(workspaceId);
    const dependencies = await tx.taskDependency.findMany({
      where: {
        workspaceId,
        successorId: taskId,
        successor: { workspaceId },
        predecessor: { workspaceId },
        type: TaskDependencyType.FINISH_TO_START,
      },
      orderBy: { createdAt: 'asc' },
      select: {
        predecessor: { select: { id: true, title: true, status: true } },
      },
    });

    return dependencies
      .filter(
        (dependency) =>
          dependency.predecessor.status !== TaskStatus.COMPLETED &&
          dependency.predecessor.status !== TaskStatus.CANCELLED,
      )
      .map((dependency) => dependency.predecessor);
  }

  /**
   * Compute blocked flags for a page with one dependency query, never one
   * query per task. The dependency relation itself remains workspace-scoped
   * by the surrounding transaction/RLS boundary.
   */
  private async loadBlockedTaskIds(
    tx: WorkspaceTxClient,
    workspaceId: string,
    taskIds: string[],
  ): Promise<Set<string>> {
    this.requireWorkspaceId(workspaceId);
    if (taskIds.length === 0) return new Set();

    const dependencies = await tx.taskDependency.findMany({
      where: {
        workspaceId,
        successorId: { in: taskIds },
        successor: { workspaceId },
        predecessor: { workspaceId },
        type: TaskDependencyType.FINISH_TO_START,
      },
      select: {
        successorId: true,
        predecessor: { select: { status: true } },
      },
    });

    return new Set(
      dependencies
        .filter(
          (dependency) =>
            dependency.predecessor.status !== TaskStatus.COMPLETED &&
            dependency.predecessor.status !== TaskStatus.CANCELLED,
        )
        .map((dependency) => dependency.successorId),
    );
  }

  private async canOverrideDependencies(user: User, workspaceId: string): Promise<boolean> {
    const context = this.workspaceContext as WorkspaceContextService & {
      hasManagementRole?: (actingUser: User, activeWorkspaceId: string) => Promise<boolean>;
    };
    if (typeof context.hasManagementRole === 'function') {
      return context.hasManagementRole(user, workspaceId);
    }
    // Minimal unit-test doubles predate the workspace-management helper. Keep
    // their legacy app-role behavior without weakening the real path above.
    return isEffectiveManagerOrAdmin(user);
  }

  /**
   * Non-null only for a workspace GUEST (see project-visibility.ts). These REST
   * task paths show every other caller the whole workspace, so applying the
   * full project rule here would narrow a plain member; a guest alone is
   * fenced to the projects that hold a `project_members` row for them.
   */
  private guestScope(user: User, workspaceId: string): Promise<GuestScope | null> {
    return resolveGuestScope([this.workspaceContext], user, workspaceId);
  }

  /** AND the guest fence into a task filter. Identity when `guest` is null. */
  private fenced(where: Prisma.TaskWhereInput, guest: GuestScope | null): Prisma.TaskWhereInput {
    return guest ? { AND: [where, { project: guest.fence }] } : where;
  }

  /**
   * B3 tenancy: a client (organization) filter must name an organization of
   * the ACTIVE workspace. Runs inside the call's workspace tx; a foreign id
   * 404s before any task row is read. The filter is then ANDed into the where
   * (via `project`), never replacing the guest fence or the workspace scope.
   */
  private async assertClientScope(
    tx: WorkspaceTxClient,
    workspaceId: string,
    organizationId: string | undefined,
  ): Promise<void> {
    await assertOrganizationInWorkspace(tx, workspaceId, organizationId);
  }

  /** Operations a project guest never performs, whatever their project role. */
  private refuseGuest(guest: GuestScope | null, what: string): void {
    if (guest) throw new ForbiddenException(`A project guest cannot ${what}.`);
  }

  /**
   * An assignee must hold an ACTIVE membership of THIS workspace. The `users`
   * table is global (no RLS), so a user lookup alone lets a hand-made call
   * assign a task, and its notification email, to someone in another
   * workspace. `memberships` has no RLS either, so the query names the stored
   * workspace id explicitly. With tenancy off the check is skipped entirely:
   * the workspace guard does no membership check in that mode either
   * (membership.service.ts), so the user row stays the authority.
   */
  private async assertAssigneeInWorkspace(
    tx: WorkspaceTxClient,
    workspaceId: string,
    assignedToId: string,
  ): Promise<void> {
    const notFound = () => new NotFoundException(`User with ID ${assignedToId} not found`);
    const enforce = tenancyEnabled((k) => this.configService.get<string>(k));
    const assignee = await tx.user.findUnique({
      where: { id: assignedToId },
      select: { id: true, keycloakId: true },
    });
    if (!assignee) throw notFound();
    if (!enforce) return;

    const membership = await tx.membership.findUnique({
      where: {
        userKey_workspaceId: { userKey: assignee.keycloakId ?? assignee.id, workspaceId },
      },
      select: { status: true },
    });
    if (membership?.status === MembershipStatus.ACTIVE) return;
    throw notFound();
  }

  /**
   * The dependency gate, with the blocker list withheld from a guest: a
   * blocking task may sit on a project the guest cannot see.
   */
  private async assertCompletionAllowedFor(
    guest: GuestScope | null,
    tx: WorkspaceTxClient,
    workspaceId: string,
    user: User,
    taskId: string,
    overrideDependencies: boolean,
  ) {
    if (!guest) {
      return this.assertCompletionAllowed(tx, workspaceId, user, taskId, overrideDependencies);
    }
    try {
      // A guest never overrides the gate.
      return await this.assertCompletionAllowed(tx, workspaceId, user, taskId, false);
    } catch (error) {
      if (error instanceof ConflictException) {
        throw new ConflictException(
          `Task ${taskId} cannot be completed while dependency blockers remain`,
        );
      }
      throw error;
    }
  }

  private async assertCompletionAllowed(
    tx: WorkspaceTxClient,
    workspaceId: string,
    user: User,
    taskId: string,
    overrideDependencies: boolean,
  ): Promise<Array<{ id: string; title: string; status: TaskStatus }>> {
    const blockers = await this.loadOpenBlockers(tx, workspaceId, taskId);
    if (blockers.length === 0) return blockers;

    if (!overrideDependencies) {
      throw new ConflictException({
        message: `Task ${taskId} cannot be completed while dependency blockers remain`,
        openBlockers: blockers,
      });
    }

    if (!(await this.canOverrideDependencies(user, workspaceId))) {
      throw new ForbiddenException(
        'Dependency completion overrides require a workspace OWNER, ADMIN, or MANAGER role',
      );
    }

    return blockers;
  }

  private async auditDependencyOverride(
    workspaceId: string,
    user: User,
    taskId: string,
    projectId: string,
    blockers: Array<{ id: string; title: string; status: TaskStatus }>,
  ): Promise<void> {
    if (!this.auditService) return;
    await this.auditService.log({
      workspaceId,
      userId: user.id,
      projectId,
      action: AuditAction.UPDATE,
      resource: 'Task',
      resourceId: taskId,
      details: {
        event: 'dependency_completion_override',
        blockers,
      },
    });
  }

  /**
   * Validate + normalize a task's `customFields` against the workspace's TASK
   * field definitions (inside the active workspace tx so RLS scopes the
   * definition reads), then merge the normalized values into
   * `metadata.customFields`, preserving any other metadata keys. Returns the
   * metadata object to persist, or `undefined` when there is nothing to change
   * (so callers can omit it from the Prisma `data`).
   *
   * Throws a BadRequestException if `customFields` was supplied but no
   * CustomFieldsService is wired, so the value can't silently bypass validation.
   */
  private async resolveMetadataWithCustomFields(
    tx: WorkspaceTxClient,
    workspaceId: string,
    incomingMetadata: any,
    customFields: Record<string, any> | undefined,
  ): Promise<any | undefined> {
    if (customFields === undefined) {
      // No custom-field values supplied → pass metadata through untouched.
      return incomingMetadata;
    }

    if (!this.customFields) {
      throw new BadRequestException('Custom fields are not available in this deployment');
    }

    const normalized = await this.customFields.validateValues(
      tx,
      workspaceId,
      'TASK',
      customFields,
    );

    const base = incomingMetadata && typeof incomingMetadata === 'object' ? incomingMetadata : {};
    return { ...base, customFields: normalized };
  }

  /**
   * Create a task INSIDE an existing workspace tx. Shared by the public
   * `create` and by other modules (triage) that already hold a workspace-scoped
   * transaction, so the Task is created in the same tx + membership auth as the
   * caller. The Task is stamped with the active `workspaceId`.
   */
  async createInTx(
    tx: WorkspaceTxClient,
    workspaceId: string,
    user: User,
    createTaskDto: CreateTaskDto,
  ) {
    this.requireWorkspaceId(workspaceId);
    this.logger.log(
      `Creating task for project ${createTaskDto.projectId} by user ${user.id} ws=${workspaceId}`,
    );

    // Verify project exists (within the workspace tx)
    const projectExists = await tx.project.findUnique({
      where: { id: createTaskDto.projectId, workspaceId },
    });

    if (!projectExists) {
      throw new NotFoundException(`Project with ID ${createTaskDto.projectId} not found`);
    }

    // Verify the assignee is a member of this workspace if provided
    if (createTaskDto.assignedToId) {
      await this.assertAssigneeInWorkspace(tx, workspaceId, createTaskDto.assignedToId);
    }

    // Verify parent task if creating a subtask. The read runs inside the
    // workspace RLS tx, so a parent in another workspace is simply invisible
    // here (resolves to not-found) — that enforces same-workspace. We then
    // explicitly require the SAME project (subtasks don't cross projects).
    if (createTaskDto.parentTaskId) {
      const parent = await tx.task.findUnique({
        where: { id: createTaskDto.parentTaskId, workspaceId },
        select: { id: true, projectId: true },
      });

      if (!parent) {
        throw new NotFoundException(`Parent task with ID ${createTaskDto.parentTaskId} not found`);
      }

      if (parent.projectId !== createTaskDto.projectId) {
        throw new BadRequestException('Parent task must belong to the same project as the subtask');
      }
    }

    // `customFields` is a derived value (merged into metadata), not a Prisma
    // column — pull it out of the spread and fold it into metadata.customFields.
    const { customFields, ...taskData } = createTaskDto;
    const suppliedMetadata = await this.resolveMetadataWithCustomFields(
      tx,
      workspaceId,
      createTaskDto.metadata,
      customFields,
    );
    const metadata = withAcceptancePin(suppliedMetadata, acceptancePin(createTaskDto.description));

    const task = await tx.task.create({
      data: {
        ...taskData,
        metadata,
        workspaceId,
        createdById: user.id,
        dueDate: createTaskDto.dueDate ? coerceDateOnly(createTaskDto.dueDate) : null,
        // Same rule as the status-change paths (update / updateStatus): a task
        // that arrives COMPLETED is completed now, so stamp completedAt;
        // anything else starts open with completedAt null.
        completedAt: createTaskDto.status === TaskStatus.COMPLETED ? new Date() : null,
      },
      include: {
        project: {
          select: {
            id: true,
            projectNumber: true,
            title: true,
            status: true,
            priority: true,
          },
        },
        createdBy: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            role: true,
          },
        },
        assignedTo: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            role: true,
          },
        },
      },
    });

    this.logger.log(`Task ${task.id} created successfully`);
    return task;
  }

  /**
   * Create a new task. Runs inside the acting user's workspace RLS transaction.
   * After commit, emits `task.created` (and `task.assigned` when the task is
   * created already assigned) for the automations + webhooks engines.
   */
  async create(workspaceId: string, user: User, createTaskDto: CreateTaskDto) {
    this.requireWorkspaceId(workspaceId);
    const guest = await this.guestScope(user, workspaceId);
    const task = await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        if (guest) {
          await assertGuestMayWriteProject(tx, guest.caller, createTaskDto.projectId);
          await assertGuestTaskInput(tx, guest, createTaskDto.projectId, { ...createTaskDto });
        }
        return this.createInTx(tx, workspaceId, user, createTaskDto);
      },
      workspaceId,
    );

    this.emitTaskCreated(workspaceId, user, task);
    return task;
  }

  /**
   * The events a newly created task emits, AFTER its transaction committed:
   * `task.created`, and `task.assigned` when it was created already assigned.
   * Shared by `create` and by modules that create a task through `createInTx`
   * inside their own transaction (triage approval), so every route that makes
   * a task fires the same events for the automations + webhooks engines. Never
   * call this inside a transaction.
   */
  emitTaskCreated(
    workspaceId: string,
    user: Pick<User, 'id'>,
    task: { id: string; projectId: string; assignedToId?: string | null },
  ) {
    this.eventEmitter.emit('task.created', {
      workspaceId,
      taskId: task.id,
      projectId: task.projectId,
      actorId: user.id,
      task,
    });

    // A task created with an assignee is also an assignment event.
    if (task.assignedToId) {
      this.eventEmitter.emit('task.assigned', {
        workspaceId,
        taskId: task.id,
        assignedToId: task.assignedToId,
        actorId: user.id,
        task,
      });
    }
  }

  /**
   * Map the validated (sortBy, sortDir) into a Prisma orderBy. When the caller
   * supplies an explicit sort we honor it (with a stable `id` tiebreaker);
   * otherwise we keep the historical default (priority desc, dueDate asc,
   * createdAt desc) so existing list behavior is unchanged. `priority`/`status`
   * are enums, sorted by their schema-declared order — so priority `desc` puts
   * URGENT first, which is the intuitive "most important first".
   */
  private buildOrderBy(
    sortBy?: TaskSortBy,
    sortDir?: TaskSortDir,
  ): Prisma.TaskOrderByWithRelationInput[] {
    if (!sortBy) {
      return [{ priority: 'desc' }, { dueDate: 'asc' }, { createdAt: 'desc' }];
    }
    const dir: Prisma.SortOrder = sortDir === TaskSortDir.asc ? 'asc' : 'desc';
    return [{ [sortBy]: dir }, { id: 'asc' }];
  }

  /**
   * Find all tasks with optional filters, free-text search, due-date window and
   * sort. The result rows carry a `_count.subtasks` (and `_count.comments`) so
   * the UI can show counts without an N+1 follow-up query. `take` is clamped to
   * a max of 100 (audit cap); the controller normally clamps it too, but this
   * defends any other caller.
   */
  async findAll(
    workspaceId: string,
    user: User,
    params: {
      projectId?: string;
      assignedToId?: string;
      createdById?: string;
      parentTaskId?: string;
      organizationId?: string;
      status?: TaskStatus;
      priority?: TaskPriority;
      search?: string;
      dueBefore?: string;
      dueAfter?: string;
      sortBy?: TaskSortBy;
      sortDir?: TaskSortDir;
      skip?: number;
      take?: number;
    },
  ) {
    this.requireWorkspaceId(workspaceId);
    const {
      projectId,
      assignedToId,
      createdById,
      parentTaskId,
      organizationId,
      status,
      priority,
      search,
      dueBefore,
      dueAfter,
      sortBy,
      sortDir,
    } = params;

    const take = clampLimit(params.take, 50);
    const skip = clampOffset(params.skip);

    const filters: Prisma.TaskWhereInput = {};
    if (projectId) filters.projectId = projectId;
    if (assignedToId) filters.assignedToId = assignedToId;
    if (createdById) filters.createdById = createdById;
    if (parentTaskId) filters.parentTaskId = parentTaskId;
    if (status) filters.status = status;
    if (priority) filters.priority = priority;

    // Case-insensitive substring (ILIKE) over title OR description.
    if (search) {
      filters.OR = [
        { title: { contains: search, mode: 'insensitive' } },
        { description: { contains: search, mode: 'insensitive' } },
      ];
    }

    // Due-date window [dueAfter, dueBefore). Bare YYYY-MM-DD bounds use the
    // UTC-midnight date-only storage convention; full timestamps remain
    // explicit instants. Tasks with a null dueDate are naturally excluded once
    // either bound is set (Prisma filters them out).
    if (dueBefore || dueAfter) {
      filters.dueDate = {};
      if (dueBefore) filters.dueDate.lt = dateOnlyToUtcDate(dueBefore);
      if (dueAfter) filters.dueDate.gte = dateOnlyToUtcDate(dueAfter);
    }

    const orderBy = this.buildOrderBy(sortBy, sortDir);

    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        await this.assertClientScope(tx, workspaceId, organizationId);
        const guest = await this.guestScope(user, workspaceId);
        const orgClause: Prisma.TaskWhereInput = organizationId
          ? { project: { organizationId } }
          : {};
        const where: Prisma.TaskWhereInput = {
          AND: [
            this.fenced({ ...filters, ...orgClause }, guest),
            { workspaceId },
            { project: { workspaceId } },
          ],
        };
        const [tasks, total] = await Promise.all([
          tx.task.findMany({
            where,
            skip,
            take,
            orderBy,
            include: {
              project: {
                select: {
                  id: true,
                  projectNumber: true,
                  title: true,
                  status: true,
                },
              },
              createdBy: {
                select: {
                  id: true,
                  email: true,
                  firstName: true,
                  lastName: true,
                },
              },
              assignedTo: {
                select: {
                  id: true,
                  email: true,
                  firstName: true,
                  lastName: true,
                },
              },
              _count: {
                select: {
                  comments: { where: { workspaceId } } as any,
                  subtasks: { where: { workspaceId } } as any,
                },
              },
            },
          }),
          tx.task.count({ where }),
        ]);

        const blockedTaskIds = await this.loadBlockedTaskIds(
          tx,
          workspaceId,
          tasks.map((task) => task.id),
        );

        return {
          data: tasks.map((task) => ({
            ...withTaskMetadataForRole(task, user),
            isBlocked: blockedTaskIds.has(task.id),
          })),
          total,
          skip,
          take,
        };
      },
      workspaceId,
    );
  }

  /**
   * Find one task by ID
   */
  async findOne(workspaceId: string, user: User, id: string) {
    this.requireWorkspaceId(workspaceId);
    const guest = await this.guestScope(user, workspaceId);
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        // Same resolver as the MCP get_task tool (task-id-prefix.ts): a full
        // UUID passes through unchanged; an 8+ hex prefix resolves ONLY to a
        // task this caller can already see — the workspace RLS tx plus the
        // guest fence, never wider than the exact-id path. Zero matches keep
        // the existing 404; an ambiguous prefix is refused, never picked.
        const taskScope = this.fenced({ workspaceId, project: { workspaceId } }, guest);
        let resolvedId: string | null;
        try {
          resolvedId = await resolveTaskIdByPrefix(tx, id, taskScope);
        } catch (error) {
          if (error instanceof AmbiguousIdPrefixError) {
            throw new ConflictException(error.message);
          }
          throw error;
        }
        if (resolvedId === null) {
          throw new NotFoundException(`Task with ID ${id} not found`);
        }
        await assertGuestTaskReadable(tx, guest, resolvedId);
        const task = await tx.task.findFirst({
          where: { AND: [{ id: resolvedId }, taskScope] },
          include: {
            project: {
              select: {
                id: true,
                projectNumber: true,
                title: true,
                status: true,
                priority: true,
              },
            },
            createdBy: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
                role: true,
              },
            },
            assignedTo: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
                role: true,
              },
            },
            comments: {
              where: { workspaceId },
              orderBy: { createdAt: 'asc' },
              include: {
                author: {
                  select: {
                    id: true,
                    email: true,
                    firstName: true,
                    lastName: true,
                    role: true,
                  },
                },
              },
            },
          },
        });

        if (!task) {
          throw new NotFoundException(`Task with ID ${id} not found`);
        }

        const openBlockers = await this.loadOpenBlockers(tx, workspaceId, task.id);
        return {
          ...withTaskMetadataForRole(task, user),
          isBlocked: openBlockers.length > 0,
          // A blocking task may sit on a project a guest cannot see.
          openBlockers: guest ? [] : openBlockers,
        };
      },
      workspaceId,
    );
  }

  /**
   * Update a task. After commit, emits the domain events implied by the change:
   * `task.status_changed` (+ `task.completed` when the new status is COMPLETED)
   * and `task.assigned` when the assignee changes to a non-null user.
   */
  async update(
    workspaceId: string,
    user: User,
    id: string,
    updateTaskDto: UpdateTaskDto,
    userRole: UserRole,
  ) {
    this.requireWorkspaceId(workspaceId);
    // `customFields` is derived (merged into metadata), not a Prisma column.
    const { customFields, force, overrideDependencies, ...updateData } = updateTaskDto;
    const dependencyOverrideRequested = force === true || overrideDependencies === true;
    const guest = await this.guestScope(user, workspaceId);
    // PO-FENCE-1b: a cross-project move may need to clear parentTaskId, which
    // the UpdateTaskDto does not expose (re-parenting is not an input). Stash
    // it here and fold it into the Prisma `data` below, never the DTO.
    let parentClear: { parentTaskId: null } | null = null;

    const { updatedTask, fromStatus, prevAssignedToId, dependencyOverrideBlockers } =
      await this.workspaceContext.runForUser(
        user,
        async (tx) => {
          await assertGuestTaskWritable(tx, guest, id);
          const task = await tx.task.findUnique({
            where: { id, workspaceId },
          });

          if (!task) {
            throw new NotFoundException(`Task with ID ${id} not found`);
          }
          await assertGuestTaskInput(tx, guest, task.projectId, { ...updateTaskDto });

          // Only creator, assignee, or admin can update. A project guest who
          // passed the write check above (contributor or manager on this
          // task's project) may edit any task of that project.
          const canUpdate =
            !!guest ||
            task.createdById === user.id ||
            task.assignedToId === user.id ||
            userRole === UserRole.ADMIN ||
            userRole === UserRole.MANAGER;

          if (!canUpdate) {
            throw new ForbiddenException('You do not have permission to update this task');
          }

          if (updateData.fixedAmount !== undefined && task.invoicedAt) {
            const next =
              updateData.fixedAmount == null
                ? null
                : new Decimal(updateData.fixedAmount).toFixed(2);
            const prev = task.fixedAmount == null ? null : new Decimal(task.fixedAmount).toFixed(2);
            if (next !== prev) {
              throw new BadRequestException(
                'This flat fee was already invoiced and cannot be changed',
              );
            }
          }

          // PO-MASS-1: a move to another project must name a project of THIS
          // workspace, like create does. The explicit workspaceId keeps the
          // check whole with tenancy off (RLS inert); a project that does not
          // exist and one in another workspace get the same 404.
          if (updateData.projectId !== undefined && updateData.projectId !== task.projectId) {
            const target = await tx.project.findFirst({
              where: { id: updateData.projectId, workspaceId },
              select: { id: true },
            });
            if (!target) {
              throw new NotFoundException(`Project with ID ${updateData.projectId} not found`);
            }
            // PO-FENCE-1b: subtasks do not cross projects (createInTx enforces a
            // same-project parent), so a cross-project MOVE must drop the
            // task's parentTaskId unless the parent already sits in the
            // destination project. Leaving it dangling is what let PO-FENCE-1
            // leak a moved subtask to callers who cannot see its new project.
            if (task.parentTaskId) {
              const parent = await tx.task.findFirst({
                where: { id: task.parentTaskId, workspaceId },
                select: { projectId: true },
              });
              if (parent?.projectId !== updateData.projectId) {
                parentClear = { parentTaskId: null };
              }
            }
          }

          // Verify the assignee is a member of this workspace when it changes.
          // The edit dialog re-sends the current assignee, so an unchanged one
          // (who may since have left or been paused) must not block the save.
          if (updateTaskDto.assignedToId && updateTaskDto.assignedToId !== task.assignedToId) {
            await this.assertAssigneeInWorkspace(tx, workspaceId, updateTaskDto.assignedToId);
          }

          const suppliedMetadata = await this.resolveMetadataWithCustomFields(
            tx,
            workspaceId,
            updateTaskDto.metadata,
            customFields,
          );
          const previousMetadata =
            task.metadata && typeof task.metadata === 'object'
              ? (task.metadata as Record<string, unknown>)
              : {};
          const previousPin =
            typeof previousMetadata.acceptancePin === 'string'
              ? previousMetadata.acceptancePin
              : undefined;
          const nextPin = acceptancePin(
            updateData.description !== undefined ? updateData.description : task.description,
          );
          const pinChanged = nextPin !== previousPin;
          const metadata =
            suppliedMetadata !== undefined || pinChanged
              ? withAcceptancePin(
                  suppliedMetadata !== undefined ? suppliedMetadata : task.metadata,
                  nextPin,
                  pinChanged
                    ? undefined
                    : (previousMetadata.acceptancePinnedAt as string | undefined),
                )
              : undefined;

          // When status transitions INTO COMPLETED, stamp completedAt; when it
          // transitions OUT of COMPLETED, clear it. Mirrors updateStatus.
          const statusChanging =
            updateData.status !== undefined && updateData.status !== task.status;
          const dependencyOverrideBlockers =
            statusChanging && updateData.status === TaskStatus.COMPLETED
              ? await this.assertCompletionAllowedFor(
                  guest,
                  tx,
                  workspaceId,
                  user,
                  id,
                  dependencyOverrideRequested,
                )
              : [];
          const completedAt = statusChanging
            ? updateData.status === TaskStatus.COMPLETED
              ? new Date()
              : null
            : undefined;

          const result = await tx.task.update({
            where: { id, workspaceId },
            data: {
              ...updateData,
              ...(parentClear ?? {}),
              ...(metadata !== undefined && { metadata }),
              ...((pinChanged || suppliedMetadata !== undefined) &&
                metadata === undefined && {
                  metadata: Prisma.DbNull,
                }),
              ...(completedAt !== undefined && { completedAt }),
              dueDate: updateTaskDto.dueDate ? coerceDateOnly(updateTaskDto.dueDate) : undefined,
            },
            include: {
              project: {
                select: {
                  id: true,
                  projectNumber: true,
                  title: true,
                  status: true,
                  priority: true,
                },
              },
              createdBy: {
                select: {
                  id: true,
                  email: true,
                  firstName: true,
                  lastName: true,
                  role: true,
                },
              },
              assignedTo: {
                select: {
                  id: true,
                  email: true,
                  firstName: true,
                  lastName: true,
                  role: true,
                },
              },
            },
          });

          if (previousPin && pinChanged && this.auditService) {
            await this.auditService.log(
              {
                workspaceId,
                userId: user.id,
                projectId: task.projectId,
                action: AuditAction.UPDATE,
                resource: 'Task',
                resourceId: id,
                details: {
                  event: 'acceptance_changed_after_creation',
                  message: 'acceptance changed after creation',
                  oldPin: previousPin,
                  newPin: nextPin ?? null,
                  editor: user.id,
                },
              },
              tx,
            );
          }

          this.logger.log(`Task ${id} updated by user ${user.id}`);
          return {
            updatedTask: result,
            fromStatus: task.status,
            prevAssignedToId: task.assignedToId,
            dependencyOverrideBlockers,
          };
        },
        workspaceId,
      );

    this.emitTaskStatusEvents(workspaceId, user.id, updatedTask, fromStatus);

    if (dependencyOverrideBlockers.length > 0) {
      await this.auditDependencyOverride(
        workspaceId,
        user,
        updatedTask.id,
        updatedTask.projectId,
        dependencyOverrideBlockers,
      );
    }

    if (updatedTask.assignedToId && updatedTask.assignedToId !== prevAssignedToId) {
      this.eventEmitter.emit('task.assigned', {
        workspaceId,
        taskId: updatedTask.id,
        assignedToId: updatedTask.assignedToId,
        actorId: user.id,
        task: updatedTask,
      });
    }

    return withTaskMetadataForRole(updatedTask, user);
  }

  /**
   * Emit `task.status_changed` (and `task.completed` when the destination
   * status is COMPLETED) when `updatedTask.status` differs from `fromStatus`.
   * Shared by `update`, `updateStatus`, and `markComplete` so all status
   * transitions produce identical events regardless of the entry point. No-op
   * when the status did not actually change (idempotent re-sets are silent).
   */
  private emitTaskStatusEvents(
    workspaceId: string,
    actorId: string,
    updatedTask: {
      id: string;
      projectId: string;
      status: TaskStatus;
      assignedToId: string | null;
    },
    fromStatus: TaskStatus,
  ): void {
    if (updatedTask.status === fromStatus) {
      return;
    }

    this.eventEmitter.emit('task.status_changed', {
      workspaceId,
      taskId: updatedTask.id,
      projectId: updatedTask.projectId,
      fromStatus,
      toStatus: updatedTask.status,
      actorId,
      assignedToId: updatedTask.assignedToId,
      task: updatedTask,
    });

    if (updatedTask.status === TaskStatus.COMPLETED) {
      this.eventEmitter.emit('task.completed', {
        workspaceId,
        taskId: updatedTask.id,
        projectId: updatedTask.projectId,
        actorId,
        task: updatedTask,
      });
    }
  }

  /**
   * Update task status. After commit, emits `task.status_changed` (and
   * `task.completed` when transitioning to COMPLETED) if the status changed.
   */
  async updateStatus(
    workspaceId: string,
    user: User,
    id: string,
    status: TaskStatus,
    overrideDependencies = false,
  ) {
    this.requireWorkspaceId(workspaceId);
    const guest = await this.guestScope(user, workspaceId);
    const { updatedTask, fromStatus, dependencyOverrideBlockers } =
      await this.workspaceContext.runForUser(
        user,
        async (tx) => {
          await assertGuestTaskWritable(tx, guest, id);
          const task = await tx.task.findUnique({
            where: { id, workspaceId },
          });

          if (!task) {
            throw new NotFoundException(`Task with ID ${id} not found`);
          }

          const dependencyOverrideBlockers =
            status === TaskStatus.COMPLETED && task.status !== TaskStatus.COMPLETED
              ? await this.assertCompletionAllowedFor(
                  guest,
                  tx,
                  workspaceId,
                  user,
                  id,
                  overrideDependencies,
                )
              : [];

          const result = await tx.task.update({
            where: { id, workspaceId },
            data: {
              status,
              completedAt: status === TaskStatus.COMPLETED ? new Date() : null,
            },
            include: {
              project: {
                select: {
                  id: true,
                  projectNumber: true,
                  title: true,
                  status: true,
                  priority: true,
                },
              },
              assignedTo: {
                select: {
                  id: true,
                  email: true,
                  firstName: true,
                  lastName: true,
                  role: true,
                },
              },
              createdBy: {
                select: {
                  id: true,
                  email: true,
                  firstName: true,
                  lastName: true,
                  role: true,
                },
              },
            },
          });

          this.logger.log(`Task ${id} status updated to ${status}`);
          return { updatedTask: result, fromStatus: task.status, dependencyOverrideBlockers };
        },
        workspaceId,
      );

    this.emitTaskStatusEvents(workspaceId, user.id, updatedTask, fromStatus);

    if (dependencyOverrideBlockers.length > 0) {
      await this.auditDependencyOverride(
        workspaceId,
        user,
        updatedTask.id,
        updatedTask.projectId,
        dependencyOverrideBlockers,
      );
    }

    return withTaskMetadataForRole(updatedTask, user);
  }

  /**
   * Assign task to a user. The assignment email is sent OUTSIDE the workspace
   * tx (a slow/failing mail send must never hold or roll back the DB write).
   */
  async assignTask(workspaceId: string, user: User, id: string, assignedToId: string) {
    this.requireWorkspaceId(workspaceId);
    this.refuseGuest(await this.guestScope(user, workspaceId), 'reassign a task from this route');
    const { updatedTask, prevAssignedToId } = await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const task = await tx.task.findUnique({
          where: { id, workspaceId },
        });

        if (!task) {
          throw new NotFoundException(`Task with ID ${id} not found`);
        }

        // Verify the assignee is a member of this workspace
        await this.assertAssigneeInWorkspace(tx, workspaceId, assignedToId);

        const result = await tx.task.update({
          where: { id, workspaceId },
          data: { assignedToId },
          include: {
            project: {
              select: {
                id: true,
                projectNumber: true,
                title: true,
                status: true,
                priority: true,
              },
            },
            assignedTo: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
                role: true,
              },
            },
            createdBy: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
                role: true,
              },
            },
          },
        });

        this.logger.log(`Task ${id} assigned to user ${assignedToId}`);
        return { updatedTask: result, prevAssignedToId: task.assignedToId };
      },
      workspaceId,
    );

    // Domain event for the automations + webhooks engines. Emitted OUTSIDE the
    // tx (committed row) and only when the assignee actually changed.
    if (updatedTask.assignedToId && updatedTask.assignedToId !== prevAssignedToId) {
      this.eventEmitter.emit('task.assigned', {
        workspaceId,
        taskId: updatedTask.id,
        assignedToId: updatedTask.assignedToId,
        actorId: user.id,
        task: updatedTask,
      });
    }

    // Assignment email is now owned by the preference-gated notification email
    // listener (notifications/notification-email.listener.ts), which fires off the
    // emitted `task.assigned` event and respects the recipient's notification
    // preferences. The inline un-gated send was removed to avoid double-emailing
    // and to make the task_assigned preference actually take effect.
    return withTaskMetadataForRole(updatedTask, user);
  }

  /**
   * Mark task as completed. After commit, emits `task.status_changed` +
   * `task.completed` (only when the task was not already COMPLETED).
   */
  async markComplete(workspaceId: string, user: User, id: string, overrideDependencies = false) {
    this.requireWorkspaceId(workspaceId);
    const guest = await this.guestScope(user, workspaceId);
    const { updatedTask, fromStatus, dependencyOverrideBlockers } =
      await this.workspaceContext.runForUser(
        user,
        async (tx) => {
          await assertGuestTaskWritable(tx, guest, id);
          const task = await tx.task.findUnique({
            where: { id, workspaceId },
          });

          if (!task) {
            throw new NotFoundException(`Task with ID ${id} not found`);
          }

          const dependencyOverrideBlockers =
            task.status !== TaskStatus.COMPLETED
              ? await this.assertCompletionAllowedFor(
                  guest,
                  tx,
                  workspaceId,
                  user,
                  id,
                  overrideDependencies,
                )
              : [];

          const result = await tx.task.update({
            where: { id, workspaceId },
            data: {
              status: TaskStatus.COMPLETED,
              completedAt: new Date(),
            },
            include: {
              project: {
                select: {
                  id: true,
                  projectNumber: true,
                  title: true,
                  status: true,
                  priority: true,
                },
              },
              assignedTo: {
                select: {
                  id: true,
                  email: true,
                  firstName: true,
                  lastName: true,
                  role: true,
                },
              },
              createdBy: {
                select: {
                  id: true,
                  email: true,
                  firstName: true,
                  lastName: true,
                  role: true,
                },
              },
            },
          });

          this.logger.log(`Task ${id} marked as completed by user ${user.id}`);
          return { updatedTask: result, fromStatus: task.status, dependencyOverrideBlockers };
        },
        workspaceId,
      );

    this.emitTaskStatusEvents(workspaceId, user.id, updatedTask, fromStatus);

    if (dependencyOverrideBlockers.length > 0) {
      await this.auditDependencyOverride(
        workspaceId,
        user,
        updatedTask.id,
        updatedTask.projectId,
        dependencyOverrideBlockers,
      );
    }

    return withTaskMetadataForRole(updatedTask, user);
  }

  /**
   * Delete a task (admin only)
   */
  async remove(workspaceId: string, user: User, id: string) {
    this.requireWorkspaceId(workspaceId);
    this.refuseGuest(await this.guestScope(user, workspaceId), 'delete a task');
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const task = await tx.task.findUnique({
          where: { id, workspaceId },
        });

        if (!task) {
          throw new NotFoundException(`Task with ID ${id} not found`);
        }

        await tx.task.delete({
          where: { id, workspaceId },
        });

        this.logger.log(`Task ${id} deleted`);
        return { message: 'Task deleted successfully' };
      },
      workspaceId,
    );
  }

  /**
   * Add a comment to a task. After the row is committed we emit the
   * `task.comment.created` domain event so another module (notifications) can
   * fan out @mentions. The emit is OUTSIDE the workspace tx so a listener that
   * re-queries the DB sees a committed row and a slow/failing listener can never
   * hold or roll back the comment write. We do NOT implement notifications here.
   */
  async addComment(
    workspaceId: string,
    user: User,
    taskId: string,
    createCommentDto: CreateTaskCommentDto,
  ) {
    this.requireWorkspaceId(workspaceId);
    let taskAssignedToId: string | null = null;
    let taskTitle: string | null = null;
    const guest = await this.guestScope(user, workspaceId);
    const comment = await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        await assertGuestTaskWritable(tx, guest, taskId);
        const task = await tx.task.findUnique({
          where: { id: taskId, workspaceId },
        });

        if (!task) {
          throw new NotFoundException(`Task with ID ${taskId} not found`);
        }

        // Capture the assignee + title so the comment event is self-describing:
        // a downstream receiver (e.g. the Stable agent-room webhook) can map the
        // task's assignee to their room without re-querying Project-Ops.
        taskAssignedToId = task.assignedToId;
        taskTitle = task.title;

        const created = await tx.taskComment.create({
          data: {
            taskId,
            workspaceId,
            authorId: user.id,
            content: createCommentDto.content,
          },
          include: {
            author: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
                role: true,
              },
            },
          },
        });

        this.logger.log(`Comment added to task ${taskId} by user ${user.id}`);
        return created;
      },
      workspaceId,
    );

    // Domain event for downstream @mention fan-out (notifications module).
    this.eventEmitter.emit('task.comment.created', {
      workspaceId,
      taskId,
      commentId: comment.id,
      authorId: user.id,
      assignedToId: taskAssignedToId,
      title: taskTitle,
      content: comment.content,
    });

    return comment;
  }

  /**
   * Get comments for a task (optionally paginated).
   *
   * When `take`/`skip` are omitted the historical unbounded list is preserved
   * for REST callers that expect a plain array. MCP / new clients pass
   * limit+offset and receive a bounded page (default 50, max 100).
   */
  async getTaskComments(
    workspaceId: string,
    user: User,
    taskId: string,
    params?: { skip?: number; take?: number },
  ) {
    this.requireWorkspaceId(workspaceId);
    const skip = params?.skip !== undefined ? clampOffset(params.skip) : undefined;
    const take = params?.take !== undefined ? clampLimit(params.take, 50) : undefined;
    const guest = await this.guestScope(user, workspaceId);

    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        await assertGuestTaskReadable(tx, guest, taskId);
        const task = await tx.task.findUnique({
          where: { id: taskId, workspaceId },
        });

        if (!task) {
          throw new NotFoundException(`Task with ID ${taskId} not found`);
        }

        return tx.taskComment.findMany({
          where: { taskId, workspaceId },
          orderBy: { createdAt: 'asc' },
          ...(skip !== undefined ? { skip } : {}),
          ...(take !== undefined ? { take } : {}),
          include: {
            author: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
                role: true,
              },
            },
          },
        });
      },
      workspaceId,
    );
  }

  /**
   * Update a task comment. Ownership matches the project-comment UI contract:
   * author or ADMIN may edit. Content-only (no re-mention fan-out — REST
   * project-comment update also does not re-emit mentions).
   */
  async updateComment(workspaceId: string, user: User, commentId: string, content: string) {
    this.requireWorkspaceId(workspaceId);
    const trimmed = (content ?? '').trim();
    if (!trimmed) {
      throw new BadRequestException('content is required');
    }
    const guest = await this.guestScope(user, workspaceId);

    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const comment = await tx.taskComment.findUnique({
          where: { id: commentId, workspaceId },
          select: { id: true, authorId: true, taskId: true },
        });

        if (!comment) {
          throw new NotFoundException(`Comment with ID ${commentId} not found`);
        }
        if (guest) {
          // Not on the guest's project: the comment does not exist for them.
          try {
            await assertGuestTaskWritable(tx, guest, comment.taskId);
          } catch (error) {
            if (error instanceof NotFoundException) {
              throw new NotFoundException(`Comment with ID ${commentId} not found`);
            }
            throw error;
          }
        }

        // A guest edits only their own comments, whatever their global role.
        const canEdit = comment.authorId === user.id || (!guest && isEffectiveAdmin(user));
        if (!canEdit) {
          throw new ForbiddenException('Only the author or an ADMIN can update this comment');
        }

        const updated = await tx.taskComment.update({
          where: { id: comment.id, workspaceId },
          data: { content: trimmed },
          include: {
            author: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
                role: true,
              },
            },
          },
        });

        this.logger.log(`Comment ${commentId} updated by user ${user.id} ws=${workspaceId}`);
        return updated;
      },
      workspaceId,
    );
  }

  /**
   * Delete a task comment. Ownership matches the project-comment UI contract:
   * author, ADMIN, or MANAGER may delete.
   */
  async removeComment(workspaceId: string, user: User, commentId: string) {
    this.requireWorkspaceId(workspaceId);
    const guest = await this.guestScope(user, workspaceId);
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const comment = await tx.taskComment.findUnique({
          where: { id: commentId, workspaceId },
          select: { id: true, authorId: true, taskId: true },
        });

        if (!comment) {
          throw new NotFoundException(`Comment with ID ${commentId} not found`);
        }
        if (guest) {
          try {
            await assertGuestTaskWritable(tx, guest, comment.taskId);
          } catch (error) {
            if (error instanceof NotFoundException) {
              throw new NotFoundException(`Comment with ID ${commentId} not found`);
            }
            throw error;
          }
        }

        // A guest deletes only their own comments, whatever their global role.
        const canDelete =
          comment.authorId === user.id || (!guest && isEffectiveManagerOrAdmin(user));
        if (!canDelete) {
          throw new ForbiddenException(
            'Only the author, ADMIN, or MANAGER can delete this comment',
          );
        }

        await tx.taskComment.delete({ where: { id: comment.id, workspaceId } });

        this.logger.log(`Comment ${commentId} deleted by user ${user.id} ws=${workspaceId}`);
        return { deleted: true, commentId: comment.id, taskId: comment.taskId };
      },
      workspaceId,
    );
  }

  /**
   * Get all tasks for a specific project
   */
  async getProjectTasks(workspaceId: string, user: User, projectId: string) {
    this.requireWorkspaceId(workspaceId);
    const guest = await this.guestScope(user, workspaceId);
    const tasks = await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const taskRows = await tx.task.findMany({
          where: this.fenced({ projectId, workspaceId }, guest),
          orderBy: [{ priority: 'desc' }, { dueDate: 'asc' }, { createdAt: 'desc' }],
          include: {
            createdBy: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
              },
            },
            assignedTo: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
              },
            },
            _count: {
              select: {
                comments: { where: { workspaceId } } as any,
              },
            },
          },
        });
        const blockedTaskIds = await this.loadBlockedTaskIds(
          tx,
          workspaceId,
          taskRows.map((task) => task.id),
        );
        return taskRows.map((task) => ({
          ...withTaskMetadataForRole(task, user),
          isBlocked: blockedTaskIds.has(task.id),
        }));
      },
      workspaceId,
    );
    return tasks;
  }

  /**
   * Get all tasks assigned to a specific user
   */
  async getUserTasks(workspaceId: string, user: User, userId: string, organizationId?: string) {
    this.requireWorkspaceId(workspaceId);
    // Ownership: a CLIENT may only enumerate their OWN task list. Staff roles
    // (STAFF/MANAGER/ADMIN) may query any user's list (team views, reassignment).
    if (user.role === UserRole.CLIENT && userId !== user.id) {
      throw new ForbiddenException("You do not have permission to view another user's tasks");
    }

    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        await this.assertClientScope(tx, workspaceId, organizationId);
        const guest = await this.guestScope(user, workspaceId);
        const tasks = await tx.task.findMany({
          where: this.fenced(
            {
              workspaceId,
              assignedToId: userId,
              // Relation filter: a task whose project lives in another
              // workspace is not returned at all (RLS does not fence to-one
              // includes for the BYPASSRLS owner role). ONE project object so
              // the org clause and the workspace clause cannot overwrite
              // each other.
              project: {
                workspaceId,
                ...(organizationId ? { organizationId } : {}),
              },
            },
            guest,
          ),
          orderBy: [{ priority: 'desc' }, { dueDate: 'asc' }, { createdAt: 'desc' }],
          include: {
            project: {
              select: {
                id: true,
                projectNumber: true,
                title: true,
                status: true,
              },
            },
            createdBy: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
              },
            },
            _count: {
              select: {
                // Nested counts are relation-only, so they need the workspace
                // fence on their own (the `as any` rides out the generated
                // Prisma types, which predate per-relation count filters).
                comments: { where: { workspaceId } } as any,
              },
            },
          },
        });
        const blockedTaskIds = await this.loadBlockedTaskIds(
          tx,
          workspaceId,
          tasks.map((task) => task.id),
        );
        return tasks.map((task) => ({
          ...withTaskMetadataForRole(task, user),
          isBlocked: blockedTaskIds.has(task.id),
        }));
      },
      workspaceId,
    );
  }

  /**
   * Get overdue tasks that are actually open work. BACKLOG is filed and is
   * not reminded about. COMPLETED and CANCELLED stay excluded.
   */
  async getOverdueTasks(workspaceId: string, user: User, organizationId?: string) {
    this.requireWorkspaceId(workspaceId);
    const overdueCutoff = overdueDateCutoffUtc(new Date());

    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        await this.assertClientScope(tx, workspaceId, organizationId);
        const guest = await this.guestScope(user, workspaceId);
        const tasks = await tx.task.findMany({
          where: this.fenced(
            {
              workspaceId,
              dueDate: {
                lt: overdueCutoff,
              },
              status: {
                notIn: EXCLUDED_FROM_OPEN_WORK,
              },
              // Same relation filter as getUserTasks: an A task whose project
              // sits in another workspace is not returned at all.
              project: {
                workspaceId,
                ...(organizationId ? { organizationId } : {}),
              },
            },
            guest,
          ),
          orderBy: [{ priority: 'desc' }, { dueDate: 'asc' }],
          include: {
            project: {
              select: {
                id: true,
                projectNumber: true,
                title: true,
              },
            },
            createdBy: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
              },
            },
            assignedTo: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        });
        const blockedTaskIds = await this.loadBlockedTaskIds(
          tx,
          workspaceId,
          tasks.map((task) => task.id),
        );
        return tasks.map((task) => ({
          ...withTaskMetadataForRole(task, user),
          isBlocked: blockedTaskIds.has(task.id),
        }));
      },
      workspaceId,
    );
  }

  // ───────────────────────────────────────────────────────────────────────
  // Subtasks
  // ───────────────────────────────────────────────────────────────────────

  /**
   * Get the direct subtasks of a task. 404s if the parent task isn't visible in
   * the active workspace. Every query below carries an explicit workspaceId
   * predicate because the self-host owner role BYPASSES RLS (PO-RLSONLY, #241
   * pattern); under live RLS the predicate is a harmless duplicate of the
   * policy. Each subtask carries `_count.subtasks`/`_count.comments` so the UI
   * can render nested counts without an N+1 follow-up.
   */
  async getSubtasks(workspaceId: string, user: User, parentTaskId: string) {
    this.requireWorkspaceId(workspaceId);
    const guest = await this.guestScope(user, workspaceId);
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        await assertGuestTaskReadable(tx, guest, parentTaskId);
        const parent = await tx.task.findUnique({
          where: { id: parentTaskId, workspaceId },
          select: { id: true },
        });
        if (!parent) {
          throw new NotFoundException(`Task with ID ${parentTaskId} not found`);
        }

        const tasks = await tx.task.findMany({
          where: this.fenced({ parentTaskId, workspaceId }, guest),
          orderBy: [{ priority: 'desc' }, { dueDate: 'asc' }, { createdAt: 'desc' }],
          include: {
            assignedTo: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
              },
            },
            createdBy: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
              },
            },
            _count: {
              select: {
                // Nested counts are relation-only, so they need the workspace
                // fence on their own (the `as any` rides out the generated
                // Prisma types, which predate per-relation count filters).
                comments: { where: { workspaceId } } as any,
                subtasks: { where: { workspaceId } } as any,
              },
            },
          },
        });
        const blockedTaskIds = await this.loadBlockedTaskIds(
          tx,
          workspaceId,
          tasks.map((task) => task.id),
        );
        return tasks.map((task) => ({
          ...withTaskMetadataForRole(task, user),
          isBlocked: blockedTaskIds.has(task.id),
        }));
      },
      workspaceId,
    );
  }

  // ───────────────────────────────────────────────────────────────────────
  // Dependencies
  // ───────────────────────────────────────────────────────────────────────

  /**
   * Resolve (predecessorId, successorId) from the URL task `:id` + the body's
   * direction. Semantics: successor depends on predecessor.
   *   DEPENDS_ON → the URL task depends on the other task (other = predecessor).
   *   BLOCKS     → the URL task blocks the other task (URL task = predecessor).
   */
  private resolveDependencyEdge(
    taskId: string,
    otherTaskId: string,
    direction: DependencyDirection = DependencyDirection.DEPENDS_ON,
  ): { predecessorId: string; successorId: string } {
    if (direction === DependencyDirection.BLOCKS) {
      return { predecessorId: taskId, successorId: otherTaskId };
    }
    return { predecessorId: otherTaskId, successorId: taskId };
  }

  /**
   * Would adding the edge `predecessorId → successorId` (successor depends on
   * predecessor) create a cycle? It does iff the predecessor is ALREADY
   * (transitively) dependent on the successor — i.e. starting at `predecessorId`
   * and walking the "depends on" direction (successor → its predecessors) we can
   * reach `successorId`. A self-edge (predecessor === successor) is the trivial
   * cycle. The walk runs inside the caller's workspace tx, so it only ever sees
   * this workspace's edges.
   */
  private async wouldCreateCycle(
    tx: WorkspaceTxClient,
    workspaceId: string,
    predecessorId: string,
    successorId: string,
  ): Promise<boolean> {
    this.requireWorkspaceId(workspaceId);
    if (predecessorId === successorId) {
      return true;
    }

    // BFS over the dependency graph following "what does X depend on": for a
    // node X (a successor), its parents are the predecessors of edges where
    // successorId === X. If we reach `successorId` from `predecessorId`, the new
    // edge closes a loop.
    const visited = new Set<string>();
    let frontier: string[] = [predecessorId];

    while (frontier.length > 0) {
      const edges = await tx.taskDependency.findMany({
        where: {
          workspaceId,
          successorId: { in: frontier },
          successor: { workspaceId },
          predecessor: { workspaceId },
        },
        select: { predecessorId: true },
      });

      const next: string[] = [];
      for (const edge of edges) {
        const dep = edge.predecessorId;
        if (dep === successorId) {
          return true;
        }
        if (!visited.has(dep)) {
          visited.add(dep);
          next.push(dep);
        }
      }
      frontier = next;
    }

    return false;
  }

  /**
   * Create a dependency between the URL task `:id` and another task. Stamps
   * workspaceId + createdById from context, requires BOTH tasks to be visible in
   * the active workspace (RLS scopes the reads), rejects self-dependency, and
   * walks the graph to reject any edge that would create a cycle. The
   * unique(predecessorId, successorId) is respected — a duplicate edge surfaces
   * as a 400 rather than a raw Prisma error.
   */
  async addDependency(
    workspaceId: string,
    user: User,
    taskId: string,
    dto: CreateTaskDependencyDto,
  ) {
    this.requireWorkspaceId(workspaceId);
    const { predecessorId, successorId } = this.resolveDependencyEdge(
      taskId,
      dto.taskId,
      dto.direction,
    );
    this.refuseGuest(await this.guestScope(user, workspaceId), 'change task dependencies');

    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        // Both endpoints must exist in this workspace (RLS fences the reads).
        const [predecessor, successor] = await Promise.all([
          tx.task.findUnique({
            where: { id: predecessorId, workspaceId },
            select: { id: true, workspaceId: true },
          }),
          tx.task.findUnique({
            where: { id: successorId, workspaceId },
            select: { id: true, workspaceId: true },
          }),
        ]);
        if (!predecessor || (predecessor.workspaceId && predecessor.workspaceId !== workspaceId)) {
          throw new NotFoundException(`Task with ID ${predecessorId} not found`);
        }
        if (!successor || (successor.workspaceId && successor.workspaceId !== workspaceId)) {
          throw new NotFoundException(`Task with ID ${successorId} not found`);
        }

        if (predecessorId === successorId) {
          throw new BadRequestException('A task cannot depend on itself');
        }

        if (await this.wouldCreateCycle(tx, workspaceId, predecessorId, successorId)) {
          throw new BadRequestException('This dependency would create a cycle in the task graph');
        }

        try {
          return await tx.taskDependency.create({
            data: {
              workspaceId,
              predecessorId,
              successorId,
              type: dto.type ?? TaskDependencyType.FINISH_TO_START,
              createdById: user.id,
            },
            include: {
              predecessor: {
                select: { id: true, title: true, status: true, projectId: true },
              },
              successor: {
                select: { id: true, title: true, status: true, projectId: true },
              },
            },
          });
        } catch (e) {
          // Unique(predecessorId, successorId) violation → the edge already exists.
          if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
            throw new BadRequestException('This dependency already exists between these two tasks');
          }
          throw e;
        }
      },
      workspaceId,
    );
  }

  /**
   * Delete a dependency by its id. The dependency must belong to the URL task
   * `:id` (as predecessor or successor) so the route is self-consistent; RLS
   * additionally fences it to the active workspace.
   */
  async removeDependency(workspaceId: string, user: User, taskId: string, dependencyId: string) {
    this.requireWorkspaceId(workspaceId);
    this.refuseGuest(await this.guestScope(user, workspaceId), 'change task dependencies');
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const dep = await tx.taskDependency.findFirst({
          where: {
            id: dependencyId,
            workspaceId,
            predecessor: { workspaceId },
            successor: { workspaceId },
          },
          select: { id: true, predecessorId: true, successorId: true },
        });

        if (!dep) {
          throw new NotFoundException(`Dependency with ID ${dependencyId} not found`);
        }

        if (dep.predecessorId !== taskId && dep.successorId !== taskId) {
          throw new NotFoundException(
            `Dependency ${dependencyId} does not belong to task ${taskId}`,
          );
        }

        const deleted = await tx.taskDependency.deleteMany({
          where: {
            id: dependencyId,
            workspaceId,
            predecessor: { workspaceId },
            successor: { workspaceId },
          },
        });
        if (deleted.count === 0) {
          throw new NotFoundException(`Dependency with ID ${dependencyId} not found`);
        }
        this.logger.log(
          `Dependency ${dependencyId} removed from task ${taskId} by user ${user.id}`,
        );
        return { message: 'Dependency deleted successfully' };
      },
      workspaceId,
    );
  }

  /**
   * Get a task's dependencies in BOTH directions:
   *   dependsOn — edges where this task is the SUCCESSOR (the predecessors it
   *               waits on), with the predecessor task summary.
   *   blocks    — edges where this task is the PREDECESSOR (the successors
   *               waiting on it), with the successor task summary.
   */
  async getDependencies(workspaceId: string, user: User, taskId: string) {
    this.requireWorkspaceId(workspaceId);
    const guest = await this.guestScope(user, workspaceId);
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        await assertGuestTaskReadable(tx, guest, taskId);
        const task = await tx.task.findUnique({
          where: { id: taskId, workspaceId },
          select: { id: true },
        });
        if (!task) {
          throw new NotFoundException(`Task with ID ${taskId} not found`);
        }

        const taskSummary = {
          id: true,
          title: true,
          status: true,
          priority: true,
          projectId: true,
        } as const;

        const [dependsOn, blocks] = await Promise.all([
          // For a guest, only edges whose other end is on one of their projects.
          tx.taskDependency.findMany({
            where: {
              workspaceId,
              successorId: taskId,
              successor: { workspaceId },
              predecessor: { workspaceId, ...(guest ? { project: guest.fence } : {}) },
            },
            orderBy: { createdAt: 'asc' },
            include: { predecessor: { select: taskSummary } },
          }),
          tx.taskDependency.findMany({
            where: {
              workspaceId,
              predecessorId: taskId,
              predecessor: { workspaceId },
              successor: { workspaceId, ...(guest ? { project: guest.fence } : {}) },
            },
            orderBy: { createdAt: 'asc' },
            include: { successor: { select: taskSummary } },
          }),
        ]);

        return { dependsOn, blocks };
      },
      workspaceId,
    );
  }
}
