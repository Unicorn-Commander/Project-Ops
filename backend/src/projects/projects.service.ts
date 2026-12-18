import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  Optional,
  Inject,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService, WorkspaceTxClient } from '../prisma/prisma.service';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import {
  guestProjectFence,
  isGuest,
  OwnProjectRelation,
  ProjectCaller,
  projectReadWhere,
  resolveProjectCaller,
} from '../common/workspace/project-visibility';
import { MembershipService } from '../common/workspace/membership.service';
import {
  assertAssigneeInWorkspace,
  assigneeCheckEnforced,
} from '../common/workspace/assignee-membership';
import { CreateProjectDto, hasProjectBillingFields } from './dto/create-project.dto';
import { UpdateProjectDto } from './dto/update-project.dto';
import { checkProjectAmounts } from './payment-amount';
import { UpdateProjectBillingDto } from './dto/update-project-billing.dto';
import { AssignProjectDto } from './dto/assign-project.dto';
import {
  CustomFieldEntity,
  MembershipStatus,
  Project,
  Prisma,
  ProjectStatus,
  TaskStatus,
  User,
  UserRole,
} from '@prisma/client';
import { isEffectiveManagerOrAdmin } from '../common/workspace/effective-role';
import { assertOrganizationInWorkspace } from '../common/workspace/organization-scope';
import { Decimal } from '@prisma/client/runtime/library';
import { AuditService } from '../audit/audit.service';
import { CUSTOM_FIELDS_SERVICE, CustomFieldsValidator } from './custom-fields.contract';
import { withProjectQuote } from '../common/serializers/client-metadata';
import { coerceDateOnly } from '../common/time/business-time';

/**
 * Domain events emitted (after the tx commits) for the automations + webhooks
 * engines. Kept as string constants so listeners and tests share one source.
 */
export const PROJECT_CREATED_EVENT = 'project.created';
export const PROJECT_STATUS_CHANGED_EVENT = 'project.status_changed';

export interface ProjectCreatedEvent {
  workspaceId: string;
  projectId: string;
  actorId: string;
  project: Project;
}

export interface ProjectStatusChangedEvent {
  workspaceId: string;
  projectId: string;
  fromStatus: ProjectStatus;
  toStatus: ProjectStatus;
  actorId: string;
  project: Project;
}

/** Prisma Decimal | null -> number | null (house pattern, see time-tracking/serialize). */
function decToNum(v: any): number | null {
  if (v === null || v === undefined) return null;
  return parseFloat(v.toString());
}

/** Seconds -> hours, rounded to 2dp (matches ReportsService.hours). */
function secondsToHours(seconds: number | null | undefined): number {
  return Math.round(((seconds || 0) / 3600) * 100) / 100;
}

/**
 * actual / budget as a fraction. Returns null when there is no budget to measure
 * against (null or 0) — 0 would otherwise yield Infinity, which isn't valid JSON.
 */
function pct(actual: number, budget: number | null): number | null {
  if (budget === null || budget === 0) return null;
  return actual / budget;
}

/** Per-project task rollup attached to each item in the GET /projects list. */
export interface TaskStats {
  total: number;
  completed: number;
}

/**
 * Compact per-project budget rollup attached to each item in the GET /projects
 * list so the UI can render an over-budget badge without an extra call per row.
 * `loggedHours` is the sum of ALL time-entry hours; `pctHours` is
 * loggedHours/budgetHours (null when no hours budget is set). Money is excluded
 * here on purpose — the full burn-down (incl. billed amount) is the dedicated
 * GET /projects/:id/budget endpoint.
 */
export interface ProjectBudgetSummary {
  budgetHours: number | null;
  budgetAmount: string | null;
  loggedHours: number;
  pctHours: number | null;
}

/** Full budget burn-down returned by {@link ProjectsService.getBudget}. */
export interface ProjectBudget {
  budgetHours: number | null;
  budgetAmount: string | null;
  loggedHours: number;
  billableHours: number;
  billedAmount: string;
  pctHours: number | null;
  pctAmount: number | null;
  overBudgetHours: boolean;
  overBudgetAmount: boolean;
}

export type CloneDueDateMode = 'keep' | 'shift' | 'clear';

export interface CloneProjectOptions {
  targetWorkspaceId?: string;
  title?: string;
  includeTasks?: boolean;
  resetStatus?: boolean;
  dueDateMode?: CloneDueDateMode;
  startDate?: string;
}

export interface CloneProjectResult {
  project: Project;
  taskCount: number;
  dependencyCount: number;
  skipped: {
    dependencies: number;
    assignees: number;
    customFields: number;
  };
}

/**
 * The descriptive, classification, and billing-policy fields shared by a
 * recurring project instance and a project clone. Keep this list deliberately
 * narrow: invoice state, completion state, recurrence links, and timestamps
 * belong to the new row, not to the template copy.
 */
export async function projectTemplateFields(
  tx: WorkspaceTxClient,
  workspaceId: string,
  project: Project,
): Promise<Record<string, any>> {
  // An id-only FK can already be corrupt, even when copying within one workspace.
  const contact =
    project.contactId &&
    (await tx.contact.findFirst({
      where: { id: project.contactId, workspaceId },
      select: { id: true },
    }));
  const organization =
    project.organizationId &&
    (await tx.organization.findFirst({
      where: { id: project.organizationId, workspaceId },
      select: { id: true },
    }));
  return {
    title: project.title,
    description: project.description,
    priority: project.priority,
    category: project.category,
    tags: project.tags === null ? Prisma.JsonNull : project.tags,
    clientName: project.clientName,
    clientEmail: project.clientEmail,
    clientPhone: project.clientPhone,
    contactId: contact ? contact.id : null,
    organizationId: organization ? organization.id : null,
    assignedToId: project.assignedToId,
    billByDefault: project.billByDefault,
    defaultBillRate: project.defaultBillRate,
    budgetHours: project.budgetHours,
    budgetAmount: project.budgetAmount,
    roundingIncrementMinutes: project.roundingIncrementMinutes,
    roundingMode: project.roundingMode,
    metadata: project.metadata === null ? Prisma.JsonNull : project.metadata,
  };
}

function isJsonObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function copyMetadataWithCustomFieldFilter(
  metadata: Prisma.JsonValue | null | undefined,
  allowedKeys: Set<string> | undefined,
  skipped: { value: number },
): any {
  if (!isJsonObject(metadata)) {
    return metadata === null || metadata === undefined ? Prisma.JsonNull : metadata;
  }

  const metadataObject = metadata as Record<string, any>;
  if (!allowedKeys || !isJsonObject(metadataObject.customFields)) {
    return { ...metadata };
  }

  const customFields: Record<string, any> = {};
  for (const [key, value] of Object.entries(metadataObject.customFields)) {
    if (allowedKeys.has(key)) {
      customFields[key] = value;
    } else {
      skipped.value += 1;
    }
  }
  return { ...metadata, customFields };
}

function asCloneDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function dateForClone(
  value: Date | string | null | undefined,
  mode: CloneDueDateMode,
  shiftMs: number,
): Date | null {
  const date = asCloneDate(value);
  if (!date || mode === 'clear') return null;
  return new Date(date.getTime() + (mode === 'shift' ? shiftMs : 0));
}

function taskCreatedOrder(
  a: { createdAt?: Date | string | null; id: string },
  b: { createdAt?: Date | string | null; id: string },
) {
  const aTime = asCloneDate(a.createdAt)?.getTime() ?? 0;
  const bTime = asCloneDate(b.createdAt)?.getTime() ?? 0;
  return aTime - bTime || a.id.localeCompare(b.id);
}

/** Return tasks in parent-before-child order, even when the DB order is flat. */
function parentFirstTasks<
  T extends { id: string; parentTaskId?: string | null; createdAt?: Date | string | null },
>(tasks: T[]): T[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const children = new Map<string | null, T[]>();
  for (const task of tasks) {
    const parentId = task.parentTaskId && byId.has(task.parentTaskId) ? task.parentTaskId : null;
    const siblings = children.get(parentId) ?? [];
    siblings.push(task);
    children.set(parentId, siblings);
  }
  for (const siblings of children.values()) siblings.sort(taskCreatedOrder);

  const result: T[] = [];
  const visited = new Set<string>();
  const visit = (task: T) => {
    if (visited.has(task.id)) return;
    visited.add(task.id);
    result.push(task);
    for (const child of children.get(task.id) ?? []) visit(child);
  };

  for (const root of children.get(null) ?? []) visit(root);
  for (const task of [...tasks].sort(taskCreatedOrder)) visit(task);
  return result;
}

/**
 * Shape of a project as returned by {@link ProjectsService.findAll}: the full
 * Project (incl. scalar `category`/`tags`) plus the `taskStats` rollup and the
 * additive `budgetSummary`. Other relations (contact/createdBy/assignedTo/
 * _count) are also present via the query `include`; this type captures the
 * additive contracts.
 */
export type ProjectWithTaskStats = Project & {
  taskStats: TaskStats;
  budgetSummary: ProjectBudgetSummary;
};

/**
 * SUITE TENANCY (Phase 2, B1): every project read/write runs inside
 * `WorkspaceContextService.runForUser(user, tx => ..., workspaceId)` so the DB
 * RLS GUC scopes it to the active workspace. All project DB access goes through
 * the passed `tx`, never `this.prisma`, or it bypasses the GUC chokepoint.
 * `workspaceId` is stamped onto every created Project and carried into every
 * `audit.log()` call. Additive + inert while PROJECT_OPS_TENANCY_ENABLED is off
 * (membership resolution is a no-op and withWorkspace runs under the BYPASSRLS
 * owner connection).
 *
 * Both `findOne` and `findByProjectNumber` are workspace-scoped (blueprint R1,
 * approved): a project from another workspace 404s rather than leaking, which
 * is the fail-closed behavior once RLS is live.
 */
/**
 * The relation the project LIST and the two stats routes have always used for
 * a caller who is not read-all: a plain member sees the projects assigned to
 * them, a client the projects they created.
 */
const PROJECT_LIST_RELATION: OwnProjectRelation = {
  staff: (caller) => [{ assignedToId: caller.id }],
  client: (caller) => [{ createdById: caller.id }],
};

@Injectable()
export class ProjectsService {
  private readonly logger = new Logger(ProjectsService.name);

  constructor(
    private prisma: PrismaService,
    private auditService: AuditService,
    private readonly workspaceContext: WorkspaceContextService,
    private readonly eventEmitter: EventEmitter2,
    // The custom-fields service is owned by another module and may not be wired
    // in every checkout/deploy. Inject it OPTIONALLY by token: when present we
    // validate + normalize custom-field values through it; when absent we store
    // the incoming map as-is (graceful no-op) rather than failing to boot.
    @Optional()
    @Inject(CUSTOM_FIELDS_SERVICE)
    private readonly customFields?: CustomFieldsValidator,
    @Optional() private readonly membership?: MembershipService,
  ) {}

  /** Hide a foreign contact scalar when the fenced to-one relation is null. */
  private nullForeignContactId<T extends { contactId: string | null; contact?: unknown }>(
    project: T,
  ): T {
    return project.contact === null && project.contactId !== null
      ? { ...project, contactId: null }
      : project;
  }

  /**
   * Validate + normalize a project's `customFields` against the workspace's
   * PROJECT field definitions (inside the active workspace tx so RLS scopes the
   * definition reads), then merge the normalized values into
   * `metadata.customFields`, preserving any other metadata keys. Returns the
   * metadata object to persist, or `undefined`/passthrough when there is nothing
   * to change (so callers can omit it from the Prisma `data`).
   *
   * Mirrors the tasks-side resolveMetadataWithCustomFields exactly (same shared
   * CUSTOM_FIELDS_SERVICE token): throws a BadRequestException when
   * `customFields` is supplied but no CustomFieldsService is wired, so a value
   * can't silently bypass validation.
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
      'PROJECT',
      customFields,
    );

    const base = incomingMetadata && typeof incomingMetadata === 'object' ? incomingMetadata : {};
    return { ...base, customFields: normalized };
  }

  // Internal callers can supply wider objects without passing through the HTTP pipe.
  private checkProjectFields(user: User, input: CreateProjectDto | UpdateProjectDto): void {
    if (hasProjectBillingFields(input) && !isEffectiveManagerOrAdmin(user)) {
      throw new ForbiddenException('Only ADMIN or MANAGER can edit project billing');
    }
    const fields = ['amountPaid', 'paymentStatus', 'paymentDueDate', 'paymentReceivedDate'];
    if (fields.some((field) => input[field] !== undefined)) {
      throw new BadRequestException('Use the project billing endpoint for payment fields');
    }
  }

  /**
   * Coerce ISO date *strings* (e.g. "2026-06-01" from an <input type="date">)
   * into Date objects before they reach Prisma. The DTOs validate these with
   * @IsDateString(), which accepts date-only strings, but Prisma's DateTime
   * columns reject a string without a time component and throw a 500. Convert
   * any present date field to a real Date so every write path is safe.
   */
  private coerceDateFields<T extends Record<string, any>>(data: T): T {
    const dateFields = ['dueDate', 'billingDate', 'paymentDueDate', 'paymentReceivedDate'] as const;
    for (const field of dateFields) {
      const value = data[field];
      if (typeof value === 'string' && value.length > 0) {
        try {
          (data as Record<string, any>)[field] = coerceDateOnly(value);
        } catch (error) {
          if (error instanceof RangeError) throw new BadRequestException(`Invalid ${field}`);
          throw error;
        }
      }
    }
    return data;
  }

  /**
   * AUD-PO-3: a NEW project assignee must be an ACTIVE member of this
   * workspace (see assertAssigneeInWorkspace). `current` is the stored
   * assignee on an update: re-sending it, or clearing it, is not checked.
   */
  private async assertAssignee(
    tx: WorkspaceTxClient,
    workspaceId: string,
    assignedToId: string | null | undefined,
    current?: string | null,
  ): Promise<void> {
    if (assignedToId === undefined || assignedToId === null || assignedToId === current) return;
    await assertAssigneeInWorkspace(
      tx,
      workspaceId,
      assignedToId,
      assigneeCheckEnforced(this.workspaceContext),
    );
  }

  /**
   * PO-IDOR-B: a body contactId must name a contact of THIS workspace
   * (tasks.service.ts pattern). Missing and foreign both 404; nothing is
   * written.
   */
  private async assertContactInWorkspace(
    tx: WorkspaceTxClient,
    workspaceId: string,
    contactId: string | null | undefined,
  ): Promise<void> {
    if (contactId === undefined || contactId === null) return;
    const target = await tx.contact.findFirst({
      where: { id: contactId, workspaceId },
      select: { id: true },
    });
    if (!target) {
      throw new NotFoundException(`Contact with ID ${contactId} not found`);
    }
  }

  /**
   * Create a project for the acting user's active workspace. Opens the
   * workspace RLS transaction and delegates to {@link createInTx}, which runs
   * the project-number count + create together inside that single tx.
   */
  async create(
    workspaceId: string,
    user: User,
    createProjectDto: CreateProjectDto,
  ): Promise<Project> {
    const project = await this.workspaceContext.runForUser(
      user,
      (tx) => this.createInTx(tx, workspaceId, user, createProjectDto),
      workspaceId,
    );

    // Domain event AFTER the tx commits (mirrors tasks.addComment): a listener
    // that re-queries sees a committed row, and a slow/failing automations or
    // webhooks listener can never hold or roll back the create. We do NOT
    // implement those engines here.
    this.eventEmitter.emit(PROJECT_CREATED_EVENT, {
      workspaceId,
      projectId: project.id,
      actorId: user.id,
      project,
    } satisfies ProjectCreatedEvent);

    return project;
  }

  /**
   * Create a project inside an EXISTING workspace tx. Shared by {@link create}
   * and by other modules (e.g. triage's createProjectFromUnassigned) that
   * already hold a workspace-scoped transaction — calling this instead of
   * `create()` keeps the work in ONE runForUser (one membership authorization,
   * one GUC scope) and avoids a nested transaction.
   *
   * The project-number count runs in the SAME `tx` as the insert so the
   * sequence is computed against the workspace-scoped row set (under live RLS)
   * and is consistent with the row being created. The CREATE audit row is
   * written on this same `tx`: it references the new project id, which a
   * second connection cannot see until commit.
   */
  async createInTx(
    tx: WorkspaceTxClient,
    workspaceId: string,
    user: User,
    createProjectDto: CreateProjectDto,
  ): Promise<Project> {
    this.checkProjectFields(user, createProjectDto);
    const projectNumber = await this.generateProjectNumber(tx);

    // Extract the non-column DTO fields. `projectType` and `customFields` are
    // NOT Prisma columns — they live inside metadata. `recurrenceRule` IS a
    // column and flows through projectDataFields unchanged.
    const { projectType, customFields, ...projectDataFields } = createProjectDto;

    // Prepare metadata: fold in projectType, then validate + merge custom-field
    // values (in-tx, so the validator's field-def reads are tenant-scoped).
    const metadataWithType = projectType
      ? { ...createProjectDto.metadata, projectType }
      : createProjectDto.metadata;
    const metadata = await this.resolveMetadataWithCustomFields(
      tx,
      workspaceId,
      metadataWithType,
      customFields,
    );

    await this.assertAssignee(tx, workspaceId, createProjectDto.assignedToId);
    await this.assertContactInWorkspace(tx, workspaceId, createProjectDto.contactId);

    const projectData = await tx.project.create({
      data: {
        ...this.coerceDateFields(projectDataFields),
        metadata,
        projectNumber,
        workspaceId,
        createdById: user.id,
      },
      include: {
        contact: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
            company: true,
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

    // Same transaction as the insert. log() otherwise opens a second
    // connection; the new project is not committed yet, and
    // audit_logs_projectId_fkey cannot see it.
    await this.auditService.log(
      {
        workspaceId,
        userId: user.id,
        projectId: projectData.id,
        action: 'CREATE',
        resource: 'Project',
        resourceId: projectData.id,
        details: { projectNumber: projectData.projectNumber },
      },
      tx,
    );

    this.logger.log(
      `Project created: ${projectData.projectNumber} by user ${user.id} ws=${workspaceId}`,
    );
    return projectData;
  }

  /**
   * Clone a visible project into its source workspace or an explicitly
   * authorized target workspace. Source reads and target writes intentionally
   * use separate workspace transactions: a cross-workspace clone must never
   * carry a source RLS GUC into the target write.
   *
   * `sourceWorkspaceId` is supplied by REST/MCP when the request explicitly
   * addressed a workspace. Direct callers may omit it and let the workspace
   * context resolve the user's active workspace.
   */
  async clone(
    user: User,
    sourceProjectId: string,
    options: CloneProjectOptions = {},
    sourceWorkspaceId?: string,
  ): Promise<CloneProjectResult> {
    if (!sourceProjectId?.trim()) {
      throw new BadRequestException('sourceProjectId is required');
    }
    if (user.role === UserRole.CLIENT) {
      throw new ForbiddenException('Read-only role — clients cannot clone projects.');
    }

    const sourceWorkspace = await this.resolveCloneSourceWorkspace(user, sourceWorkspaceId);
    const targetWorkspace = options.targetWorkspaceId?.trim() || sourceWorkspace;
    const guestFence = await this.assertCanReadCloneSource(user, sourceWorkspace);
    const visibility = await this.buildCloneVisibilityWhere(user, sourceWorkspace);
    const includeTasks = options.includeTasks !== false;

    const source = await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const project = await tx.project.findFirst({
          where: {
            AND: [
              { id: sourceProjectId, workspaceId: sourceWorkspace },
              visibility,
              ...(guestFence ? [guestFence] : []),
            ],
          },
        });
        if (!project) {
          throw new NotFoundException(`Project with ID ${sourceProjectId} not found`);
        }

        if (!includeTasks) {
          return { project, tasks: [], dependencies: [] };
        }

        const allTasks = await tx.task.findMany({
          where: { projectId: project.id, workspaceId: sourceWorkspace },
          orderBy: { createdAt: 'asc' },
        });
        // A recurrence instance is a materialized copy, not part of the
        // template tree. Clone the template and ordinary tasks only; the
        // copied recurrenceRule will materialize future instances normally.
        const tasks = allTasks.filter((task: any) => task.recurrenceParentId == null);
        const allTaskIds = allTasks.map((task: any) => task.id);
        const dependencies =
          allTaskIds.length > 0 && tx.taskDependency?.findMany
            ? await tx.taskDependency.findMany({
                where: {
                  OR: [{ predecessorId: { in: allTaskIds } }, { successorId: { in: allTaskIds } }],
                },
              })
            : [];
        return { project, tasks: parentFirstTasks(tasks), dependencies };
      },
      sourceWorkspace,
    );

    if (targetWorkspace !== sourceWorkspace) {
      const context = this.workspaceContext as WorkspaceContextService & {
        assertCanWrite?: (actingUser: User, workspaceId: string) => Promise<void>;
      };
      if (typeof context.assertCanWrite === 'function') {
        await context.assertCanWrite(user, targetWorkspace);
      } else if (this.membership) {
        await this.membership.assertCanWrite(user, targetWorkspace);
      }
    }

    const clonedAt = new Date().toISOString();
    const targetResult = await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const skipped = { dependencies: 0, assignees: 0, customFields: 0 };
        const allAssigneeIds = [
          source.project.assignedToId,
          ...source.tasks.map((task: any) => task.assignedToId),
        ].filter((id): id is string => Boolean(id));
        const allowedAssigneeIds = await this.loadTargetAssigneeIds(
          tx,
          targetWorkspace,
          allAssigneeIds,
        );
        const customFieldKeys =
          targetWorkspace !== sourceWorkspace
            ? await this.loadTargetCustomFieldKeys(tx, targetWorkspace)
            : undefined;

        const projectAssignedToId = source.project.assignedToId;
        if (projectAssignedToId && !allowedAssigneeIds.has(projectAssignedToId)) {
          skipped.assignees += 1;
        }

        const projectFields = await projectTemplateFields(tx, targetWorkspace, source.project);
        projectFields.title = options.title?.trim() || `${source.project.title} (copy)`;
        projectFields.assignedToId = projectAssignedToId
          ? allowedAssigneeIds.has(projectAssignedToId)
            ? projectAssignedToId
            : null
          : null;

        const projectMetadataSkipped = { value: 0 };
        const projectMetadata = copyMetadataWithCustomFieldFilter(
          source.project.metadata,
          customFieldKeys?.PROJECT,
          projectMetadataSkipped,
        );
        if (projectMetadataSkipped.value) skipped.customFields += projectMetadataSkipped.value;
        const metadataBase = isJsonObject(projectMetadata) ? projectMetadata : {};
        metadataBase.clonedFrom = {
          projectId: source.project.id,
          workspaceId: sourceWorkspace,
          clonedAt,
          byUserId: user.id,
        };

        const projectNumber = await this.generateProjectNumber(tx);
        const dueDateMode = options.dueDateMode ?? 'shift';
        const targetStart = this.parseCloneStartDate(options.startDate);
        const sourceAnchor = this.cloneDateAnchor(source.project, source.tasks);
        const shiftMs =
          dueDateMode === 'shift' && targetStart && sourceAnchor
            ? targetStart.getTime() - sourceAnchor.getTime()
            : 0;

        const project = await tx.project.create({
          data: {
            ...projectFields,
            workspaceId: targetWorkspace,
            projectNumber,
            createdById: user.id,
            status: ProjectStatus.NEW,
            completedAt: null,
            dueDate: dateForClone(source.project.dueDate, dueDateMode, shiftMs),
            recurrenceRule: null,
            recurrenceParentId: null,
            metadata: metadataBase,
          } as Prisma.ProjectUncheckedCreateInput,
          include: {
            contact: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
                phone: true,
                company: true,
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

        await this.auditService.log(
          {
            workspaceId: targetWorkspace,
            userId: user.id,
            projectId: project.id,
            action: 'CREATE',
            resource: 'Project',
            resourceId: project.id,
            details: {
              projectNumber: project.projectNumber,
              clonedFrom: { projectId: source.project.id, workspaceId: sourceWorkspace },
            },
          },
          tx,
        );

        const taskIdMap = new Map<string, string>();
        let taskCount = 0;
        for (const task of source.tasks as any[]) {
          if (task.assignedToId && !allowedAssigneeIds.has(task.assignedToId)) {
            skipped.assignees += 1;
          }
          const taskMetadataSkipped = { value: 0 };
          const taskMetadata = copyMetadataWithCustomFieldFilter(
            task.metadata,
            customFieldKeys?.TASK,
            taskMetadataSkipped,
          );
          skipped.customFields += taskMetadataSkipped.value;

          const createdTask = await tx.task.create({
            data: {
              workspaceId: targetWorkspace,
              projectId: project.id,
              title: task.title,
              description: task.description,
              type: task.type,
              status: options.resetStatus === false ? task.status : TaskStatus.PENDING,
              priority: task.priority,
              dueDate: dateForClone(task.dueDate, dueDateMode, shiftMs),
              completedAt:
                options.resetStatus === false && task.status === TaskStatus.COMPLETED
                  ? (task.completedAt ?? new Date())
                  : null,
              createdById: user.id,
              assignedToId:
                task.assignedToId && allowedAssigneeIds.has(task.assignedToId)
                  ? task.assignedToId
                  : null,
              parentTaskId: task.parentTaskId ? (taskIdMap.get(task.parentTaskId) ?? null) : null,
              recurrenceRule: task.recurrenceRule ?? null,
              recurrenceParentId: null,
              estimatedHours: task.estimatedHours,
              metadata: taskMetadata,
              billable: task.billable ?? null,
              billRate: task.billRate,
              fixedAmount: task.fixedAmount,
              invoicedAt: null,
              invoiceExternalRef: null,
            },
          });
          taskIdMap.set(task.id, createdTask.id);
          taskCount += 1;
        }

        let dependencyCount = 0;
        for (const dependency of source.dependencies as any[]) {
          const predecessorId = taskIdMap.get(dependency.predecessorId);
          const successorId = taskIdMap.get(dependency.successorId);
          if (!predecessorId || !successorId) {
            skipped.dependencies += 1;
            continue;
          }
          await tx.taskDependency.create({
            data: {
              workspaceId: targetWorkspace,
              predecessorId,
              successorId,
              type: dependency.type,
              createdById: user.id,
            },
          });
          dependencyCount += 1;
        }

        return { project, taskCount, dependencyCount, skipped };
      },
      targetWorkspace,
    );

    // Project creation events are emitted only after the target transaction
    // commits. Tasks are inserted directly above, intentionally bypassing the
    // per-task `task.created` / `task.assigned` event path and its notification
    // fan-out for a clone of a large roadmap.
    this.eventEmitter.emit(PROJECT_CREATED_EVENT, {
      workspaceId: targetWorkspace,
      projectId: targetResult.project.id,
      actorId: user.id,
      project: targetResult.project,
    } satisfies ProjectCreatedEvent);

    return targetResult;
  }

  private async resolveCloneSourceWorkspace(user: User, requested?: string): Promise<string> {
    if (requested?.trim()) return requested.trim();
    const context = this.workspaceContext as WorkspaceContextService & {
      resolveAuthorized?: (actingUser: User, workspaceId?: string) => Promise<string>;
      resolve?: (actingUser: User) => string;
    };
    if (typeof context.resolveAuthorized === 'function') {
      return context.resolveAuthorized(user);
    }
    if (typeof context.resolve === 'function') return context.resolve(user);
    throw new BadRequestException('A source workspace is required to clone a project');
  }

  /**
   * F87 (defence in depth): clone() itself decides whether the caller may
   * READ from the source workspace; it does not lean on the HTTP guard or on
   * RLS, both of which are inert with tenancy off.
   *
   *  - An ACTIVE membership of the source workspace passes. A GUEST is
   *    returned their `project_members` fence, which the source read ANDs in.
   *  - No membership, tenancy ON: 403.
   *  - No membership, tenancy OFF: only the workspace the context resolves
   *    for this user WITHOUT a request override (token claim, else the
   *    configured default) may be the source. A caller-chosen workspace id
   *    is refused, where before the id alone selected the tenant filter.
   *
   * Fails closed: a lookup error propagates and the clone does not run.
   */
  private async assertCanReadCloneSource(
    user: User,
    sourceWorkspace: string,
  ): Promise<Prisma.ProjectWhereInput | null> {
    // Minimal unit doubles construct the service without MembershipService.
    if (!this.membership) return null;
    const refuse = () => new ForbiddenException('Not a member of the requested workspace.');
    const role = await this.membership.getActiveMembershipRole(user, sourceWorkspace);
    if (role) {
      return guestProjectFence(await this.projectCaller(user, sourceWorkspace));
    }
    if (this.membership.isTenancyEnabled()) throw refuse();
    const own = await this.workspaceContext.resolveAuthorized(user);
    if (own !== sourceWorkspace) throw refuse();
    return null;
  }

  private async buildCloneVisibilityWhere(
    user: User,
    workspaceId: string,
  ): Promise<Prisma.ProjectWhereInput> {
    if (isEffectiveManagerOrAdmin(user)) return {};
    if (
      user.role === UserRole.STAFF &&
      !(await this.membership?.hasManagementRole(user, workspaceId))
    ) {
      return { OR: [{ assignedToId: user.id }, { createdById: user.id }] };
    }
    return {
      OR: [{ createdById: user.id }, { contactId: user.id }, { contact: { userId: user.id } }],
    };
  }

  private parseCloneStartDate(value?: string): Date | null {
    if (!value) return null;
    try {
      return coerceDateOnly(value);
    } catch {
      throw new BadRequestException('startDate must be a valid ISO date');
    }
  }

  private cloneDateAnchor(project: Project, tasks: any[]): Date | null {
    const taskDates = tasks
      .map((task) => asCloneDate(task.dueDate))
      .filter((date): date is Date => date !== null)
      .sort((a, b) => a.getTime() - b.getTime());
    return taskDates[0] ?? asCloneDate(project.dueDate) ?? asCloneDate(project.createdAt);
  }

  private async loadTargetCustomFieldKeys(
    tx: WorkspaceTxClient,
    workspaceId: string,
  ): Promise<{ TASK: Set<string>; PROJECT: Set<string> }> {
    if (!tx.customFieldDefinition?.findMany) {
      return { TASK: new Set(), PROJECT: new Set() };
    }
    const definitions = await tx.customFieldDefinition.findMany({
      where: {
        workspaceId,
        entity: { in: [CustomFieldEntity.TASK, CustomFieldEntity.PROJECT] },
      },
      select: { entity: true, key: true },
    });
    return {
      TASK: new Set(
        definitions
          .filter((definition: any) => definition.entity === CustomFieldEntity.TASK)
          .map((definition: any) => definition.key),
      ),
      PROJECT: new Set(
        definitions
          .filter((definition: any) => definition.entity === CustomFieldEntity.PROJECT)
          .map((definition: any) => definition.key),
      ),
    };
  }

  private async loadTargetAssigneeIds(
    tx: WorkspaceTxClient,
    workspaceId: string,
    ids: string[],
  ): Promise<Set<string>> {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) return new Set();

    const memberships = tx.membership?.findMany
      ? await tx.membership.findMany({
          where: { workspaceId, status: MembershipStatus.ACTIVE },
          select: { userKey: true },
        })
      : [];

    // With tenancy disabled, memberships are not the authority and legacy
    // single-workspace users remain valid assignees. In a live tenant, an
    // empty result correctly means none of these users may be carried over.
    if (memberships.length === 0 && !this.membership?.isTenancyEnabled?.()) {
      return new Set(uniqueIds);
    }

    const users = tx.user?.findMany
      ? await tx.user.findMany({
          where: { id: { in: uniqueIds } },
          select: { id: true, keycloakId: true },
        })
      : [];
    const keysById = new Map(
      users.map((candidate: any) => [candidate.id, candidate.keycloakId ?? candidate.id]),
    );
    const allowedKeys = new Set(memberships.map((membership: any) => membership.userKey));
    return new Set(
      uniqueIds.filter((id) => allowedKeys.has(keysById.get(id) ?? id) || allowedKeys.has(id)),
    );
  }

  /**
   * List projects for the active workspace (paginated). Each returned project is
   * enriched with `taskStats: { total, completed }` so the master-schedule UI can
   * show progress without N+1 fetches. `category` and `tags` are scalar fields on
   * Project and are returned automatically (the query uses `include`, not an
   * explicit `select`, so all scalars come back).
   *
   * Task counts are gathered with a SINGLE `task.groupBy` over the page's project
   * ids (run on the same workspace `tx` so RLS holds), then folded into a Map and
   * attached — no per-project query.
   */
  async findAll(
    workspaceId: string,
    user: User,
    params?: {
      skip?: number;
      take?: number;
      where?: Prisma.ProjectWhereInput;
      orderBy?: Prisma.ProjectOrderByWithRelationInput;
    },
  ): Promise<{ projects: ProjectWithTaskStats[]; total: number }> {
    const { skip, take, orderBy } = params || {};
    const where = await this.listWhere(workspaceId, user, params?.where);

    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        // B3 tenancy: a client (organization) filter must name an organization
        // of the ACTIVE workspace; a foreign id 404s before any row is read.
        await assertOrganizationInWorkspace(
          tx,
          workspaceId,
          params?.where?.organizationId as string | undefined,
        );
        const [projects, total] = await Promise.all([
          tx.project.findMany({
            skip,
            take,
            where,
            orderBy,
            include: {
              contact: {
                where: { workspaceId },
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true,
                  phone: true,
                  company: true,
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
                  documents: { where: { workspaceId } } as any,
                  comments: { where: { workspaceId } } as any,
                },
              },
            },
          }),
          tx.project.count({ where }),
        ]);

        const [statsByProject, loggedSecondsByProject] = await Promise.all([
          this.buildTaskStats(tx, workspaceId, projects),
          this.buildLoggedSeconds(tx, projects),
        ]);

        const enriched: ProjectWithTaskStats[] = projects.map((project) => ({
          ...project,
          taskStats: statsByProject.get(project.id) ?? { total: 0, completed: 0 },
          budgetSummary: this.toBudgetSummary(project, loggedSecondsByProject.get(project.id) ?? 0),
        }));

        // CLIENT-role mask on the LIST surface (same serializer as get_project):
        // strips the commercial columns, the quote foreign ids, and the
        // `budgetSummary` rollup. Staff/admin rows pass through untouched.
        return {
          projects: enriched.map((p) => withProjectQuote(this.nullForeignContactId(p), user)),
          total,
        };
      },
      workspaceId,
    );
  }

  /**
   * Aggregate task counts for a page of projects with a SINGLE grouped query
   * (no N+1). Runs on the passed workspace `tx` so it stays inside the same RLS
   * GUC scope as the projects fetch. Returns a Map keyed by projectId; projects
   * with no tasks are simply absent (callers default to {total:0, completed:0}).
   */
  private async buildTaskStats(
    tx: WorkspaceTxClient,
    workspaceId: string,
    projects: { id: string }[],
  ): Promise<Map<string, TaskStats>> {
    const statsByProject = new Map<string, TaskStats>();
    if (projects.length === 0) {
      return statsByProject;
    }

    const projectIds = projects.map((p) => p.id);
    const grouped = await tx.task.groupBy({
      by: ['projectId', 'status'],
      where: { AND: [{ projectId: { in: projectIds } }, { workspaceId }] },
      _count: { _all: true },
    });

    for (const row of grouped) {
      const count = row._count._all;
      const current = statsByProject.get(row.projectId) ?? {
        total: 0,
        completed: 0,
      };
      current.total += count;
      if (row.status === TaskStatus.COMPLETED) {
        current.completed += count;
      }
      statsByProject.set(row.projectId, current);
    }

    return statsByProject;
  }

  /**
   * Sum logged seconds for a page of projects with a SINGLE grouped query (no
   * N+1), mirroring {@link buildTaskStats}. Uses the billable seconds after
   * rounding when present, else the raw duration — the same convention the
   * billing rollup and reports use (`roundingAppliedSeconds ?? durationSeconds`).
   * Runs on the passed workspace `tx` so it stays in the same RLS GUC scope.
   * Returns a Map keyed by projectId; projects with no entries are absent
   * (callers default to 0).
   */
  private async buildLoggedSeconds(
    tx: WorkspaceTxClient,
    projects: { id: string }[],
  ): Promise<Map<string, number>> {
    const byProject = new Map<string, number>();
    if (projects.length === 0) {
      return byProject;
    }

    const projectIds = projects.map((p) => p.id);
    const grouped = await tx.timeEntry.groupBy({
      by: ['projectId'],
      where: { projectId: { in: projectIds } },
      _sum: { durationSeconds: true, roundingAppliedSeconds: true },
    });

    for (const row of grouped) {
      const seconds = row._sum.roundingAppliedSeconds ?? row._sum.durationSeconds ?? 0;
      byProject.set(row.projectId, seconds);
    }
    return byProject;
  }

  /** Fold a project's budget fields + logged seconds into the list summary. */
  private toBudgetSummary(
    project: { budgetHours: Decimal | null; budgetAmount: Decimal | null },
    loggedSeconds: number,
  ): ProjectBudgetSummary {
    const budgetHours = decToNum(project.budgetHours);
    const loggedHours = secondsToHours(loggedSeconds);
    return {
      budgetHours,
      budgetAmount: project.budgetAmount !== null ? project.budgetAmount.toString() : null,
      loggedHours,
      pctHours: pct(loggedHours, budgetHours),
    };
  }

  /**
   * Budget burn-down for a single project: hours logged vs. the project's hour
   * budget, and accrued billable value vs. the amount budget. The billable value
   * REUSES the billing pipeline output stored on each time entry
   * (`billableAmount`, computed at write time by EntryFinancialsService via the
   * rate resolver + rounding) — this method never re-resolves rates or re-rounds.
   *
   * SUITE TENANCY: runs inside the workspace RLS tx; the project read and the
   * time-entry aggregates share one GUC scope. A project from another workspace
   * 404s (fail-closed) rather than leaking.
   */
  async getBudget(workspaceId: string, user: User, projectId: string): Promise<ProjectBudget> {
    const guestFence = guestProjectFence(await this.projectCaller(user, workspaceId));
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        // No project filter for members here today (any staff member of the
        // workspace reads any project's budget), so only the guest fence is
        // added: applying the full rule would narrow a plain member.
        const project = await tx.project.findFirst({
          where: guestFence ? { AND: [{ id: projectId }, guestFence] } : { id: projectId },
          select: { id: true, budgetHours: true, budgetAmount: true },
        });
        if (!project) {
          throw new NotFoundException(`Project with ID ${projectId} not found`);
        }

        // One aggregate for all logged hours, one for billable hours + accrued
        // billable value (the stored, already-rated/rounded amount).
        const [allAgg, billableAgg] = await Promise.all([
          tx.timeEntry.aggregate({
            where: { projectId },
            _sum: { durationSeconds: true, roundingAppliedSeconds: true },
          }),
          tx.timeEntry.aggregate({
            where: { projectId, billable: true },
            _sum: {
              durationSeconds: true,
              roundingAppliedSeconds: true,
              billableAmount: true,
            },
          }),
        ]);

        const budgetHours = decToNum(project.budgetHours);
        const budgetAmount = decToNum(project.budgetAmount);

        const loggedHours = secondsToHours(
          allAgg._sum.roundingAppliedSeconds ?? allAgg._sum.durationSeconds ?? 0,
        );
        const billableHours = secondsToHours(
          billableAgg._sum.roundingAppliedSeconds ?? billableAgg._sum.durationSeconds ?? 0,
        );
        // Accrued billable value (WIP + already billed). Decimal money formatted
        // to 2dp; null sum (no priced entries) is $0.00.
        const billedDecimal = new Decimal(billableAgg._sum.billableAmount ?? 0).toDecimalPlaces(
          2,
          Decimal.ROUND_HALF_UP,
        );
        const billedAmountNum = billedDecimal.toNumber();

        const pctHours = pct(loggedHours, budgetHours);
        const pctAmount = pct(billedAmountNum, budgetAmount);

        return {
          budgetHours,
          budgetAmount: project.budgetAmount !== null ? project.budgetAmount.toString() : null,
          loggedHours,
          billableHours,
          billedAmount: billedDecimal.toString(),
          pctHours,
          pctAmount,
          overBudgetHours: pctHours !== null && pctHours > 1,
          overBudgetAmount: pctAmount !== null && pctAmount > 1,
        };
      },
      workspaceId,
    );
  }

  async findOne(workspaceId: string, user: User, id: string): Promise<Project> {
    // Same visibility rule as the lists: a project the caller may not read is
    // reported as not found, so an id cannot be used to probe for existence.
    const visibility = projectReadWhere(await this.projectCaller(user, workspaceId));
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const projectData = await tx.project.findFirst({
          where: { AND: [{ id }, visibility] },
          include: {
            contact: {
              where: { workspaceId },
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
                phone: true,
                company: true,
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
            documents: {
              where: { workspaceId },
              orderBy: { uploadedAt: 'desc' },
              take: 10,
            },
            comments: {
              where: { workspaceId },
              orderBy: { createdAt: 'desc' },
              take: 10,
              include: {
                author: {
                  select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    email: true,
                  },
                },
              },
            },
            _count: {
              select: {
                documents: { where: { workspaceId } } as any,
                comments: { where: { workspaceId } } as any,
              },
            },
          },
        });

        if (!projectData) {
          throw new NotFoundException(`Project with ID ${id} not found`);
        }

        return withProjectQuote(this.nullForeignContactId(projectData), user);
      },
      workspaceId,
    );
  }

  async findByProjectNumber(
    workspaceId: string,
    user: User,
    projectNumber: string,
  ): Promise<Project> {
    // projectNumber is unique PER WORKSPACE (@@unique([workspaceId,
    // projectNumber])), not globally, so it is no longer a findUnique key.
    // Running inside runForUser pins the workspace RLS GUC, so once tenancy is
    // live this findFirst is fenced to the active workspace; in Phase 1's
    // single bootstrap workspace it returns the same row. Scoped per R1.
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const projectData = await tx.project.findFirst({
          where: { projectNumber },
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
          },
        });

        if (!projectData) {
          throw new NotFoundException(`Project ${projectNumber} not found`);
        }

        return projectData;
      },
      workspaceId,
    );
  }

  async update(
    workspaceId: string,
    user: User,
    id: string,
    updateProjectDto: UpdateProjectDto,
  ): Promise<Project> {
    this.checkProjectFields(user, updateProjectDto);
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        // Extract the non-column fields. projectType + customFields live in
        // metadata; recurrenceRule is a real column carried by projectDataFields.
        const { projectType, customFields, ...projectDataFields } = updateProjectDto;

        // Fold projectType into the DTO's metadata, then validate + merge any
        // custom-field values (in-tx; throws if values were sent but no
        // CustomFieldsService is wired). Mirrors the tasks update path.
        const metadataWithType =
          projectType !== undefined
            ? { ...updateProjectDto.metadata, projectType }
            : updateProjectDto.metadata;
        const metadata = await this.resolveMetadataWithCustomFields(
          tx,
          workspaceId,
          metadataWithType,
          customFields,
        );

        if (projectDataFields.flatFeeAmount !== undefined) {
          const existing = await tx.project.findUnique({
            where: { id },
            select: { flatFeeAmount: true, flatFeeInvoicedAt: true },
          });
          if (existing?.flatFeeInvoicedAt) {
            const next =
              projectDataFields.flatFeeAmount == null
                ? null
                : new Decimal(projectDataFields.flatFeeAmount).toFixed(2);
            const previous =
              existing.flatFeeAmount == null
                ? null
                : new Decimal(existing.flatFeeAmount).toFixed(2);
            if (next !== previous) {
              throw new BadRequestException(
                'This project flat fee was already invoiced and cannot be changed',
              );
            }
          }
        }

        if (projectDataFields.assignedToId != null) {
          const stored = await tx.project.findUnique({
            where: { id },
            select: { assignedToId: true },
          });
          await this.assertAssignee(
            tx,
            workspaceId,
            projectDataFields.assignedToId,
            stored?.assignedToId,
          );
        }

        await this.assertContactInWorkspace(tx, workspaceId, projectDataFields.contactId);
        await this.validateAmounts(tx, id, workspaceId, projectDataFields);

        const projectData = await tx.project.update({
          where: { id },
          data: {
            ...this.coerceDateFields(projectDataFields),
            ...(metadata !== undefined && { metadata }),
          },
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
          },
        });

        await this.auditService.log(
          {
            workspaceId,
            userId: user.id,
            projectId: id,
            action: 'UPDATE',
            resource: 'Project',
            resourceId: id,
            details: updateProjectDto,
          },
          tx,
        );

        this.logger.log(
          `Project updated: ${projectData.projectNumber} by user ${user.id} ws=${workspaceId}`,
        );
        return projectData;
      },
      workspaceId,
    );
  }

  private async validateAmounts(
    tx: WorkspaceTxClient,
    id: string,
    workspaceId: string,
    patch: { amountPaid?: number | null; billingAmount?: number | null },
  ) {
    const result = await checkProjectAmounts(tx, id, workspaceId, patch);
    if (result === 'missing') throw new NotFoundException('Project not found');
    if (result === 'invalid') {
      throw new BadRequestException('Invalid payment amount or amount exceeds the invoice total');
    }
  }

  async auditBillingChange(
    tx: WorkspaceTxClient,
    workspaceId: string,
    userId: string,
    projectId: string,
    details: Prisma.ProjectUpdateInput,
    action: 'CREATE' | 'UPDATE' = 'UPDATE',
  ) {
    await this.auditService.log(
      {
        workspaceId,
        userId,
        projectId,
        action,
        resource: 'Project',
        resourceId: projectId,
        details,
      },
      tx,
    );
  }

  async updateBilling(workspaceId: string, user: User, id: string, dto: UpdateProjectBillingDto) {
    if (!isEffectiveManagerOrAdmin(user)) {
      throw new ForbiddenException('Only ADMIN or MANAGER can update project payments');
    }
    const { amountPaid, paymentStatus, paymentDueDate, paymentReceivedDate } = dto;
    if (
      [amountPaid, paymentStatus, paymentDueDate, paymentReceivedDate].every(
        (value) => value === undefined,
      )
    ) {
      throw new BadRequestException('Supply at least one payment field');
    }
    const data = this.coerceDateFields({
      amountPaid,
      paymentStatus,
      paymentDueDate,
      paymentReceivedDate,
    });
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        await this.validateAmounts(tx, id, workspaceId, { amountPaid });
        const result = await tx.project
          .update({
            where: { id, workspaceId },
            data,
            select: {
              id: true,
              amountPaid: true,
              paymentStatus: true,
              paymentDueDate: true,
              paymentReceivedDate: true,
            },
          })
          .catch((error: unknown) => {
            if (error && typeof error === 'object' && 'code' in error && error.code === 'P2025') {
              throw new NotFoundException('Project not found');
            }
            throw error;
          });
        await this.auditBillingChange(tx, workspaceId, user.id, id, data);
        return result;
      },
      workspaceId,
    );
  }

  async updateStatus(
    workspaceId: string,
    user: User,
    id: string,
    status: ProjectStatus,
  ): Promise<Project> {
    const { project, fromStatus } = await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        // Read the CURRENT status first so we know the real transition (the
        // updated row would only ever show the new status). 404s a project
        // outside the workspace (fail-closed under RLS).
        const existing = await tx.project.findUnique({
          where: { id },
          select: { status: true },
        });
        if (!existing) {
          throw new NotFoundException(`Project with ID ${id} not found`);
        }
        const previousStatus = existing.status;

        const updateData: any = { status };

        if (status === ProjectStatus.COMPLETED) {
          updateData.completedAt = new Date();
        }

        const projectData = await tx.project.update({
          where: { id },
          data: updateData,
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
          },
        });

        await this.auditService.log(
          {
            workspaceId,
            userId: user.id,
            projectId: id,
            action: 'UPDATE',
            resource: 'Project',
            resourceId: id,
            details: { status, previousStatus },
          },
          tx,
        );

        this.logger.log(
          `Project status updated: ${projectData.projectNumber} ${previousStatus} -> ${status} ws=${workspaceId}`,
        );
        return { project: projectData, fromStatus: previousStatus };
      },
      workspaceId,
    );

    // Domain event AFTER commit, only when the status actually changed, for the
    // automations + webhooks engines (not implemented here).
    if (fromStatus !== status) {
      this.eventEmitter.emit(PROJECT_STATUS_CHANGED_EVENT, {
        workspaceId,
        projectId: id,
        fromStatus,
        toStatus: status,
        actorId: user.id,
        project,
      } satisfies ProjectStatusChangedEvent);
    }

    return project;
  }

  async assignProject(
    workspaceId: string,
    user: User,
    id: string,
    assignProjectDto: AssignProjectDto,
  ): Promise<Project> {
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        if (assignProjectDto.assignedToId != null) {
          const stored = await tx.project.findUnique({
            where: { id },
            select: { assignedToId: true },
          });
          await this.assertAssignee(
            tx,
            workspaceId,
            assignProjectDto.assignedToId,
            stored?.assignedToId,
          );
        }
        const projectData = await tx.project.update({
          where: { id },
          data: {
            assignedToId: assignProjectDto.assignedToId,
          },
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
          },
        });

        await this.auditService.log(
          {
            workspaceId,
            userId: user.id,
            projectId: id,
            action: 'UPDATE',
            resource: 'Project',
            resourceId: id,
            details: { assignedTo: assignProjectDto.assignedToId },
          },
          tx,
        );

        this.logger.log(
          `Project assigned: ${projectData.projectNumber} to user ${assignProjectDto.assignedToId} ws=${workspaceId}`,
        );
        return projectData;
      },
      workspaceId,
    );
  }

  /**
   * Delete a project. The DELETE audit is written BEFORE the delete, on the
   * SAME workspace tx: after the row is gone the audit_logs projectId FK no
   * longer holds, and on a second pooled connection (the tx-less AuditService
   * path) the FK check would wait on the delete's own row lock until the 5 s
   * transaction timeout, so DELETE /projects/:id 500s under the app role.
   * Pre-delete, the row is still visible, so the FK holds and no lock is
   * waited on; the delete's ON DELETE SET NULL then nulls the reference.
   * Fetch the project first (404 if absent) for the audit's projectNumber.
   */
  async remove(workspaceId: string, user: User, id: string): Promise<Project> {
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const project = await tx.project.findUnique({
          where: { id },
          select: { id: true, projectNumber: true },
        });
        if (!project) {
          throw new NotFoundException(`Project with ID ${id} not found`);
        }

        await this.auditService.log(
          {
            workspaceId,
            userId: user.id,
            projectId: id,
            action: 'DELETE',
            resource: 'Project',
            resourceId: id,
            details: { projectNumber: project.projectNumber },
          },
          tx,
        );

        const projectData = await tx.project.delete({
          where: { id },
        });

        this.logger.log(
          `Project deleted: ${projectData.projectNumber} by user ${user.id} ws=${workspaceId}`,
        );
        return projectData;
      },
      workspaceId,
    );
  }

  // ───────────────────────────────────────────────────────────────────────
  // Recurring projects (Wave 2)
  // ───────────────────────────────────────────────────────────────────────

  /**
   * Public wrapper over {@link generateProjectNumber} so the recurrence service
   * (ProjectsRecurrenceService) and the MCP create_project tool mint instance
   * numbers through the SAME workspace-scoped sequence the interactive create
   * path uses, inside their own workspace tx. Kept here (not duplicated in the
   * scheduler or the tool) so there is one source of truth for project
   * numbering: the P- sequence no longer has its own unlocked max+1.
   */
  async nextProjectNumber(tx: WorkspaceTxClient): Promise<string> {
    return this.generateProjectNumber(tx);
  }

  /**
   * Generate the next project number. Runs on the passed workspace `tx` so the
   * sequence is consistent with the create it precedes. Callers MUST invoke
   * this inside the same runForUser tx as the insert (see {@link createInTx}).
   *
   * The number comes from a per-(workspace, year) HIGH-WATER MARK row
   * (`project_number_high_water`), NOT from a count or a max over live rows:
   * both of those reissue a number as soon as the newest project is deleted
   * (PROJ-<year>-000003 deleted -> the next create would take 000003 again,
   * violating the per-workspace unique constraint or, worse, silently colliding
   * with a number a concurrent tenant already holds in the registry). The mark
   * starts at the highest number already in use, so workspaces that minted
   * numbers before the mark existed continue from where they left off.
   *
   * The upsert runs with an explicit `workspaceId`, so it is correct under
   * either live RLS (the row's stamp equals the tx's GUC) or the inert-RLS
   * owner connection (where the scoped-table policy simply does not apply).
   * A transaction-scoped advisory lock keyed on the tx's workspace GUC
   * serialises concurrent creates in one workspace until commit, so two
   * parallel creates cannot read the same mark.
   *
   * When the GUC is absent the method THROWS (fail closed) instead of falling
   * back to an unlocked live-row max: that fallback could reissue a number and
   * would bypass the counter's RLS fence. Callers that mint a number run inside
   * a workspace tx (withWorkspace sets the GUC), so this only fires on a
   * mis-calling path that must be loud, not silent.
   */
  private async generateProjectNumber(tx: WorkspaceTxClient): Promise<string> {
    // Check the GUC FIRST and fail closed before taking the advisory lock. The
    // lock is keyed on the GUC's workspace, so a no-GUC call would lock the
    // empty-string bucket (every mis-calling path serialising on one lock and
    // aborting its tx) before it ever throws. Throwing first means a mint
    // without a workspace context is loud, takes no lock, and aborts nothing
    // past its own caller. A caller that must mint a number runs inside
    // withWorkspace, which sets the GUC (PrismaService:131); a mint without one
    // is a programming error, so it is loud, not silent.
    const workspaceId = (
      await tx.$queryRaw<Array<{ id: string | null }>>`
      SELECT current_setting('app.current_workspace', true) AS id
    `
    )[0]?.id;

    if (!workspaceId) {
      // No GUC (a direct-service call outside a workspace tx). Failing closed is
      // required: an unlocked fallback to the live-row max could reissue a number
      // a tenant already holds (the exact AUD-PO-1 reissue this exists to prevent)
      // and would bypass the counter's RLS fence.
      throw new InternalServerErrorException(
        'generateProjectNumber: no workspace context (app.current_workspace GUC unset)',
      );
    }

    // The lock serialises concurrent creates in ONE workspace until commit, so
    // two parallel mints cannot read the same mark. It is taken only AFTER the
    // GUC is confirmed, keyed on that workspace.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('project_number:' || ${workspaceId}))`;

    const year = new Date().getFullYear();
    const prefix = `PROJ-${year}-`;

    // The mark never falls behind the live rows: it starts at the live-row max
    // on first mint (workspaces that minted numbers before the mark existed
    // continue from where they left off) and the ON CONFLICT path advances it to
    // GREATEST(current + 1, live max + 1). A counter behind its live rows (a
    // dogfood rollback then roll-forward, two images at once, an import or a
    // restore that lands projects without the counter) would otherwise reissue
    // a number that still exists and every create in that workspace+year would
    // fail on the unique constraint forever. The live max is computed in the
    // SAME statement, scoped to this workspace (the GUC the RLS fence pins) and
    // this year, so the upsert stays one atomic read-write and the query runs
    // as project_ops_app inside the request's tenant context, never bypassing
    // RLS. The mark only ever advances, so a deleted newest project can never
    // hand its number back out. The regex SUBSTRING returns NULL for a row that
    // is not PROJ-<year>-<6 digits> (legacy or imported numbers), and MAX
    // ignores NULL, so a malformed row can neither be misread nor make the
    // CAST throw (22P02).
    const rows = await tx.$queryRaw<Array<{ last: number }>>`
      WITH live (m) AS (
        SELECT COALESCE(MAX(CAST(SUBSTRING("projectNumber" FROM '^PROJ-' || ${year}::text || '-([0-9]{6})$') AS INTEGER)), 0) AS m
        FROM "projects"
        WHERE "workspaceId" = ${workspaceId}
      )
      INSERT INTO "project_number_high_water" ("workspaceId", "year", "last")
      VALUES (${workspaceId}, ${year}, (SELECT m + 1 FROM live))
      ON CONFLICT ("workspaceId", "year")
      DO UPDATE SET "last" = GREATEST("project_number_high_water"."last" + 1, (SELECT m + 1 FROM live))
      RETURNING "last"
    `;
    const sequence = (rows[0]?.last ?? 1).toString().padStart(6, '0');
    return `${prefix}${sequence}`;
  }

  async getStatsByStatus(workspaceId: string, user: User): Promise<any> {
    const where = await this.buildRoleBasedWhere(user, workspaceId);

    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const stats = await tx.project.groupBy({
          by: ['status'],
          where,
          _count: true,
        });

        return stats.reduce((acc, stat) => {
          acc[stat.status] = stat._count;
          return acc;
        }, {});
      },
      workspaceId,
    );
  }

  async getStatsByPriority(workspaceId: string, user: User): Promise<any> {
    const where = await this.buildRoleBasedWhere(user, workspaceId);

    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const stats = await tx.project.groupBy({
          by: ['priority'],
          where,
          _count: true,
        });

        return stats.reduce((acc, stat) => {
          acc[stat.priority] = stat._count;
          return acc;
        }, {});
      },
      workspaceId,
    );
  }

  /**
   * Build where clause based on user role for row-level security
   */
  private async buildRoleBasedWhere(
    user: User,
    workspaceId: string,
  ): Promise<Prisma.ProjectWhereInput> {
    return projectReadWhere(await this.projectCaller(user, workspaceId), PROJECT_LIST_RELATION);
  }

  /** The caller for the project visibility rule (see project-visibility.ts). */
  private projectCaller(user: User, workspaceId: string): Promise<ProjectCaller> {
    return resolveProjectCaller([this.membership, this.workspaceContext], user, workspaceId);
  }

  /**
   * The project LIST filter: the caller's own filters ANDed with the project
   * visibility rule. The list keeps its own, narrower relation for a plain
   * member (assigned only) and a client (created only), so moving it onto the
   * shared rule changes nothing for them except the `project_members` clause.
   */
  private async listWhere(
    workspaceId: string,
    user: User,
    filters: Prisma.ProjectWhereInput = {},
  ): Promise<Prisma.ProjectWhereInput> {
    const caller = await this.projectCaller(user, workspaceId);
    const visibility = projectReadWhere(caller, PROJECT_LIST_RELATION);
    if (Object.keys(visibility).length === 0) return filters;
    let own = filters;
    if (!isGuest(caller) && caller.role === UserRole.STAFF) {
      // Before the shared rule, the staff role scope OVERWROTE the caller's own
      // `assignedToId` filter (`where.assignedToId = user.id`), so that filter
      // never applied to a narrowed member. Keep that behavior exactly.
      own = { ...filters };
      delete own.assignedToId;
    }
    return { AND: [own, visibility] };
  }
}
