import { assertWebAppChange } from '../auth/web-app-session';
import type { InternalApprovalsService } from '../internal-approvals/internal-approvals.service';
import type {
  InternalApprovalBindingDto,
  ListInternalApprovalsDto,
  RecordInternalApprovalDto,
} from '../internal-approvals/dto/internal-approval.dto';
/**
 * Tool implementations for the Project Ops MCP server.
 *
 * Each tool is a thin async function that runs as the *calling user*: the
 * controller pulls the user out of the JWT and passes it in. Permissions are
 * enforced by the same role logic the REST API uses, so an agent can never
 * see anything its user wouldn't.
 */

import { PrismaService, WorkspaceTxClient } from '../prisma/prisma.service';
import { getApiPrefix } from '../config/api-prefix';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  BadRequestException,
  ConflictException,
  BadGatewayException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  ApprovalEntityType,
  AutomationTrigger,
  AuditAction,
  CustomFieldEntity,
  CustomFieldType,
  PaymentStatus,
  Prisma,
  ProjectStatus,
  TaskDependencyType,
  TaskPriority,
  TaskStatus,
  TaskType,
  User,
  UserRole,
  WorkspaceRole,
} from '@prisma/client';
import { effectiveRoleOf, effectiveUserRole } from '../common/workspace/effective-role';
import { assertOrganizationInWorkspace } from '../common/workspace/organization-scope';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { MinioService } from '../documents/minio.service';
import type { DocumentsService } from '../documents/documents.service';
import { Decimal } from '@prisma/client/runtime/library';

// Type-only imports: erased at compile time, so they're safe even when the
// imported services import helpers (e.g. buildVisibilityFilter) back from this
// file — `import type` avoids the runtime cycle.
import type {
  TriageDecision,
  TriageDecisionResult,
  TriageListOptions,
  TriageService,
} from '../triage/triage.service';
import type { TimerService } from '../time-tracking/timer.service';
import type { TimeEntryService } from '../time-tracking/time-entry.service';
import type { TimesheetService } from '../time-tracking/timesheet.service';
import type { ReportsService } from '../time-tracking/reports.service';
import type { BillableRollupService } from '../time-tracking/billing/billable-rollup.service';
import { SYNC_NEEDS_BEARER_MESSAGE } from '../time-tracking/billing/accounting-ops.port';
import type { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { isDateString } from 'class-validator';
import { checkProjectAmounts, validInvoiceTotal } from '../projects/payment-amount';
import type { CloneProjectOptions, ProjectsService } from '../projects/projects.service';
// Wave 2 services (type-only imports — erased at compile time, so no runtime
// cycle). The MCP tools delegate to these exact services so an agent inherits
// their RBAC + workspace-RLS + validation, identical to the REST controllers.
import type { ReportingService } from '../reporting/reporting.service';
import type { CapacityService } from '../capacity/capacity.service';
import type { AutomationsService } from '../automations/automations.service';
import type { CustomFieldsService } from '../custom-fields/custom-fields.service';
import type { ApprovalsService } from '../client-portal/approvals/approvals.service';
// Member-management spine (invite/role/remove/list). Type-only — erased at
// compile time, so no runtime cycle. Control-plane (non-RLS) service.
import type { WorkspacesService } from '../workspaces/workspaces.service';
import type { AuditService } from '../audit/audit.service';
import { clampLimit, clampOffset } from '../common/pagination/clamp';
import { ToolError } from './tool-error';
import {
  assertAssigneeInWorkspace,
  assigneeCheckEnforced,
} from '../common/workspace/assignee-membership';
import {
  assertGuestMayWriteProject,
  assertGuestTaskInput,
  fenceLegacyProjectWhere,
  guestProjectFence,
  GuestScope,
  ProjectCaller,
} from '../common/workspace/project-visibility';
import { EXCLUDED_FROM_OPEN_WORK } from '../tasks/open-work-statuses';
import {
  redactClaimInvoiceRef,
  withProjectQuote,
  withTaskMetadataForRole,
} from '../common/serializers/client-metadata';
import { coerceDateOnly, serializeDateOnlyFields } from '../common/time/business-time';
import {
  MCP_CONTENT_EXTRACT_LIMIT,
  isDangerousExtension,
  isDangerousMime,
  newDocumentKey,
  safeExtension,
  storageKeyOwned,
} from '../documents/document-keys';

export {
  CLIENT_MASKED_PROJECT_FIELDS,
  withProjectQuote,
} from '../common/serializers/client-metadata';

type Logger = { log: (msg: string) => void; warn: (msg: string) => void };

/**
 * Time-tracking service surface injected into ProjectOpsTools so the MCP tools
 * delegate to the exact same code paths as the REST controllers (one source of
 * truth for rate resolution, rounding, approval, and the AO rollup).
 */
export interface TimeTrackingDeps {
  timer: TimerService;
  timeEntry: TimeEntryService;
  timesheet: TimesheetService;
  reports: ReportsService;
  rollup: BillableRollupService;
  workspace: WorkspaceContextService;
}

/**
 * Wave 2 service surface injected into ProjectOpsTools so the reporting /
 * capacity / automations / custom-fields / approvals MCP tools delegate to the
 * SAME services the REST controllers use (one source of truth for RBAC,
 * workspace RLS, and input validation). All optional so the pure-function RBAC
 * unit tests can construct ProjectOpsTools without wiring them; each tool
 * surfaces a clear error if its service wasn't provided.
 */
export interface Wave2Deps {
  reporting: ReportingService;
  capacity: CapacityService;
  automations: AutomationsService;
  customFields: CustomFieldsService;
  approvals: ApprovalsService;
}

// Mime types whose bytes can be returned as text. Office formats are
// included so the LLM at least gets the (often-readable) raw stream;
// truly binary types (images, video, archives) fall through to the
// download-URL branch.
const TEXT_FRIENDLY_MIME_PREFIXES = ['text/'];
const TEXT_FRIENDLY_MIME_TYPES = new Set<string>([
  'application/pdf',
  'application/json',
  'text/markdown',
  'text/csv',
  'application/vnd.ms-excel',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);

function isTextFriendlyMime(mime: string): boolean {
  if (!mime) return false;
  const lower = mime.toLowerCase();
  if (TEXT_FRIENDLY_MIME_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return true;
  }
  if (TEXT_FRIENDLY_MIME_TYPES.has(lower)) return true;
  if (lower.startsWith('application/vnd.openxmlformats-officedocument.')) return true;
  return false;
}

/**
 * Buffer a stream with a hard byte cap: an object larger than `maxBytes` is
 * refused (the stream is destroyed, nothing is kept) instead of buffered
 * whole into memory.
 */
async function streamToBuffer(stream: NodeJS.ReadableStream, maxBytes?: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as any);
    if (maxBytes !== undefined) {
      total += buf.length;
      if (total > maxBytes) {
        (stream as any).destroy?.();
        throw new ToolError(`Stream exceeds ${maxBytes} bytes`);
      }
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/** Wall-clock cap for one pdf-parse run (PO-UP-2): a pathological PDF must not
 * hold an MCP request open indefinitely. */
export const PDF_PARSE_TIMEOUT_MS = 15_000;

/** Page cap handed to pdf-parse (PO-UP-2): bound the work before the timer. */
export const PDF_PARSE_MAX_PAGES = 100;

/**
 * Run `parse(buffer)` under a wall-clock timeout and a page cap (PO-UP-2).
 * pdf-parse is async (pdf.js yields to the event loop), so a timer race bounds
 * how long a hostile/pathological document can stall the request; the page cap
 * bounds the work a single parse can do. Rejects on timeout so the caller's
 * existing failure path (return the download URL) runs. `parse` is injected so
 * the optional pdf-parse module stays a lazy require at the call site and the
 * guard is unit-testable with a stub parser.
 */
export async function parsePdfWithTimeout(
  buffer: Buffer,
  parse: (buf: Buffer, opts?: { max?: number }) => Promise<unknown>,
  opts: { timeoutMs?: number; maxPages?: number } = {},
): Promise<unknown> {
  const timeoutMs = opts.timeoutMs ?? PDF_PARSE_TIMEOUT_MS;
  const maxPages = opts.maxPages ?? PDF_PARSE_MAX_PAGES;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`pdf-parse timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([parse(buffer, { max: maxPages }), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function buildVisibilityFilter(user: User): Prisma.ProjectWhereInput {
  // The EFFECTIVE role (effective-role.ts): a workspace OWNER / ADMIN / MANAGER
  // membership counts as ADMIN / MANAGER here; a global ADMIN still does.
  const role = effectiveRoleOf(user);
  if (role === UserRole.ADMIN || role === UserRole.MANAGER) {
    return {};
  }
  if (role === UserRole.STAFF) {
    return {
      OR: [{ assignedToId: user.id }, { createdById: user.id }],
    };
  }
  // CLIENT — only projects they're a contact on
  return {
    OR: [{ contactId: user.id }, { contact: { userId: user.id } }],
  };
}

/**
 * Coerce a free-text `status` filter into a real {@link ProjectStatus} or throw
 * a clear, self-correcting error. Agents (esp. smaller local models) routinely
 * pass natural-language values like "active" or lowercase "new"; without this
 * the raw string reached Prisma and surfaced an opaque
 * `Invalid value for argument status` 500. Case-normalize first so "new" /
 * "in_progress" just work; reject anything still unknown WITH the valid set so
 * the caller can retry. Empty/undefined means "no filter".
 */
export function normalizeProjectStatus(value?: string): ProjectStatus | undefined {
  if (value === undefined || value === null || String(value).trim() === '') {
    return undefined;
  }
  const normalized = String(value).trim().toUpperCase();
  const valid = Object.values(ProjectStatus) as string[];
  if (valid.includes(normalized)) {
    return normalized as ProjectStatus;
  }
  throw new ToolError(`Invalid status "${value}". Valid values: ${valid.join(', ')}.`);
}

/**
 * Coerce a free-text task `status` filter into a real {@link TaskStatus} or
 * throw a self-correcting error listing valid values. Same agent-forgiving
 * case-normalize path as {@link normalizeProjectStatus}. Empty/undefined =
 * no filter.
 */
export function normalizeTaskStatus(value?: string): TaskStatus | undefined {
  if (value === undefined || value === null || String(value).trim() === '') {
    return undefined;
  }
  const normalized = String(value).trim().toUpperCase();
  const valid = Object.values(TaskStatus) as string[];
  if (valid.includes(normalized)) {
    return normalized as TaskStatus;
  }
  throw new ToolError(`Invalid task status "${value}". Valid values: ${valid.join(', ')}.`);
}

/**
 * Coerce a free-text task `priority` filter into a real {@link TaskPriority}
 * or throw a self-correcting error. Empty/undefined = no filter.
 */
export function normalizeTaskPriority(value?: string): TaskPriority | undefined {
  if (value === undefined || value === null || String(value).trim() === '') {
    return undefined;
  }
  const normalized = String(value).trim().toUpperCase();
  const valid = Object.values(TaskPriority) as string[];
  if (valid.includes(normalized)) {
    return normalized as TaskPriority;
  }
  throw new ToolError(`Invalid task priority "${value}". Valid values: ${valid.join(', ')}.`);
}

/** Coerce a task type to Prisma's enum while preserving case-forgiving MCP input. */
export function normalizeTaskType(value?: string): TaskType | undefined {
  if (value === undefined || value === null || String(value).trim() === '') {
    return undefined;
  }
  const normalized = String(value).trim().toUpperCase();
  const valid = Object.values(TaskType) as string[];
  if (valid.includes(normalized)) {
    return normalized as TaskType;
  }
  throw new ToolError(`Invalid task type "${value}". Valid values: ${valid.join(', ')}.`);
}

function normalizeTaskDependencyType(value?: string): TaskDependencyType {
  if (value === undefined || value === null || String(value).trim() === '') {
    return TaskDependencyType.FINISH_TO_START;
  }
  const normalized = String(value).trim().toUpperCase();
  const valid = Object.values(TaskDependencyType) as string[];
  if (valid.includes(normalized)) {
    return normalized as TaskDependencyType;
  }
  throw new ToolError(
    `Invalid task dependency type "${value}". Valid values: ${valid.join(', ')}.`,
  );
}

// Id-prefix resolution lives in one shared module so the REST
// `GET /tasks/:id` route and the MCP tools can never drift. Re-exported here
// for the existing MCP-side importers.
export {
  MCP_ID_PREFIX_HINT,
  ambiguousIdPrefixError,
  classifyMcpId,
  type McpIdClass,
} from '../common/workspace/task-id-prefix';
import {
  classifyMcpId,
  lookupPrefixIds,
  pickUniquePrefixMatch,
  resolveClassifiedId,
  resolveTaskIdByPrefix,
} from '../common/workspace/task-id-prefix';

/**
 * PO-CDX30-C2 r3 R3-CI1: the answer AutomationsService.update / remove give a
 * rule that is not in the workspace (automations.service.ts), reproduced for
 * a full UUID that fails the MCP workspace check, so a foreign rule and a
 * missing one get the same 404 and the same text as before W2.
 */
const automationRuleNotFound = (id: string): Error =>
  new NotFoundException(`Automation rule ${id} not found`);

/**
 * PO-CDX30-C2 r3 R3-T1: a full id that failed the MCP workspace check, for a
 * tool that answers such a miss itself instead of throwing (triage).
 */
class ExactIdMiss extends Error {
  constructor(readonly id: string) {
    super(`exact id ${id} not found`);
  }
}

/**
 * PO-CDX30-C2 r4 R4-S3: Prisma cannot put a where on an optional to-one
 * relation, and the FKs behind Project.organization and Task.parentTask are
 * id-only, so the related row may sit in another workspace. The nested select
 * carries the related row's workspaceId; a row outside the caller's workspace
 * reads as no relation, and workspaceId never leaves in the answer.
 */
function sameWorkspaceOrNull<T extends { workspaceId: string }>(
  related: T | null | undefined,
  workspaceId: string,
): Omit<T, 'workspaceId'> | null {
  if (!related || related.workspaceId !== workspaceId) return null;
  const { workspaceId: _relatedWorkspaceId, ...rest } = related;
  void _relatedWorkspaceId;
  return rest;
}

export class ProjectOpsTools {
  private readonly scopedCaller = new AsyncLocalStorage<{
    userId: string;
    caller: ProjectCaller | null;
    workspaceId: string;
  }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly minio: MinioService,
    private readonly logger: Logger = console,
    // Project cloning delegates to the REST service so source visibility,
    // target-workspace authorization, audit, and cross-workspace RLS stay in
    // one implementation. REQUIRED (PO-155-G3): create_project mints its
    // number through this service's shared high-water sequence; there is no
    // unlocked P- max+1 fallback anymore.
    private readonly projects: ProjectsService,
    private readonly triage?: TriageService,
    private readonly tt?: TimeTrackingDeps,
    private readonly bearerToken: string | null = null,
    private readonly workspace?: WorkspaceContextService,
    // Same global EventEmitter2 the REST TasksService uses. Optional so the
    // pure-function RBAC unit tests can construct the tools without it; when
    // absent, addTaskComment simply skips the (best-effort) domain emit.
    private readonly events?: EventEmitter2,
    // Wave 2 services (reporting / capacity / automations / custom-fields /
    // approvals). Optional for the same reason as the others.
    private readonly wave2?: Wave2Deps,
    // Workspace member-management service (invite / role / remove / list).
    // Optional for the same reason as the others — the pure-function RBAC unit
    // tests construct ProjectOpsTools without it; the member tools surface a
    // clear error if it wasn't wired.
    private readonly workspaceAdmin?: WorkspacesService,
    // The workspace THIS REQUEST addressed (SUITE-IDENTITY §D4: path param →
    // X-Workspace-Id header → token claim), resolved — and, with tenancy on,
    // membership-authorized (403 for non-members) — by WorkspaceMembershipGuard
    // and threaded down from McpController via `req.workspaceId`. When present
    // it is the FIRST input to every workspace resolution below, so an
    // explicit X-Workspace-Id from a JWT-auth'd MCP client re-scopes the tools
    // exactly like REST's @CurrentWorkspace. Null preserves the prior
    // behavior: token claim → the user's default membership.
    private readonly requestWorkspaceId: string | null = null,
    // Optional for pure MCP tool unit tests; the application wires AuditModule
    // so dependency overrides are recorded in the workspace audit log.
    private readonly audit?: AuditService,
    private readonly internalApprovals?: InternalApprovalsService,
    // PO-MCP-1: delete_document delegates to the REST service method.
    private readonly documents?: DocumentsService,
  ) {}

  private async internalApprovalContext(user: User) {
    if (!this.internalApprovals)
      throw new ToolError('Internal approvals are not enabled on this server');
    const workspaceId = await this.requireWorkspace().resolveAuthorized(
      user,
      this.requestWorkspaceId,
    );
    return { service: this.internalApprovals, workspaceId };
  }

  async recordInternalApproval(user: User, input: RecordInternalApprovalDto) {
    const { service, workspaceId } = await this.internalApprovalContext(user);
    return service.record(workspaceId, user, input);
  }

  async listInternalApprovals(user: User, input: ListInternalApprovalsDto) {
    const { service, workspaceId } = await this.internalApprovalContext(user);
    return service.list(workspaceId, user, input);
  }

  async getLatestInternalApproval(user: User, input: InternalApprovalBindingDto) {
    const { service, workspaceId } = await this.internalApprovalContext(user);
    return service.latest(workspaceId, user, input);
  }

  // ── Workspace (suite tenancy, Phase 2 G2) ────────────────
  // The direct-Prisma tools below (projects, tasks, comments, orgs,
  // documents, billing) own their DB access — unlike the time-tracking +
  // triage tools, which delegate to workspace-aware services. So they must
  // run inside the workspace RLS transaction themselves or, under
  // project_ops_app + flag ON, they hit a NULL GUC and return zero rows /
  // fail WITH CHECK on writes. `runScoped` resolves the caller's active
  // workspace the SAME way C1 established (the PAT-bound `__workspaceClaim`
  // the guard stamps, or the user's active workspace / configured default)
  // and runs `fn` on the GUC-pinned `tx`. RBAC (buildVisibilityFilter et al.)
  // stays inside the callback — it is complementary to RLS, not replaced by
  // it. Additive + inert while PROJECT_OPS_TENANCY_ENABLED is off
  // (membership resolution is a no-op and withWorkspace runs under the
  // BYPASSRLS owner connection).

  /** The WorkspaceContextService is always wired by McpService; surface a
   * clear error rather than a silent fail-open if a caller forgot it. */
  private requireWorkspace(): WorkspaceContextService {
    if (!this.workspace) {
      throw new ToolError('Workspace context is not enabled on this server');
    }
    return this.workspace;
  }

  /**
   * Resolve the caller's active workspace (explicit token claim → the user's
   * DEFAULT MEMBERSHIP) and run `fn` inside its RLS transaction. We resolve +
   * authorize the id explicitly — identical to what `@CurrentWorkspace`/the PAT
   * chokepoint resolves — and pass it back so `runForUser` re-authorizes
   * membership against that same workspace.
   *
   * The resolved `workspaceId` is also handed to `fn` so write tools can stamp
   * it onto new rows (the scoped columns are NOT NULL with no DB default — the
   * canonical services likewise set `workspaceId` explicitly on create), which
   * also satisfies the RLS WITH CHECK once the flag is on.
   */
  private async runScoped<T>(
    user: User,
    fn: (tx: WorkspaceTxClient, workspaceId: string) => Promise<T>,
  ): Promise<T> {
    const ws = this.requireWorkspace();
    // D4 precedence: the workspace the REQUEST addressed (path param /
    // X-Workspace-Id header, guard-resolved and threaded in as
    // `requestWorkspaceId`) wins — this is what lets a JWT-auth'd MCP client
    // re-scope with X-Workspace-Id instead of the header being silently
    // ignored. Absent that, a claimless human PAT (no `workspace_id` token
    // claim) must resolve to the user's DEFAULT MEMBERSHIP — not the global
    // DEFAULT_WORKSPACE_ID, which 403'd partner users (e.g. Shafen, whose only
    // active membership is Brightwater Labs) with "Not a member of the
    // requested workspace". resolveAuthorized authorizes membership and
    // returns the id we pin as the RLS GUC.
    const workspaceId = await ws.resolveAuthorized(user, this.requestWorkspaceId);
    const caller = await this.resolveCaller(user, workspaceId);
    const result = await this.scopedCaller.run({ userId: user.id, caller, workspaceId }, () =>
      ws.runForUser(user, (tx) => fn(tx, workspaceId), workspaceId),
    );
    return serializeDateOnlyFields(result);
  }

  /**
   * AUD-PO-3: a NEW assignee must be an ACTIVE member of the active workspace
   * (see assertAssigneeInWorkspace). `current` is the stored assignee on an
   * update: re-sending it is not a change and is not re-checked.
   */
  private async assertAssignee(
    tx: WorkspaceTxClient,
    workspaceId: string,
    assignedToId: string | undefined,
    current?: string | null,
  ): Promise<void> {
    if (assignedToId === undefined || assignedToId === current) return;
    await assertAssigneeInWorkspace(
      tx,
      workspaceId,
      assignedToId,
      assigneeCheckEnforced(this.workspace),
    );
  }

  // ── Project visibility (task ed38db55) ───────────────────
  // The caller (global role + workspace role) is re-read from the membership
  // row at the start of EVERY scoped tool call, so a role change applies to
  // the next call. `projectWhere` then turns the tools' own visibility filter
  // into the shared rule's answer: a workspace GUEST gets the
  // `project_members` clause INSTEAD of the filter, a caller the filter
  // narrows also gets their `project_members` projects, and nobody else
  // changes. It refuses to answer before the caller was resolved, so a tool
  // that builds a filter outside `runScoped` fails loudly instead of leaking.
  private async resolveCaller(user: User, workspaceId: string): Promise<ProjectCaller | null> {
    const ws = this.requireWorkspace() as WorkspaceContextService & {
      projectCaller?: (actingUser: User, activeWorkspaceId: string) => Promise<ProjectCaller>;
    };
    // Minimal unit-test doubles do not carry the membership lookup; for them
    // the tools keep their own filter unchanged (null caller).
    const caller =
      typeof ws.projectCaller === 'function' ? await ws.projectCaller(user, workspaceId) : null;
    return caller;
  }

  private callerOf(user: User): ProjectCaller | null {
    const state = this.scopedCaller.getStore();
    if (!state || state.userId !== user.id) {
      throw new ToolError('Project visibility was requested before the caller was resolved');
    }
    return state.caller;
  }

  /** The workspace `runScoped` resolved for this call; refuses to answer
   * before the caller was resolved, exactly like `callerOf`. */
  private workspaceOf(user: User): string {
    const state = this.scopedCaller.getStore();
    const workspaceId = state?.userId === user.id ? state.workspaceId : undefined;
    if (!workspaceId) {
      throw new ToolError('Project visibility was requested before the caller was resolved');
    }
    return workspaceId;
  }

  /** The guest scope for this call, or null when the caller is not a GUEST. */
  private guestOf(user: User): GuestScope | null {
    const caller = this.callerOf(user);
    const fence = caller ? guestProjectFence(caller) : null;
    return caller && fence ? { caller, fence } : null;
  }

  /**
   * The write rule for a GUEST on a task-level write, shared with REST: a
   * contributor or manager row on the task's project, and no restricted
   * fields. No-op for every other caller.
   */
  private async assertGuestTaskWrite(
    tx: WorkspaceTxClient,
    user: User,
    projectId: string,
    input: Record<string, unknown> = {},
  ): Promise<GuestScope | null> {
    const guest = this.guestOf(user);
    if (!guest) return null;
    await assertGuestMayWriteProject(tx, guest.caller, projectId);
    await assertGuestTaskInput(tx, guest, projectId, input);
    return guest;
  }

  private projectWhere(user: User): Prisma.ProjectWhereInput {
    const legacy = buildVisibilityFilter(user);
    const caller = this.callerOf(user);
    const fenced = caller ? fenceLegacyProjectWhere(caller, legacy) : legacy;
    // PO-CDX30-C2-R2-W1: ALWAYS AND the caller's resolved workspace, the
    // ADMIN/MANAGER `{}` case included. RLS is the second fence, not the
    // only one: with RLS off or a bypass role this filter alone must keep
    // the query inside the workspace runScoped pinned the GUC to.
    return { ...fenced, workspaceId: this.workspaceOf(user) };
  }

  private async resolveTaskId(
    tx: WorkspaceTxClient,
    user: User,
    value: string,
  ): Promise<string | null> {
    return resolveTaskIdByPrefix(tx, value, {
      workspaceId: this.workspaceOf(user),
      project: this.projectWhere(user),
    });
  }

  private async resolveProjectId(
    tx: WorkspaceTxClient,
    user: User,
    value: string,
  ): Promise<string | null> {
    return resolveClassifiedId(value, async (classified) => {
      const ids = await lookupPrefixIds(tx, 'projects', classified.hex);
      if (ids.length === 0) return null;
      const visible = await tx.project.findMany({
        where: { id: { in: ids }, ...this.projectWhere(user) },
        select: { id: true },
      });
      return pickUniquePrefixMatch(classified.display, visible);
    });
  }

  private documentVisibilityWhere(user: User): Prisma.DocumentWhereInput {
    // PO-CDX30-C2-R2-W1: the whole filter is ANDed with the caller's
    // workspace, and the orphan-document branch carries it too — a
    // project-less document of ANOTHER workspace must never match
    // `projectId: null` here.
    const workspaceId = this.workspaceOf(user);
    return {
      workspaceId,
      OR: [
        { project: { is: this.projectWhere(user) }, projectId: { not: null } },
        // Documents with no project: admin/manager only, and never a guest
        // (a guest may hold a high global role in another workspace).
        ...(!this.guestOf(user) && this.isManagerOrAdmin(user)
          ? [{ projectId: null, workspaceId }]
          : []),
      ],
    };
  }

  private async resolveDocumentId(
    tx: WorkspaceTxClient,
    user: User,
    value: string,
  ): Promise<string | null> {
    return resolveClassifiedId(value, async (classified) => {
      const ids = await lookupPrefixIds(tx, 'documents', classified.hex);
      if (ids.length === 0) return null;
      const visible = await tx.document.findMany({
        where: { id: { in: ids }, ...this.documentVisibilityWhere(user) },
        select: { id: true },
      });
      return pickUniquePrefixMatch(classified.display, visible);
    });
  }

  private async resolveCommentId(
    tx: WorkspaceTxClient,
    user: User,
    value: string,
  ): Promise<string | null> {
    return resolveClassifiedId(value, async (classified) => {
      const ids = await lookupPrefixIds(tx, 'task_comments', classified.hex);
      if (ids.length === 0) return null;
      const visible = await tx.taskComment.findMany({
        where: {
          id: { in: ids },
          workspaceId: this.workspaceOf(user),
          task: { workspaceId: this.workspaceOf(user), project: this.projectWhere(user) },
        },
        select: { id: true },
      });
      return pickUniquePrefixMatch(classified.display, visible);
    });
  }

  private async resolveDependencyId(
    tx: WorkspaceTxClient,
    user: User,
    value: string,
  ): Promise<string | null> {
    return resolveClassifiedId(value, async (classified) => {
      const ids = await lookupPrefixIds(tx, 'task_dependencies', classified.hex);
      if (ids.length === 0) return null;
      const visible = await tx.taskDependency.findMany({
        where: {
          id: { in: ids },
          workspaceId: this.workspaceOf(user),
          predecessor: {
            workspaceId: this.workspaceOf(user),
            project: this.projectWhere(user),
          },
          successor: {
            workspaceId: this.workspaceOf(user),
            project: this.projectWhere(user),
          },
        },
        select: { id: true },
      });
      return pickUniquePrefixMatch(classified.display, visible);
    });
  }

  private async resolveTimeEntryId(
    tx: WorkspaceTxClient,
    user: User,
    value: string,
  ): Promise<string | null> {
    return resolveClassifiedId(value, async (classified) => {
      const ids = await lookupPrefixIds(tx, 'time_entries', classified.hex);
      if (ids.length === 0) return null;
      const visible = await tx.timeEntry.findMany({
        where: {
          id: { in: ids },
          workspaceId: this.workspaceOf(user),
          project: this.projectWhere(user),
        },
        select: { id: true },
      });
      return pickUniquePrefixMatch(classified.display, visible);
    });
  }

  private async resolveOrganizationId(
    tx: WorkspaceTxClient,
    user: User,
    value: string,
    workspaceId: string,
  ): Promise<string | null> {
    return resolveClassifiedId(
      value,
      async (classified) => {
        const ids = await lookupPrefixIds(tx, 'organizations', classified.hex);
        if (ids.length === 0) return null;
        if (user.role === UserRole.CLIENT) {
          // PO-CDX30-C2-R2-W3: the contact row vouching for this org must
          // live in the caller's workspace too — a foreign-workspace contact
          // may never unlock a foreign org.
          const contact = await tx.contact.findFirst({
            where: { userId: user.id, organizationId: { in: ids }, workspaceId },
            select: { organizationId: true },
          });
          const visible = ids.filter((id) => id === contact?.organizationId).map((id) => ({ id }));
          return pickUniquePrefixMatch(classified.display, visible);
        }
        const visible = await tx.organization.findMany({
          where: { id: { in: ids }, workspaceId },
          select: { id: true },
        });
        return pickUniquePrefixMatch(classified.display, visible);
      },
      // PO-CDX30-C2-R2-W2: a full UUID passes the prefix path untouched, so
      // verify the row exists in the caller's workspace before returning it.
      async (id) =>
        !!(await tx.organization?.findFirst?.({
          where: { id, workspaceId },
          select: { id: true },
        })),
    );
  }

  private async resolveTriageProposalId(
    tx: WorkspaceTxClient,
    _user: User,
    value: string,
    workspaceId: string,
  ): Promise<string | null> {
    return resolveClassifiedId(
      value,
      async (classified) => {
        const ids = await lookupPrefixIds(tx, 'triage_proposals', classified.hex);
        if (ids.length === 0) return null;
        const visible = await tx.triageProposal.findMany({
          where: { id: { in: ids }, workspaceId },
          select: { id: true },
        });
        return pickUniquePrefixMatch(classified.display, visible);
      },
      // PO-CDX30-C2-R2-W2: exact ids are verified in the caller's workspace.
      async (id) =>
        !!(await tx.triageProposal?.findFirst?.({
          where: { id, workspaceId },
          select: { id: true },
        })),
    );
  }

  private async resolveAutomationId(
    tx: WorkspaceTxClient,
    _user: User,
    value: string,
    workspaceId: string,
  ): Promise<string | null> {
    return resolveClassifiedId(
      value,
      async (classified) => {
        const ids = await lookupPrefixIds(tx, 'automation_rules', classified.hex);
        if (ids.length === 0) return null;
        const visible = await tx.automationRule.findMany({
          where: { id: { in: ids }, workspaceId },
          select: { id: true },
        });
        return pickUniquePrefixMatch(classified.display, visible);
      },
      // PO-CDX30-C2-R2-W2: exact ids are verified in the caller's workspace.
      async (id) =>
        !!(await tx.automationRule?.findFirst?.({
          where: { id, workspaceId },
          select: { id: true },
        })),
    );
  }

  /** Exclusive id vs projectNumber lookup, with prefix resolution on the id. */
  private async exclusiveProjectWhere(
    tx: WorkspaceTxClient,
    user: User,
    args: { id?: string; projectId?: string; projectNumber?: string },
  ): Promise<Prisma.ProjectWhereInput | null> {
    const rawId = args.id ?? args.projectId;
    if (rawId) {
      const id = await this.resolveProjectId(tx, user, rawId);
      if (!id) return null;
      return { ...this.projectWhere(user), id };
    }
    return { ...this.projectWhere(user), projectNumber: args.projectNumber! };
  }

  /**
   * Resolve a prefix without a surrounding tool tx (delegated time/wave2 tools).
   * Non-prefix values pass through so existing mocks (`p1`, `t1`) stay exact-id.
   * Full UUIDs go THROUGH the resolver too (PO-CDX30-C2-R2-W2): resolvers
   * without an exact-id check return them unchanged, the organization / triage
   * / automation resolvers verify them against the caller's workspace.
   *
   * `exactNotFound` (PO-CDX30-C2 r3): before W2 a full UUID went straight to
   * the delegated service, which answered a missing row with its OWN error.
   * A foreign UUID that fails the workspace check must get exactly that
   * answer (same class, same text), so foreign and non-existent stay
   * indistinguishable and the tool's contract does not change. A prefix miss
   * keeps `notFound`, as before.
   */
  private async resolveDelegatedId(
    user: User,
    value: string | undefined,
    resolveInTx: (
      tx: WorkspaceTxClient,
      user: User,
      v: string,
      workspaceId: string,
    ) => Promise<string | null>,
    notFound: string,
    exactNotFound?: (id: string) => Error,
  ): Promise<string | undefined> {
    if (value == null) return undefined;
    const trimmed = String(value).trim();
    if (!trimmed) return value;
    const kind = classifyMcpId(trimmed).kind;
    if (kind !== 'prefix' && kind !== 'uuid') return trimmed;
    const resolved = await this.runScoped(user, (tx, workspaceId) =>
      resolveInTx(tx, user, trimmed, workspaceId),
    );
    if (!resolved) {
      if (kind === 'uuid' && exactNotFound) throw exactNotFound(trimmed);
      throw new ToolError(notFound);
    }
    return resolved;
  }

  private async loadOpenBlockers(
    tx: WorkspaceTxClient,
    workspaceId: string,
    taskId: string,
  ): Promise<Array<{ id: string; title: string; status: TaskStatus }>> {
    if (!tx.taskDependency?.findMany) return [];
    const dependencies = await tx.taskDependency.findMany({
      where: {
        successorId: taskId,
        // PO-CDX30-C2-R2-W4: edges are keyed by task id alone — carry the
        // workspace so a foreign edge can never be read as a blocker.
        workspaceId,
        // PO-CDX30-C2 r4 R4-S2: the returned predecessor is a to-one over an
        // id-only FK; it must sit in the workspace too.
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
        (dependency: any) =>
          dependency.predecessor.status !== TaskStatus.COMPLETED &&
          dependency.predecessor.status !== TaskStatus.CANCELLED,
      )
      .map((dependency: any) => dependency.predecessor);
  }

  private async loadBlockedTaskIds(
    tx: WorkspaceTxClient,
    workspaceId: string,
    taskIds: string[],
  ): Promise<Set<string>> {
    if (taskIds.length === 0 || !tx.taskDependency?.findMany) return new Set();
    const dependencies = await tx.taskDependency.findMany({
      where: {
        successorId: { in: taskIds },
        // PO-CDX30-C2-R2-W4: workspace-keyed, not task-id-only.
        workspaceId,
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
          (dependency: any) =>
            dependency.predecessor.status !== TaskStatus.COMPLETED &&
            dependency.predecessor.status !== TaskStatus.CANCELLED,
        )
        .map((dependency: any) => dependency.successorId),
    );
  }

  private async canOverrideDependencies(user: User, workspaceId: string): Promise<boolean> {
    const workspace = this.requireWorkspace() as WorkspaceContextService & {
      hasManagementRole?: (actingUser: User, activeWorkspaceId: string) => Promise<boolean>;
    };
    if (typeof workspace.hasManagementRole === 'function') {
      return workspace.hasManagementRole(user, workspaceId);
    }
    // Minimal test doubles do not carry the workspace role helper. Preserve the
    // legacy app-role behavior only for that isolated fallback.
    return this.isManagerOrAdmin(user);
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

    // A guest never overrides the gate and is not shown the blockers: a
    // blocking task may sit on a project the guest cannot see.
    if (this.guestOf(user)) {
      throw new ConflictException(
        `Task ${taskId} cannot be completed while dependency blockers remain`,
      );
    }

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
    if (!this.audit) return;
    await this.audit.log({
      workspaceId,
      userId: user.id,
      projectId,
      action: AuditAction.UPDATE,
      resource: 'Task',
      resourceId: taskId,
      details: { event: 'dependency_completion_override', blockers },
    });
  }

  private async wouldCreateDependencyCycle(
    tx: WorkspaceTxClient,
    workspaceId: string,
    predecessorId: string,
    successorId: string,
  ): Promise<boolean> {
    if (predecessorId === successorId) return true;
    const visited = new Set<string>();
    let frontier = [predecessorId];
    while (frontier.length > 0) {
      const edges = await tx.taskDependency.findMany({
        // PO-CDX30-C2-R2-W4: walk only this workspace's edges.
        where: { successorId: { in: frontier }, workspaceId },
        select: { predecessorId: true },
      });
      const next: string[] = [];
      for (const edge of edges) {
        if (edge.predecessorId === successorId) return true;
        if (!visited.has(edge.predecessorId)) {
          visited.add(edge.predecessorId);
          next.push(edge.predecessorId);
        }
      }
      frontier = next;
    }
    return false;
  }

  // ── Time tracking tools ──────────────────────────────────
  // Delegate to the time-tracking services so MCP and REST share one code
  // path. Services enforce RBAC, workspace scoping, lock/bill immutability,
  // and rate/rounding rules; they throw on violation (surfaced as tool errors).

  private requireTt(): TimeTrackingDeps {
    if (!this.tt) throw new ToolError('Time tracking is not enabled on this server');
    return this.tt;
  }

  private workspaceFor(user: User): Promise<string> {
    // Membership-aware, same chokepoint as runScoped / the REST layer: the
    // request-addressed workspace (D4 path/header, threaded in) wins, then an
    // explicit token claim, else the user's DEFAULT MEMBERSHIP — never the
    // global DEFAULT_WORKSPACE_ID. Keeps the time-tracking MCP tools consistent
    // with the read/write tools for partner users (e.g. Shafen in Genesis Flow
    // Labs, whose default membership isn't the env default).
    return this.requireTt().workspace.resolveAuthorized(user, this.requestWorkspaceId);
  }

  async startTimer(
    user: User,
    args: { projectId?: string; taskId?: string; description?: string },
  ) {
    const tt = this.requireTt();
    const projectId = await this.resolveDelegatedId(
      user,
      args.projectId,
      (tx, u, v) => this.resolveProjectId(tx, u, v),
      'Project not found or no access',
    );
    const taskId = await this.resolveDelegatedId(
      user,
      args.taskId,
      (tx, u, v) => this.resolveTaskId(tx, u, v),
      "Task not found or you don't have access",
    );
    const res = await tt.timer.startTimer(await this.workspaceFor(user), user, {
      ...args,
      projectId,
      taskId,
    });
    this.logger.log(`MCP start_timer: user=${user.email}`);
    return res;
  }

  async stopTimer(user: User, _args: Record<string, never>) {
    const tt = this.requireTt();
    const res = await tt.timer.stopTimer(await this.workspaceFor(user), user);
    this.logger.log(`MCP stop_timer: user=${user.email}`);
    return res;
  }

  async logTime(
    user: User,
    args: {
      projectId?: string;
      taskId?: string;
      description?: string;
      startedAt?: string;
      endedAt?: string;
      durationMinutes?: number;
      billable?: boolean;
    },
  ) {
    const tt = this.requireTt();
    const projectId = await this.resolveDelegatedId(
      user,
      args.projectId,
      (tx, u, v) => this.resolveProjectId(tx, u, v),
      'Project not found or no access',
    );
    const taskId = await this.resolveDelegatedId(
      user,
      args.taskId,
      (tx, u, v) => this.resolveTaskId(tx, u, v),
      "Task not found or you don't have access",
    );
    const res = await tt.timeEntry.logTime(await this.workspaceFor(user), user, {
      ...args,
      projectId,
      taskId,
    } as any);
    this.logger.log(`MCP log_time: user=${user.email}`);
    return res;
  }

  async updateTimeEntry(user: User, args: { id: string } & Record<string, any>) {
    const { id, ...rest } = args;
    if (!id) throw new ToolError('id is required');
    const tt = this.requireTt();
    const resolvedId = await this.resolveDelegatedId(
      user,
      id,
      (tx, u, v) => this.resolveTimeEntryId(tx, u, v),
      'Time entry not found or no access',
    );
    if (rest.taskId) {
      rest.taskId = await this.resolveDelegatedId(
        user,
        rest.taskId,
        (tx, u, v) => this.resolveTaskId(tx, u, v),
        "Task not found or you don't have access",
      );
    }
    return tt.timeEntry.update(await this.workspaceFor(user), user, resolvedId!, rest as any);
  }

  /** Delete a DRAFT, unlocked, unbilled time entry. Mirrors REST DELETE /time-entries/:id. */
  async deleteTimeEntry(user: User, args: { id: string }) {
    if (!args?.id) throw new ToolError('id is required');
    const tt = this.requireTt();
    const id = await this.resolveDelegatedId(
      user,
      args.id,
      (tx, u, v) => this.resolveTimeEntryId(tx, u, v),
      'Time entry not found or no access',
    );
    const res = await tt.timeEntry.remove(await this.workspaceFor(user), user, id!);
    this.logger.log(`MCP delete_time_entry: user=${user.email} entry=${id}`);
    return res;
  }

  async listTimeEntries(user: User, args: Record<string, any>) {
    const tt = this.requireTt();
    const filters = { ...(args ?? {}) };
    if (filters.projectId) {
      filters.projectId = await this.resolveDelegatedId(
        user,
        filters.projectId,
        (tx, u, v) => this.resolveProjectId(tx, u, v),
        'Project not found or no access',
      );
    }
    if (filters.taskId) {
      filters.taskId = await this.resolveDelegatedId(
        user,
        filters.taskId,
        (tx, u, v) => this.resolveTaskId(tx, u, v),
        "Task not found or you don't have access",
      );
    }
    return tt.timeEntry.list(await this.workspaceFor(user), user, filters as any);
  }

  async submitTimesheet(user: User, args: { periodStart?: string }) {
    const tt = this.requireTt();
    const res = await tt.timesheet.submit(await this.workspaceFor(user), user, args ?? {});
    this.logger.log(`MCP submit_timesheet: user=${user.email}`);
    return res;
  }

  async approveTime(user: User, args: { timesheetPeriodId?: string; timeEntryIds?: string[] }) {
    const tt = this.requireTt();
    const timeEntryIds = args.timeEntryIds
      ? await Promise.all(
          args.timeEntryIds.map((id) =>
            this.resolveDelegatedId(
              user,
              id,
              (tx, u, v) => this.resolveTimeEntryId(tx, u, v),
              'Time entry not found or no access',
            ),
          ),
        )
      : undefined;
    const res = await tt.timesheet.approve(await this.workspaceFor(user), user, {
      ...args,
      timeEntryIds: timeEntryIds as string[] | undefined,
    });
    this.logger.log(`MCP approve_time: user=${user.email}`);
    return res;
  }

  async getUtilization(
    user: User,
    args: { from?: string; to?: string; userId?: string; organizationId?: string },
  ) {
    const tt = this.requireTt();
    return tt.reports.getUtilization(await this.workspaceFor(user), user, args ?? {});
  }

  async createBillableDraft(
    user: User,
    args: {
      projectId?: string;
      clientId?: string;
      periodStart?: string;
      periodEnd?: string;
      groupBy?: string;
      autoSend?: boolean;
      issue?: boolean;
    },
  ) {
    const tt = this.requireTt();
    const projectId = await this.resolveDelegatedId(
      user,
      args.projectId,
      (tx, u, v) => this.resolveProjectId(tx, u, v),
      'Project not found or no access',
    );
    const res = await tt.rollup.createBillableDraft(
      await this.workspaceFor(user),
      user,
      { ...args, projectId } as any,
      {
        bearerToken: this.bearerToken,
        actingUser: { id: user.id, email: user.email },
      },
    );
    this.logger.log(`MCP create_billable_draft: user=${user.email} status=${(res as any).status}`);
    return res;
  }

  async syncInvoiceStatus(user: User, _args: Record<string, never>) {
    const tt = this.requireTt();
    // PO-MSD2-3: no bearer is a tool error, never a silent {synced:0}.
    if (!this.bearerToken) throw new ToolError(SYNC_NEEDS_BEARER_MESSAGE);
    const res = await tt.rollup.syncInvoiceStatuses(this.bearerToken, {
      workspaceId: await this.workspaceFor(user),
      user,
    });
    if (res.denied) {
      throw new BadGatewayException(
        `Accounting-Ops refused the token (${res.denied.status}); invoice statuses were not updated`,
      );
    }
    return res;
  }

  /** PO-CLIENT-PICK-1 B5: an MCP caller narrowing by client must name an
   * organization of the ACTIVE workspace; a foreign id fails the call. */
  private async assertMcpClientScope(
    tx: WorkspaceTxClient,
    workspaceId: string,
    organizationId: string | undefined,
  ): Promise<void> {
    if (!organizationId) return;
    await assertOrganizationInWorkspace(tx, workspaceId, organizationId);
  }

  async listMyProjects(
    user: User,
    args: {
      status?: string;
      limit?: number;
      customerOpsCustomerId?: string;
      contactOpsContactId?: string;
      organizationId?: string;
    },
  ) {
    const status = normalizeProjectStatus(args.status);
    // The visibility filter is built inside the scoped call, after the caller
    // was re-read from the membership row.
    const buildWhere = (): Prisma.ProjectWhereInput => ({
      ...this.projectWhere(user),
      ...(status ? { status } : {}),
      ...(args.organizationId ? { organizationId: args.organizationId } : {}),
      ...(args.customerOpsCustomerId !== undefined
        ? { customerOpsCustomerId: args.customerOpsCustomerId }
        : {}),
      ...(args.contactOpsContactId !== undefined
        ? { contactOpsContactId: args.contactOpsContactId }
        : {}),
    });
    const projects = await this.runScoped(user, async (tx, workspaceId) => {
      await this.assertMcpClientScope(tx, workspaceId, args.organizationId);
      const rows = await tx.project.findMany({
        where: buildWhere(),
        take: Math.min(args.limit ?? 25, 100),
        orderBy: { updatedAt: 'desc' },
        select: {
          id: true,
          projectNumber: true,
          title: true,
          status: true,
          priority: true,
          dueDate: true,
          clientName: true,
          // R4-S3: the client org is an optional to-one over an id-only FK.
          organization: { select: { id: true, name: true, workspaceId: true } },
          assignedTo: { select: { id: true, firstName: true, lastName: true, email: true } },
        },
      });
      return rows.map((row) => ({
        ...row,
        organization: sameWorkspaceOrNull(row.organization, workspaceId),
      }));
    });
    return { projects, count: projects.length };
  }

  async getProject(user: User, args: { id?: string; projectNumber?: string }) {
    if (!args.id && !args.projectNumber) {
      throw new ToolError('Either id or projectNumber must be provided');
    }
    // Agents routinely put a human project number ("P-00110") in the `id` field
    // (or vice-versa); matching the given key against EITHER column makes the
    // tool forgiving without changing what it can reach. UUIDs and project
    // numbers never collide, so there's no ambiguity. AND-nest so this composes
    // with the visibility filter, which is itself an OR for STAFF/CLIENT.
    // An 8–31 hex prefix on either field resolves to the unique visible UUID
    // first; project numbers (non-hex) keep the dual-key path.
    const key = (args.id ?? args.projectNumber)!;
    const project = await this.runScoped(user, async (tx, workspaceId) => {
      const classified = classifyMcpId(key);
      let idOrNumberWhere: Prisma.ProjectWhereInput;
      if (classified.kind === 'prefix') {
        const resolved = await this.resolveProjectId(tx, user, key);
        if (!resolved) return null;
        idOrNumberWhere = { id: resolved };
      } else {
        idOrNumberWhere = { OR: [{ id: key }, { projectNumber: key }] };
      }
      const result = await tx.project.findFirst({
        where: {
          AND: [this.projectWhere(user), idOrNumberWhere],
        },
        include: {
          // R4-S3: optional to-one over an id-only FK; checked below.
          organization: { select: { id: true, name: true, type: true, workspaceId: true } },
          assignedTo: { select: { id: true, firstName: true, lastName: true, email: true } },
          createdBy: { select: { id: true, firstName: true, lastName: true, email: true } },
          // PO-CDX30-C2 r4 R4-S1: tasks, comments and documents hang off the
          // project by an id-only FK, so the nested reads and counts carry the
          // workspace too (RLS is the second fence, not the only one).
          tasks: {
            where: { workspaceId },
            orderBy: { createdAt: 'desc' },
            take: 25,
            select: {
              id: true,
              title: true,
              status: true,
              priority: true,
              dueDate: true,
              assignedTo: { select: { firstName: true, lastName: true } },
            },
          },
          comments: {
            // Parity with the client portal (client-portal.service.ts): a
            // CLIENT never reads an internal comment. Pre-existing gap on this
            // surface, closed here because the quotes seam puts
            // client-commercial projects in front of this tool.
            where: {
              workspaceId,
              ...(user.role === UserRole.CLIENT ? { isInternal: false } : {}),
            },
            orderBy: { createdAt: 'desc' },
            take: 10,
            select: {
              id: true,
              content: true,
              createdAt: true,
              author: { select: { firstName: true, lastName: true } },
            },
          },
          _count: {
            select: {
              tasks: { where: { workspaceId } },
              comments: { where: { workspaceId } },
              documents: { where: { workspaceId } },
            },
          },
        },
      });
      if (!result) return result;
      // R4-S3: a client org outside the workspace reads as none: neither its
      // name nor its id (organizationId) leaves through this project.
      const organization = sameWorkspaceOrNull(result.organization, workspaceId);
      const scoped = {
        ...result,
        organization,
        organizationId: organization ? result.organizationId : null,
      };
      if (!scoped.tasks) return scoped;

      const blockedTaskIds = await this.loadBlockedTaskIds(
        tx,
        workspaceId,
        scoped.tasks.map((task) => task.id),
      );
      return {
        ...scoped,
        tasks: scoped.tasks.map((task) => ({
          ...task,
          isBlocked: blockedTaskIds.has(task.id),
        })),
      };
    });
    if (!project) {
      throw new ToolError(`Project not found or you don't have access`);
    }
    return withProjectQuote(project, user);
  }

  async listMyTasks(
    user: User,
    args: { status?: string; limit?: number; offset?: number; organizationId?: string },
  ) {
    const status = normalizeTaskStatus(args.status);
    // PO-MCP-LIST-1: an unfiltered list would drown the agent in finished work.
    // Without an explicit status, hide the closed states (COMPLETED/CANCELLED);
    // an explicit status argument still wins, including "show me completed".
    const excludeClosed = status === undefined;
    const limit = Math.min(Math.max(1, Math.floor(args.limit ?? 25)), 100);
    const offset = Math.max(0, Math.floor(args.offset ?? 0));
    const result = await this.runScoped(user, async (tx, workspaceId) => {
      await this.assertMcpClientScope(tx, workspaceId, args.organizationId);
      // No project filter for members here today (their own assignments on
      // any project). A guest sees only assignments on their projects.
      const guest = this.guestOf(user);
      // The client filter ANDs with the guest fence — it must never REPLACE
      // the guest's own-project scope. A non-guest has no fence to AND with;
      // keep the historical bare shape when the filter is absent.
      let projectWhere: Prisma.TaskWhereInput['project'];
      if (guest && args.organizationId) {
        projectWhere = { AND: [guest.fence, { organizationId: args.organizationId }] };
      } else if (guest) {
        projectWhere = guest.fence;
      } else if (args.organizationId) {
        projectWhere = { organizationId: args.organizationId };
      }
      const where: Prisma.TaskWhereInput = {
        assignedToId: user.id,
        // PO-CDX30-C2 r4 R4-1: the user id is global, so a user assigned work
        // in two workspaces must only get (and count) this workspace's tasks.
        // RLS is the second fence, not the only one.
        workspaceId,
        ...(status ? { status } : {}),
        ...(!status && excludeClosed
          ? { status: { notIn: [TaskStatus.COMPLETED, TaskStatus.CANCELLED] } }
          : {}),
        ...(projectWhere ? { project: projectWhere } : {}),
        // R4-S2: each row returns its project (a to-one over an id-only FK),
        // so the project must sit in the workspace too. ANDed so the guest /
        // client `project` filter above is never replaced.
        AND: [{ project: { workspaceId } }],
      };
      const [taskRows, total] = await Promise.all([
        tx.task.findMany({
          where,
          skip: offset,
          take: limit,
          orderBy: [{ dueDate: 'asc' }, { priority: 'desc' }],
          select: {
            id: true,
            title: true,
            status: true,
            priority: true,
            dueDate: true,
            type: true,
            project: {
              select: { id: true, projectNumber: true, title: true },
            },
          },
        }),
        tx.task.count({ where }),
      ]);
      const blockedTaskIds = await this.loadBlockedTaskIds(
        tx,
        workspaceId,
        taskRows.map((task) => task.id),
      );
      return {
        tasks: taskRows.map((task) => ({
          ...task,
          isBlocked: blockedTaskIds.has(task.id),
        })),
        total,
      };
    });
    return {
      tasks: result.tasks,
      count: result.tasks.length,
      total: result.total,
      offset,
      limit,
    };
  }

  /**
   * Full task detail by id. Visibility is project-scoped (same filter as
   * update_task / add_task_comment): the caller must be able to see the
   * parent project. Returns description, status, priority, assignee,
   * project summary, comment/subtask counts, and dependency edges
   * (dependsOn + blocks) when present.
   *
   * `isBlocked` is true when a FINISH_TO_START predecessor is neither
   * COMPLETED nor CANCELLED; `openBlockers` carries those predecessor summaries.
   */
  async getTask(user: User, args: { taskId: string }) {
    if (!args.taskId || !String(args.taskId).trim()) {
      throw new ToolError('taskId is required');
    }
    const taskId = String(args.taskId).trim();

    const result = await this.runScoped(user, async (tx, workspaceId) => {
      const resolvedId = await this.resolveTaskId(tx, user, taskId);
      if (!resolvedId) return null;
      const task = await tx.task.findFirst({
        where: {
          id: resolvedId,
          workspaceId,
          project: this.projectWhere(user),
        },
        select: {
          id: true,
          title: true,
          description: true,
          type: true,
          status: true,
          priority: true,
          dueDate: true,
          completedAt: true,
          parentTaskId: true,
          recurrenceRule: true,
          estimatedHours: true,
          metadata: true,
          billable: true,
          createdAt: true,
          updatedAt: true,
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
          // R4-S3: optional to-one over an id-only FK; checked below.
          parentTask: {
            select: { id: true, title: true, status: true, workspaceId: true },
          },
          // R4-S1: comment and subtask counts carry the workspace.
          _count: {
            select: {
              comments: { where: { workspaceId } },
              subtasks: { where: { workspaceId } },
            },
          },
        },
      });

      if (!task) {
        return null;
      }

      // Dependency edges are cheap (indexed on predecessorId/successorId) and
      // give agents the graph without a second tool round-trip.
      const taskSummary = {
        id: true,
        title: true,
        status: true,
        priority: true,
        projectId: true,
      } as const;
      // For a guest, only edges whose other end is on one of their projects.
      const guest = this.guestOf(user);
      const [dependsOn, blocks] = await Promise.all([
        tx.taskDependency.findMany({
          where: {
            successorId: task.id,
            // PO-CDX30-C2-R2-W4: edges are keyed by task id alone — carry
            // the workspace, or a foreign edge joins this task's graph.
            workspaceId,
            // R4-S2: the other end is returned too, so it must be local.
            predecessor: { workspaceId, ...(guest ? { project: guest.fence } : {}) },
          },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            type: true,
            createdAt: true,
            predecessor: { select: taskSummary },
          },
        }),
        tx.taskDependency.findMany({
          where: {
            predecessorId: task.id,
            workspaceId,
            successor: { workspaceId, ...(guest ? { project: guest.fence } : {}) },
          },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            type: true,
            createdAt: true,
            successor: { select: taskSummary },
          },
        }),
      ]);

      const openBlockers = dependsOn
        .filter(
          (dependency) =>
            dependency.type === TaskDependencyType.FINISH_TO_START &&
            dependency.predecessor.status !== TaskStatus.COMPLETED &&
            dependency.predecessor.status !== TaskStatus.CANCELLED,
        )
        .map(({ predecessor }) => ({
          id: predecessor.id,
          title: predecessor.title,
          status: predecessor.status,
        }));

      // R4-S3: a parent outside the workspace reads as no parent (neither
      // its id nor its title leaves through this task).
      const parentTask = sameWorkspaceOrNull(task.parentTask, workspaceId);
      return {
        ...task,
        parentTask,
        parentTaskId: parentTask ? task.parentTaskId : null,
        commentsCount: task._count.comments,
        subtasksCount: task._count.subtasks,
        dependencies: { dependsOn, blocks },
        isBlocked: openBlockers.length > 0,
        openBlockers,
      };
    });

    if (!result) {
      throw new ToolError("Task not found or you don't have access");
    }
    // Drop the raw Prisma _count bag now that we flattened the counters, then
    // apply the CLIENT-role metadata mask (drops quote foreign ids / line ids).
    const { _count: _ignored, ...task } = result as typeof result & { _count?: unknown };
    void _ignored; // Deliberately strip Prisma relation counts.
    return withTaskMetadataForRole(task, user);
  }

  /**
   * List tasks on one project the caller can see. Identify the project by
   * `projectId` or `projectNumber` (same dual-key forgiveness as get_project:
   * either arg may hold a UUID or a human project number).
   *
   * Window (explicit): offset/limit pagination.
   *   - `limit` defaults to 25, hard-capped at 100
   *   - `offset` defaults to 0
   *   - ordered by priority desc, dueDate asc, createdAt desc (matches REST
   *     TasksService.findAll default)
   * Optional filters: `status` (TaskStatus), `priority` (TaskPriority) —
   * case-normalized; unknown values throw a self-correcting error.
   *
   * Returns `{ project, tasks, count, total, offset, limit }` where `count`
   * is the page size returned and `total` is the full match count for the
   * filters (so agents can page).
   */
  async listProjectTasks(
    user: User,
    args: {
      projectId?: string;
      projectNumber?: string;
      status?: string;
      priority?: string;
      limit?: number;
      offset?: number;
    },
    openOnly = false,
  ) {
    if (!args.projectId && !args.projectNumber) {
      if (openOnly) throw new ForbiddenException('Agent actor denied');
      throw new ToolError('Either projectId or projectNumber must be provided');
    }
    const status = normalizeTaskStatus(args.status);
    const priority = normalizeTaskPriority(args.priority);
    const limit = Math.min(Math.max(1, Math.floor(args.limit ?? 25)), 100);
    const offset = Math.max(0, Math.floor(args.offset ?? 0));

    // Dual-key: whichever of projectId/projectNumber the agent filled, match
    // against EITHER column (UUIDs and project numbers never collide).
    const key = (args.projectId ?? args.projectNumber)!;

    const result = await this.runScoped(user, async (tx, workspaceId) => {
      const classified = classifyMcpId(key);
      let idOrNumberWhere: Prisma.ProjectWhereInput;
      if (classified.kind === 'prefix') {
        const resolved = await this.resolveProjectId(tx, user, key);
        if (!resolved) return null;
        idOrNumberWhere = { id: resolved };
      } else {
        idOrNumberWhere = { OR: [{ id: key }, { projectNumber: key }] };
      }
      const project = await tx.project.findFirst({
        where: {
          AND: [this.projectWhere(user), idOrNumberWhere, ...(openOnly ? [{ workspaceId }] : [])],
        },
        select: { id: true, projectNumber: true, title: true, status: true },
      });
      if (!project) {
        return null;
      }

      const where: Prisma.TaskWhereInput = {
        projectId: project.id,
        // R4-S1: tasks reach the project by an id-only FK; the list and the
        // count carry the workspace on every branch, not only open-only.
        workspaceId,
        ...(openOnly ? { status: { notIn: EXCLUDED_FROM_OPEN_WORK } } : status ? { status } : {}),
        ...(priority ? { priority } : {}),
      };

      const [tasks, total] = await Promise.all([
        tx.task.findMany({
          where,
          skip: offset,
          take: limit,
          orderBy: [{ priority: 'desc' }, { dueDate: 'asc' }, { createdAt: 'desc' }],
          select: {
            id: true,
            title: true,
            description: true,
            type: true,
            status: true,
            priority: true,
            dueDate: true,
            completedAt: true,
            estimatedHours: true,
            parentTaskId: true,
            parentTask: { select: { workspaceId: true } },
            createdAt: true,
            updatedAt: true,
            assignedTo: {
              select: { id: true, firstName: true, lastName: true, email: true },
            },
            createdBy: {
              select: { id: true, firstName: true, lastName: true, email: true },
            },
            _count: {
              select: {
                comments: { where: { workspaceId } },
                subtasks: { where: { workspaceId } },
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
        project,
        tasks: tasks.map(({ _count, parentTask, ...t }) =>
          withTaskMetadataForRole(
            {
              ...t,
              parentTaskId: parentTask?.workspaceId === workspaceId ? t.parentTaskId : null,
              commentsCount: _count.comments,
              subtasksCount: _count.subtasks,
              isBlocked: blockedTaskIds.has(t.id),
            },
            user,
          ),
        ),
        total,
      };
    });

    if (!result) {
      if (openOnly) throw new ForbiddenException('Agent actor denied');
      throw new ToolError("Project not found or you don't have access");
    }

    return {
      project: result.project,
      tasks: result.tasks,
      count: result.tasks.length,
      total: result.total,
      offset,
      limit,
    };
  }

  async searchProjects(
    user: User,
    args: {
      query?: string;
      limit?: number;
      customerOpsCustomerId?: string;
      contactOpsContactId?: string;
      organizationId?: string;
    },
  ) {
    const q = (args.query ?? '').trim();
    const hasIdFilter =
      args.customerOpsCustomerId !== undefined ||
      args.contactOpsContactId !== undefined ||
      args.organizationId !== undefined;
    if (!q && !hasIdFilter) {
      throw new ToolError(
        'query is required unless customerOpsCustomerId, contactOpsContactId, or organizationId is given',
      );
    }
    // SECURITY: AND-nest the text-search OR under the visibility filter —
    // never spread them into the same object. For STAFF/CLIENT the
    // visibility filter is itself `{ OR: [...] }` (see buildVisibilityFilter),
    // so `{ ...visibility, OR: [terms] }` CLOBBERS the access predicate with
    // the search terms and matches every project in the database. Same
    // AND-nesting pattern getProject uses for the id/projectNumber OR.
    const projects = await this.runScoped(user, async (tx, workspaceId) => {
      await this.assertMcpClientScope(tx, workspaceId, args.organizationId);
      const rows = await tx.project.findMany({
        where: {
          AND: [
            this.projectWhere(user),
            {
              ...(args.customerOpsCustomerId !== undefined
                ? { customerOpsCustomerId: args.customerOpsCustomerId }
                : {}),
              ...(args.contactOpsContactId !== undefined
                ? { contactOpsContactId: args.contactOpsContactId }
                : {}),
              ...(args.organizationId ? { organizationId: args.organizationId } : {}),
              ...(q
                ? {
                    OR: [
                      { title: { contains: q, mode: 'insensitive' } },
                      { description: { contains: q, mode: 'insensitive' } },
                      { projectNumber: { contains: q, mode: 'insensitive' } },
                      { clientName: { contains: q, mode: 'insensitive' } },
                      // R4-S3: only a client org in this workspace may match.
                      {
                        organization: {
                          name: { contains: q, mode: 'insensitive' },
                          workspaceId,
                        },
                      },
                    ],
                  }
                : {}),
            },
          ],
        },
        take: Math.min(args.limit ?? 10, 50),
        orderBy: { updatedAt: 'desc' },
        select: {
          id: true,
          projectNumber: true,
          title: true,
          status: true,
          clientName: true,
          organization: { select: { name: true, workspaceId: true } },
        },
      });
      return rows.map((row) => ({
        ...row,
        organization: sameWorkspaceOrNull(row.organization, workspaceId),
      }));
    });
    return { projects, count: projects.length };
  }

  async getRecentActivity(user: User, args: { limit?: number }) {
    const limit = Math.min(args.limit ?? 20, 50);
    // R4: both queries run in ONE workspace tx (one GUC scope) so the
    // activity view is a consistent snapshot of the active workspace.
    const [comments, taskUpdates] = await this.runScoped(user, (tx, workspaceId) => {
      const visibility = this.projectWhere(user);
      return Promise.all([
        tx.comment.findMany({
          where: { workspaceId, project: visibility },
          take: limit,
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            content: true,
            createdAt: true,
            author: { select: { firstName: true, lastName: true } },
            project: { select: { id: true, projectNumber: true, title: true } },
          },
        }),
        tx.task.findMany({
          where: { workspaceId, project: visibility },
          take: limit,
          orderBy: { updatedAt: 'desc' },
          select: {
            id: true,
            title: true,
            status: true,
            updatedAt: true,
            project: { select: { id: true, projectNumber: true, title: true } },
            assignedTo: { select: { firstName: true, lastName: true } },
          },
        }),
      ]);
    });
    return { recent_comments: comments, recent_task_updates: taskUpdates };
  }

  async addTaskComment(user: User, args: { taskId: string; content: string }) {
    // Capture the resolved workspace + created comment so we can emit the
    // domain event AFTER the tx commits (mirrors TasksService.addComment).
    const { comment, workspaceId, taskId } = await this.runScoped(user, async (tx, workspaceId) => {
      const resolvedId = await this.resolveTaskId(tx, user, args.taskId);
      if (!resolvedId) {
        throw new ToolError("Task not found or you don't have access");
      }
      const task = await tx.task.findFirst({
        where: {
          id: resolvedId,
          workspaceId,
          project: this.projectWhere(user),
        },
        select: { id: true, projectId: true },
      });
      if (!task) {
        throw new ToolError("Task not found or you don't have access");
      }
      await this.assertGuestTaskWrite(tx, user, task.projectId);
      const created = await tx.taskComment.create({
        data: {
          taskId: task.id,
          // Stamp the active workspace — RLS WITH CHECK rejects a NULL
          // workspaceId row (this was the one MCP create missing it; caught
          // live by the fence on 2026-06-10).
          workspaceId,
          authorId: user.id,
          content: args.content,
        },
        select: {
          id: true,
          content: true,
          createdAt: true,
          author: { select: { firstName: true, lastName: true } },
        },
      });
      this.logger.log(`MCP add_task_comment: user=${user.email} task=${task.id}`);
      return { comment: created, workspaceId, taskId: task.id };
    });

    // Domain event for downstream @mention fan-out (notifications module).
    // Emitted OUTSIDE the workspace tx so a listener that re-queries the DB
    // sees a committed row and a slow/failing listener can never hold or roll
    // back the comment write. Payload matches TasksService.addComment exactly
    // so MCP-posted comments fan out @mentions identically. (Optional emitter:
    // skipped only in the pure RBAC unit tests that don't wire one.)
    this.events?.emit('task.comment.created', {
      workspaceId,
      taskId,
      commentId: comment.id,
      authorId: user.id,
      content: comment.content,
    });

    return comment;
  }

  /**
   * List comments on a task the caller can see (project visibility filter),
   * oldest first. Paginated: `limit` defaults to 50 (max 100), `offset` to 0.
   * Mirrors REST TasksService.getTaskComments + the MCP visibility chokepoint
   * used by add_task_comment.
   */
  async listTaskComments(user: User, args: { taskId: string; limit?: number; offset?: number }) {
    if (!args.taskId || !String(args.taskId).trim()) {
      throw new ToolError('taskId is required');
    }
    const taskId = String(args.taskId).trim();
    const take = clampLimit(args.limit, 50);
    const skip = clampOffset(args.offset);

    return this.runScoped(user, async (tx, workspaceId) => {
      const resolvedId = await this.resolveTaskId(tx, user, taskId);
      if (!resolvedId) {
        throw new ToolError("Task not found or you don't have access");
      }
      const task = await tx.task.findFirst({
        where: {
          id: resolvedId,
          workspaceId,
          project: this.projectWhere(user),
        },
        select: { id: true },
      });
      if (!task) {
        throw new ToolError("Task not found or you don't have access");
      }

      const where = { taskId: task.id, workspaceId };
      const [comments, total] = await Promise.all([
        tx.taskComment.findMany({
          where,
          orderBy: { createdAt: 'asc' },
          skip,
          take,
          select: {
            id: true,
            taskId: true,
            content: true,
            createdAt: true,
            updatedAt: true,
            authorId: true,
            author: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
              },
            },
          },
        }),
        tx.taskComment.count({ where }),
      ]);

      return {
        taskId: task.id,
        comments,
        total,
        limit: take,
        offset: skip,
        count: comments.length,
      };
    });
  }

  /**
   * Update a task comment. Same ownership as REST TasksService.updateComment /
   * project-comment UI: author or ADMIN. Parent-task visibility is enforced
   * via buildVisibilityFilter (stricter for STAFF than workspace-RLS alone).
   * No @mention re-emit — REST update also does not re-fan-out mentions.
   */
  async updateTaskComment(user: User, args: { commentId: string; content: string }) {
    if (!args.commentId || !String(args.commentId).trim()) {
      throw new ToolError('commentId is required');
    }
    const content = (args.content ?? '').trim();
    if (!content) {
      throw new ToolError('content is required');
    }
    if (content.length > 5000) {
      throw new ToolError('content must be at most 5000 characters');
    }

    const updated = await this.runScoped(user, async (tx, workspaceId) => {
      const resolvedId = await this.resolveCommentId(tx, user, String(args.commentId).trim());
      if (!resolvedId) {
        throw new ToolError("Comment not found or you don't have access");
      }
      const comment = await tx.taskComment.findFirst({
        where: {
          id: resolvedId,
          workspaceId,
          task: { workspaceId, project: this.projectWhere(user) },
        },
        select: { id: true, authorId: true, taskId: true },
      });
      if (!comment) {
        throw new ToolError("Comment not found or you don't have access");
      }
      const guest = this.guestOf(user);
      if (guest) {
        const task = await tx.task.findFirst({
          where: { id: comment.taskId, workspaceId, project: guest.fence },
          select: { projectId: true },
        });
        if (!task) throw new ToolError("Comment not found or you don't have access");
        await this.assertGuestTaskWrite(tx, user, task.projectId);
      }

      // A guest edits only their own comments, whatever their global role.
      const canEdit =
        comment.authorId === user.id || (!guest && this.roleOf(user) === UserRole.ADMIN);
      if (!canEdit) {
        throw new ToolError('Only the author or an ADMIN can update this comment');
      }

      const row = await tx.taskComment.update({
        where: { id: comment.id },
        data: { content },
        select: {
          id: true,
          taskId: true,
          content: true,
          createdAt: true,
          updatedAt: true,
          authorId: true,
          author: { select: { firstName: true, lastName: true } },
        },
      });
      this.logger.log(`MCP update_task_comment: user=${user.email} comment=${comment.id}`);
      return row;
    });

    return updated;
  }

  /**
   * Delete a task comment. Same ownership as REST TasksService.removeComment /
   * project-comment UI: author, ADMIN, or MANAGER. Visibility via parent task.
   */
  async deleteTaskComment(user: User, args: { commentId: string }) {
    if (!args.commentId || !String(args.commentId).trim()) {
      throw new ToolError('commentId is required');
    }

    return this.runScoped(user, async (tx, workspaceId) => {
      const resolvedId = await this.resolveCommentId(tx, user, String(args.commentId).trim());
      if (!resolvedId) {
        throw new ToolError("Comment not found or you don't have access");
      }
      const comment = await tx.taskComment.findFirst({
        where: {
          id: resolvedId,
          workspaceId,
          task: { workspaceId, project: this.projectWhere(user) },
        },
        select: { id: true, authorId: true, taskId: true },
      });
      if (!comment) {
        throw new ToolError("Comment not found or you don't have access");
      }

      const canDelete = comment.authorId === user.id || this.isManagerOrAdmin(user);
      if (!canDelete) {
        throw new ToolError('Only the author, ADMIN, or MANAGER can delete this comment');
      }

      await tx.taskComment.delete({ where: { id: comment.id } });
      this.logger.log(`MCP delete_task_comment: user=${user.email} comment=${comment.id}`);
      return { deleted: true, commentId: comment.id, taskId: comment.taskId };
    });
  }

  // ─────────────────────────────────────────────────────────────────────
  // Write tools — schema-validated, RBAC enforced
  // Mirrors the existing REST endpoints. Only allow ADMIN / MANAGER /
  // STAFF to create or change state; CLIENT users are read-only.
  // ─────────────────────────────────────────────────────────────────────

  // Exposed for testing — same behaviour as before.
  assertCanWrite(user: User) {
    if (user.role === UserRole.CLIENT) {
      throw new ToolError('Read-only role - clients cannot create or update.');
    }
  }

  // Org creation mirrors the REST endpoint's @Roles(ADMIN, MANAGER) guard.
  assertCanManageOrgs(user: User) {
    if (!this.isManagerOrAdmin(user)) {
      throw new ToolError('Only ADMIN or MANAGER roles can create organizations.');
    }
  }

  async listOrganizations(user: User, args: { type?: string; isActive?: boolean; limit?: number }) {
    const where: Prisma.OrganizationWhereInput = {
      ...(args.type ? { type: args.type.toUpperCase() as any } : {}),
      ...(args.isActive !== undefined ? { isActive: args.isActive } : {}),
    };
    const result = await this.runScoped(user, async (tx, workspaceId) => {
      // PO-CDX30-C2 r3 R3-O2: the list and the CLIENT's contact row carry the
      // caller's workspace (RLS is the second fence, not the only one). A
      // CLIENT who is a contact in two workspaces must never be handed the
      // OTHER workspace's org id here.
      where.workspaceId = workspaceId;
      // CLIENTs only see orgs they're a contact in (matches REST org tree filter).
      if (user.role === UserRole.CLIENT) {
        const contact = await tx.contact.findFirst({
          where: { userId: user.id, workspaceId },
          select: { organizationId: true },
        });
        if (!contact?.organizationId) return [] as any[];
        where.id = contact.organizationId;
      }
      const rows = await tx.organization.findMany({
        where,
        take: Math.min(args.limit ?? 50, 100),
        orderBy: { name: 'asc' },
        select: {
          id: true,
          name: true,
          type: true,
          isActive: true,
          parentOrgId: true,
          portalAccessEnabled: true,
          createdAt: true,
          // PO-CDX30-C2 r4 R4-2: the hierarchy and project FKs are id-only
          // (schema.prisma OrgHierarchy), so the counts carry the workspace.
          _count: {
            select: {
              projects: { where: { workspaceId } },
              childOrgs: { where: { workspaceId } },
            },
          },
        },
      });
      return this.dropForeignParentOrgIds(tx, workspaceId, rows);
    });
    return { organizations: result, count: result.length };
  }

  async getOrganization(user: User, args: { id: string }) {
    if (!args.id) throw new ToolError("'id' is required.");
    const organization = await this.runScoped(user, async (tx, workspaceId) => {
      const orgId = await this.resolveOrganizationId(tx, user, args.id, workspaceId);
      if (!orgId) {
        // PO-CDX30-C2 r3 R3-O1: before W2 a full UUID skipped the resolver
        // and a missing org answered below ('Organization not found.' for
        // staff; a CLIENT's contact check answered first). A UUID that fails
        // the workspace check gets exactly that answer, so a foreign org
        // reads like a missing one and the message does not change.
        const exact = classifyMcpId(args.id).kind === 'uuid';
        throw new ToolError(
          exact && user.role !== UserRole.CLIENT
            ? 'Organization not found.'
            : 'Organization not found or no access.',
        );
      }
      if (user.role === UserRole.CLIENT) {
        // R3-O2: the vouching contact row must be in the caller's workspace.
        const contact = await tx.contact.findFirst({
          where: { userId: user.id, organizationId: orgId, workspaceId },
          select: { id: true },
        });
        if (!contact) throw new ToolError('Organization not found or no access.');
      }
      // PO-CDX30-C2 r4 R4-2: parentOrgId -> id is an id-only FK
      // (schema.prisma OrgHierarchy), so a hierarchy link may cross into
      // another workspace. Children and counts carry the workspace; the
      // parent is loaded separately, and only in this workspace.
      const org = await tx.organization.findFirst({
        where: { id: orgId, workspaceId },
        include: {
          childOrgs: {
            where: { workspaceId },
            select: { id: true, name: true, type: true, isActive: true },
          },
          createdBy: { select: { id: true, firstName: true, lastName: true, email: true } },
          _count: {
            select: {
              projects: { where: { workspaceId } },
              contacts: { where: { workspaceId } },
            },
          },
        },
      });
      if (!org) return null;
      const parentOrg = org.parentOrgId
        ? await tx.organization.findFirst({
            where: { id: org.parentOrgId, workspaceId },
            select: { id: true, name: true, type: true },
          })
        : null;
      // A parent outside the workspace reads as no parent: neither its id
      // nor its name leaves through this org's detail.
      return { ...org, parentOrgId: parentOrg ? org.parentOrgId : null, parentOrg };
    });
    if (!organization) throw new ToolError('Organization not found.');
    return organization;
  }

  /**
   * PO-CDX30-C2 r4 R4-2: list_organizations returns each row's parentOrgId.
   * The hierarchy FK is id-only, so a parent in another workspace would hand
   * out a foreign org id. Re-read the parents in the caller's workspace and
   * null every link that is not there.
   */
  private async dropForeignParentOrgIds<T extends { parentOrgId?: string | null }>(
    tx: WorkspaceTxClient,
    workspaceId: string,
    rows: T[],
  ): Promise<T[]> {
    const parentIds = [
      ...new Set(rows.map((row) => row.parentOrgId).filter((id): id is string => !!id)),
    ];
    if (parentIds.length === 0) return rows;
    const local = await tx.organization.findMany({
      where: { id: { in: parentIds }, workspaceId },
      select: { id: true },
    });
    const localIds = new Set(local.map((parent: { id: string }) => parent.id));
    return rows.map((row) =>
      row.parentOrgId && !localIds.has(row.parentOrgId) ? { ...row, parentOrgId: null } : row,
    );
  }

  async updateOrganization(
    user: User,
    args: {
      id: string;
      name?: string;
      type?: string;
      taxId?: string | null;
      industry?: string | null;
      website?: string | null;
      address?: string | null;
      city?: string | null;
      state?: string | null;
      zipCode?: string | null;
      country?: string | null;
      parentOrgId?: string | null;
      portalAccessEnabled?: boolean;
      isActive?: boolean;
      notes?: string | null;
    },
  ) {
    this.assertCanManageOrgs(user);
    if (!args.id) throw new ToolError("'id' is required.");

    if (args.type) {
      const validTypes = ['AGENCY', 'BUSINESS', 'INDIVIDUAL', 'PARTNER'];
      if (!validTypes.includes(args.type.toUpperCase())) {
        throw new ToolError(
          `Invalid type '${args.type}'. Must be one of: ${validTypes.join(', ')}.`,
        );
      }
    }
    if (args.parentOrgId && args.parentOrgId === args.id) {
      throw new ToolError('Organization cannot be its own parent.');
    }

    const data: Prisma.OrganizationUpdateInput = {};
    if (args.name !== undefined) data.name = args.name;
    if (args.type !== undefined) data.type = args.type.toUpperCase() as any;
    if (args.taxId !== undefined) data.taxId = args.taxId;
    if (args.industry !== undefined) data.industry = args.industry;
    if (args.website !== undefined) data.website = args.website;
    if (args.address !== undefined) data.address = args.address;
    if (args.city !== undefined) data.city = args.city;
    if (args.state !== undefined) data.state = args.state;
    if (args.zipCode !== undefined) data.zipCode = args.zipCode;
    if (args.country !== undefined) data.country = args.country;
    if (args.portalAccessEnabled !== undefined) {
      assertWebAppChange();
      data.portalAccessEnabled = args.portalAccessEnabled;
    }
    if (args.isActive !== undefined) data.isActive = args.isActive;
    if (args.notes !== undefined) data.notes = args.notes;

    const updated = await this.runScoped(user, async (tx, workspaceId) => {
      const orgId = await this.resolveOrganizationId(tx, user, args.id, workspaceId);
      if (!orgId) throw new ToolError(`Organization '${args.id}' not found.`);
      const existing = await tx.organization.findFirst({
        where: { id: orgId, workspaceId },
        select: { id: true },
      });
      if (!existing) throw new ToolError(`Organization '${args.id}' not found.`);

      if (args.parentOrgId !== undefined) {
        if (args.parentOrgId) {
          const parentOrgId = await this.resolveOrganizationId(
            tx,
            user,
            args.parentOrgId,
            workspaceId,
          );
          if (!parentOrgId) {
            throw new ToolError(`Parent organization '${args.parentOrgId}' not found.`);
          }
          if (parentOrgId === existing.id) {
            throw new ToolError('Organization cannot be its own parent.');
          }
          const parent = await tx.organization.findFirst({
            where: { id: parentOrgId, workspaceId },
            select: { id: true },
          });
          if (!parent) {
            throw new ToolError(`Parent organization '${args.parentOrgId}' not found.`);
          }
          data.parentOrg = { connect: { id: parentOrgId } };
        } else {
          data.parentOrg = { disconnect: true };
        }
      }

      return tx.organization.update({
        where: { id: existing.id },
        data,
        select: {
          id: true,
          name: true,
          type: true,
          isActive: true,
          parentOrgId: true,
          portalAccessEnabled: true,
          updatedAt: true,
        },
      });
    });
    this.logger.log(`MCP update_organization: user=${user.email} org=${updated.id}`);
    return updated;
  }

  async createOrganization(
    user: User,
    args: {
      name: string;
      type: string;
      taxId?: string;
      industry?: string;
      website?: string;
      address?: string;
      city?: string;
      state?: string;
      zipCode?: string;
      country?: string;
      parentOrgId?: string;
      portalAccessEnabled?: boolean;
      notes?: string;
    },
  ) {
    this.assertCanManageOrgs(user);
    if (args.portalAccessEnabled !== undefined) assertWebAppChange();

    const validTypes = ['AGENCY', 'BUSINESS', 'INDIVIDUAL', 'PARTNER'];
    const type = (args.type || '').toUpperCase();
    if (!validTypes.includes(type)) {
      throw new ToolError(`Invalid type '${args.type}'. Must be one of: ${validTypes.join(', ')}.`);
    }

    const organization = await this.runScoped(user, async (tx, workspaceId) => {
      let parentOrgId = args.parentOrgId;
      if (args.parentOrgId) {
        parentOrgId =
          (await this.resolveOrganizationId(tx, user, args.parentOrgId, workspaceId)) ?? undefined;
        if (!parentOrgId) {
          throw new ToolError(`Parent organization '${args.parentOrgId}' not found.`);
        }
        const parent = await tx.organization.findFirst({
          where: { id: parentOrgId, workspaceId },
          select: { id: true },
        });
        if (!parent) {
          throw new ToolError(`Parent organization '${args.parentOrgId}' not found.`);
        }
      }

      return tx.organization.create({
        data: {
          workspaceId,
          name: args.name,
          type: type as any,
          taxId: args.taxId,
          industry: args.industry,
          website: args.website,
          address: args.address,
          city: args.city,
          state: args.state,
          zipCode: args.zipCode,
          country: args.country ?? 'USA',
          parentOrgId,
          portalAccessEnabled: args.portalAccessEnabled ?? false,
          notes: args.notes,
          createdById: user.id,
        },
        select: {
          id: true,
          name: true,
          type: true,
          parentOrgId: true,
          portalAccessEnabled: true,
          isActive: true,
          createdAt: true,
        },
      });
    });

    this.logger.log(
      `MCP create_organization: user=${user.email} org=${organization.id} type=${organization.type}`,
    );
    return organization;
  }

  private async projectOrganizationId(
    tx: WorkspaceTxClient,
    user: User,
    value: string,
    workspaceId: string,
  ): Promise<string> {
    const id = await this.resolveOrganizationId(tx, user, value, workspaceId);
    // Non-UUID identifiers may pass through the resolver verbatim.
    const org =
      id &&
      (await tx.organization.findFirst({
        where: { id, workspaceId },
        select: { id: true },
      }));
    if (!org) throw new ToolError(`Organization '${value}' not found.`);
    return org.id;
  }

  private projectBillingLinks(
    user: User,
    {
      customerOpsCustomerId,
      contactOpsContactId,
    }: {
      customerOpsCustomerId?: string | null;
      contactOpsContactId?: string | null;
    },
  ) {
    if (customerOpsCustomerId === undefined && contactOpsContactId === undefined) return;
    this.assertManagerOrAdmin(user, 'change project billing links');
    return {
      ...(customerOpsCustomerId !== undefined && { customerOpsCustomerId }),
      ...(contactOpsContactId !== undefined && { contactOpsContactId }),
    };
  }

  async createProject(
    user: User,
    args: {
      title: string;
      description?: string;
      clientName: string;
      organizationId?: string;
      priority?: string;
      dueDate?: string;
      assignedToId?: string;
      customerOpsCustomerId?: string | null;
      contactOpsContactId?: string | null;
      // Wave 2 pass-throughs — handled as ProjectsService does. customFields are
      // validated against the workspace PROJECT definitions and folded into
      // metadata.customFields; recurrenceRule (RRULE) is a plain column.
      // (Projects have no estimatedHours.)
      customFields?: Record<string, any>;
      recurrenceRule?: string;
    },
  ) {
    this.assertCanWrite(user);
    // The project number + the insert run in ONE workspace tx. The number
    // comes from ProjectsService's shared high-water sequence (same lock as
    // the REST create path), so the sequence survives a delete of the newest
    // project and cannot collide with a concurrent create. ProjectsService is
    // REQUIRED (PO-155-G3): the old unlocked P- max+1 fallback is gone.
    const project = await this.runScoped(user, async (tx, workspaceId) => {
      const links = this.projectBillingLinks(user, args);
      const organizationId =
        args.organizationId === undefined
          ? undefined
          : await this.projectOrganizationId(tx, user, args.organizationId, workspaceId);
      const projectNumber = await this.projects.nextProjectNumber(tx);
      const metadata = await this.resolveProjectMetadata(tx, workspaceId, {}, args.customFields);
      await this.assertAssignee(tx, workspaceId, args.assignedToId);
      const created = await tx.project.create({
        data: {
          workspaceId,
          projectNumber,
          title: args.title,
          description: args.description,
          clientName: args.clientName,
          organizationId,
          ...links,
          priority: (args.priority as any) ?? 'MEDIUM',
          dueDate: args.dueDate ? coerceDateOnly(args.dueDate) : null,
          ...(args.recurrenceRule !== undefined ? { recurrenceRule: args.recurrenceRule } : {}),
          ...(metadata !== undefined ? { metadata } : {}),
          createdById: user.id,
          assignedToId: args.assignedToId ?? user.id,
        },
        select: {
          id: true,
          projectNumber: true,
          title: true,
          status: true,
          priority: true,
          dueDate: true,
          recurrenceRule: true,
          metadata: true,
        },
      });
      if (links) {
        await this.projects.auditBillingChange(
          tx,
          workspaceId,
          user.id,
          created.id,
          links,
          'CREATE',
        );
      }
      return created;
    });
    this.logger.log(`MCP create_project: user=${user.email} project=${project.projectNumber}`);
    return project;
  }

  async cloneProject(
    user: User,
    args: {
      projectId: string;
      targetWorkspaceId?: string;
      title?: string;
      includeTasks?: boolean;
      resetStatus?: boolean;
      dueDateMode?: 'keep' | 'shift' | 'clear';
      startDate?: string;
    },
  ) {
    this.assertCanWrite(user);
    if (!args?.projectId?.trim()) {
      throw new ToolError('projectId is required');
    }
    const sourceWorkspaceId =
      this.requestWorkspaceId ??
      (await this.requireWorkspace().resolveAuthorized(user, this.requestWorkspaceId));
    const options: CloneProjectOptions = {
      targetWorkspaceId: args.targetWorkspaceId,
      title: args.title,
      includeTasks: args.includeTasks,
      resetStatus: args.resetStatus,
      dueDateMode: args.dueDateMode,
      startDate: args.startDate,
    };
    return this.projects.clone(user, args.projectId, options, sourceWorkspaceId);
  }

  async updateProjectStatus(
    user: User,
    args: { id?: string; projectNumber?: string; status: string },
  ) {
    this.assertCanWrite(user);
    if (!args.id && !args.projectNumber) {
      throw new ToolError('Either id or projectNumber must be provided');
    }
    const updated = await this.runScoped(user, async (tx) => {
      const where = await this.exclusiveProjectWhere(tx, user, args);
      if (!where) {
        throw new ToolError('Project not found or no access');
      }
      const found = await tx.project.findFirst({
        where,
        select: { id: true, projectNumber: true },
      });
      if (!found) {
        throw new ToolError('Project not found or no access');
      }
      return tx.project.update({
        where: { id: found.id },
        data: {
          status: args.status as any,
          ...(args.status === 'COMPLETED' ? { completedAt: new Date() } : {}),
        },
        select: { id: true, projectNumber: true, status: true, completedAt: true },
      });
    });
    this.logger.log(
      `MCP update_project_status: user=${user.email} project=${updated.projectNumber} → ${updated.status}`,
    );
    return updated;
  }

  async updateProject(
    user: User,
    args: {
      id?: string;
      projectNumber?: string;
      title?: string;
      description?: string;
      clientName?: string;
      organizationId?: string | null;
      priority?: string;
      dueDate?: string | null;
      assignedToId?: string;
      customerOpsCustomerId?: string | null;
      contactOpsContactId?: string | null;
      // Wave 2 pass-throughs (see createProject).
      customFields?: Record<string, any>;
      recurrenceRule?: string | null;
    },
  ) {
    this.assertCanWrite(user);
    if (!args.id && !args.projectNumber) {
      throw new ToolError('Either id or projectNumber must be provided');
    }

    const data: Prisma.ProjectUpdateInput = {};
    if (args.title !== undefined) data.title = args.title;
    if (args.description !== undefined) data.description = args.description;
    if (args.clientName !== undefined) data.clientName = args.clientName;
    if (args.priority !== undefined) data.priority = args.priority as any;
    if (args.dueDate !== undefined) {
      data.dueDate = args.dueDate ? coerceDateOnly(args.dueDate) : null;
    }
    if (args.assignedToId !== undefined) {
      data.assignedTo = { connect: { id: args.assignedToId } };
    }
    if (args.recurrenceRule !== undefined) data.recurrenceRule = args.recurrenceRule;

    const updated = await this.runScoped(user, async (tx, workspaceId) => {
      const links = this.projectBillingLinks(user, args);
      const where = await this.exclusiveProjectWhere(tx, user, args);
      if (!where) {
        throw new ToolError('Project not found or no access');
      }
      const found = await tx.project.findFirst({
        where,
        select: { id: true, projectNumber: true, metadata: true, assignedToId: true },
      });
      if (!found) {
        throw new ToolError('Project not found or no access');
      }
      await this.assertAssignee(tx, workspaceId, args.assignedToId, found.assignedToId);

      if (args.organizationId !== undefined) {
        data.organization = args.organizationId
          ? {
              connect: {
                id: await this.projectOrganizationId(tx, user, args.organizationId, workspaceId),
              },
            }
          : { disconnect: true };
      }

      if (args.customFields !== undefined) {
        const merged = await this.resolveProjectMetadata(
          tx,
          workspaceId,
          found.metadata,
          args.customFields,
        );
        if (merged !== undefined) data.metadata = merged;
      }

      const saved = await tx.project.update({
        where: { id: found.id },
        data: { ...data, ...links },
        select: {
          id: true,
          projectNumber: true,
          title: true,
          clientName: true,
          priority: true,
          dueDate: true,
          recurrenceRule: true,
          metadata: true,
          // R4-S3: an untouched stored org link is not re-checked above.
          organization: { select: { id: true, name: true, workspaceId: true } },
          assignedTo: { select: { id: true, firstName: true, lastName: true } },
        },
      });
      if (links) {
        await this.projects.auditBillingChange(tx, workspaceId, user.id, found.id, links);
      }
      return { ...saved, organization: sameWorkspaceOrNull(saved.organization, workspaceId) };
    });
    this.logger.log(`MCP update_project: user=${user.email} project=${updated.projectNumber}`);
    return updated;
  }

  async updateTask(
    user: User,
    args: {
      taskId: string;
      title?: string;
      description?: string;
      type?: string;
      priority?: string;
      status?: string;
      dueDate?: string | null;
      assignedToId?: string;
      projectId?: string;
      projectNumber?: string;
      // Wave 2 pass-throughs (see createTask).
      customFields?: Record<string, any>;
      recurrenceRule?: string | null;
      estimatedHours?: number | null;
      fixedAmount?: number | null;
      force?: boolean;
      overrideDependencies?: boolean;
    },
  ) {
    this.assertCanWrite(user);

    const type = args.type !== undefined ? normalizeTaskType(args.type) : undefined;
    const priority = args.priority !== undefined ? normalizeTaskPriority(args.priority) : undefined;
    const status = args.status !== undefined ? normalizeTaskStatus(args.status) : undefined;
    const dependencyOverrideRequested = args.force === true || args.overrideDependencies === true;
    const data: Prisma.TaskUpdateInput = {};
    if (args.title !== undefined) data.title = args.title;
    if (args.description !== undefined) data.description = args.description;
    if (type !== undefined) data.type = type;
    if (priority !== undefined) data.priority = priority;
    if (status !== undefined) data.status = status;
    if (args.dueDate !== undefined) {
      data.dueDate = args.dueDate ? coerceDateOnly(args.dueDate) : null;
    }
    if (args.assignedToId !== undefined) {
      data.assignedTo = { connect: { id: args.assignedToId } };
    }
    if (args.recurrenceRule !== undefined) data.recurrenceRule = args.recurrenceRule;
    if (args.estimatedHours !== undefined) data.estimatedHours = args.estimatedHours;
    if (args.fixedAmount !== undefined) data.fixedAmount = args.fixedAmount as any;

    const { updated, dependencyOverrideBlockers, activeWorkspaceId } = await this.runScoped(
      user,
      async (tx, workspaceId) => {
        const resolvedTaskId = await this.resolveTaskId(tx, user, args.taskId);
        if (!resolvedTaskId) {
          throw new ToolError('Task not found or no access');
        }
        const found = await tx.task.findFirst({
          where: {
            id: resolvedTaskId,
            workspaceId,
            project: this.projectWhere(user),
          },
          select: {
            id: true,
            projectId: true,
            status: true,
            metadata: true,
            fixedAmount: true,
            invoicedAt: true,
            assignedToId: true,
            parentTaskId: true,
          },
        });
        if (!found) {
          throw new ToolError('Task not found or no access');
        }
        const guest = await this.assertGuestTaskWrite(tx, user, found.projectId, {
          assignedToId: args.assignedToId,
          recurrenceRule: args.recurrenceRule,
          fixedAmount: args.fixedAmount,
          force: args.force,
          overrideDependencies: args.overrideDependencies,
        });
        await this.assertAssignee(tx, workspaceId, args.assignedToId, found.assignedToId);
        if (guest && (args.projectId || args.projectNumber)) {
          throw new ForbiddenException('A project guest cannot move a task to another project.');
        }

        const statusChanging = status !== undefined && status !== found.status;
        const dependencyOverrideBlockers =
          statusChanging && status === TaskStatus.COMPLETED
            ? await this.assertCompletionAllowed(
                tx,
                workspaceId,
                user,
                found.id,
                dependencyOverrideRequested,
              )
            : [];
        if (statusChanging) {
          data.completedAt = status === TaskStatus.COMPLETED ? new Date() : null;
        }
        if (args.fixedAmount !== undefined && found.invoicedAt) {
          const next = args.fixedAmount == null ? null : new Decimal(args.fixedAmount).toFixed(2);
          const prev = found.fixedAmount == null ? null : new Decimal(found.fixedAmount).toFixed(2);
          if (next !== prev) {
            throw new ToolError('This flat fee was already invoiced and cannot be changed');
          }
        }

        if (args.projectId || args.projectNumber) {
          const targetWhere = await this.exclusiveProjectWhere(tx, user, args);
          if (!targetWhere) {
            throw new ToolError('Target project not found or no access');
          }
          const target = await tx.project.findFirst({
            where: targetWhere,
            select: { id: true },
          });
          if (!target) {
            throw new ToolError('Target project not found or no access');
          }
          data.project = { connect: { id: target.id } };
          // PO-FENCE-1b: subtasks do not cross projects (createInTx enforces a
          // same-project parent), so a cross-project MOVE must drop the child's
          // parentTaskId unless the parent already sits in the destination
          // project. Leaving it dangling is what let PO-FENCE-1 leak a moved
          // subtask to callers who cannot see the child's project. A move that
          // stays inside the task's current project never reaches this branch.
          // (parentTaskId lives on the UNCHECKED update input; `data` mixes in
          // `project`/`assignedTo` relations, which Prisma accepts in the same
          // update call.)
          if (target.id !== found.projectId) {
            let keepParent = false;
            if (found.parentTaskId) {
              // PO-CDX30-C2-R2-W5: the stored parent is re-read by raw id —
              // require it in the caller's workspace and visible to them, or
              // the move drops it (fail closed, never trust the raw id).
              const parent = await tx.task.findFirst({
                where: {
                  id: found.parentTaskId,
                  workspaceId,
                  project: this.projectWhere(user),
                },
                select: { projectId: true },
              });
              keepParent = parent?.projectId === target.id;
            }
            if (!keepParent) {
              (data as Prisma.TaskUncheckedUpdateInput).parentTaskId = null;
            }
          }
        }

        // Custom-field VALUES: validate on this tx and merge into the EXISTING
        // metadata (read-modify-write) so other metadata keys are preserved.
        if (args.customFields !== undefined) {
          const merged = await this.resolveTaskMetadata(
            tx,
            workspaceId,
            found.metadata,
            args.customFields,
          );
          if (merged !== undefined) data.metadata = merged;
        }

        const updated = await tx.task.update({
          where: { id: found.id },
          data,
          select: {
            id: true,
            projectId: true,
            title: true,
            status: true,
            priority: true,
            dueDate: true,
            recurrenceRule: true,
            estimatedHours: true,
            fixedAmount: true,
            invoicedAt: true,
            metadata: true,
            project: { select: { id: true, projectNumber: true, title: true } },
            assignedTo: { select: { id: true, firstName: true, lastName: true } },
          },
        });
        return { updated, dependencyOverrideBlockers, activeWorkspaceId: workspaceId };
      },
    );
    if (dependencyOverrideBlockers.length > 0) {
      await this.auditDependencyOverride(
        activeWorkspaceId,
        user,
        updated.id,
        updated.projectId,
        dependencyOverrideBlockers,
      );
    }
    this.logger.log(
      `MCP update_task: user=${user.email} task=${updated.id} project=${updated.project.projectNumber}`,
    );
    // PO-CDX30-B-R2-K2: never answer with a raw claim token as invoiceExternalRef.
    return redactClaimInvoiceRef(updated);
  }

  async createTask(
    user: User,
    args: {
      projectId?: string;
      projectNumber?: string;
      title: string;
      description?: string;
      type?: string;
      priority?: string;
      status?: string;
      dueDate?: string;
      assignedToId?: string;
      /**
       * Optional parent for subtasks. Validated the same way as
       * TasksService.createInTx: parent must resolve under the workspace RLS
       * tx (other workspaces are invisible → not-found) and must belong to
       * the same project as the new task (subtasks don't cross projects).
       */
      parentTaskId?: string;
      // Wave 2 pass-throughs — handled exactly as TasksService does:
      // customFields are validated against the workspace TASK definitions and
      // folded into metadata.customFields; recurrenceRule (RRULE) + estimatedHours
      // are plain columns.
      customFields?: Record<string, any>;
      recurrenceRule?: string;
      estimatedHours?: number;
      fixedAmount?: number;
    },
  ) {
    this.assertCanWrite(user);
    if (!args.projectId && !args.projectNumber) {
      throw new ToolError('Either projectId or projectNumber must be provided');
    }
    const type = normalizeTaskType(args.type) ?? 'OTHER';
    const priority = normalizeTaskPriority(args.priority) ?? 'MEDIUM';
    // Omitted status keeps the schema default (PENDING). BACKLOG is explicit.
    const status = args.status !== undefined ? normalizeTaskStatus(args.status) : undefined;
    const parentTaskId =
      args.parentTaskId !== undefined && args.parentTaskId !== null
        ? String(args.parentTaskId).trim() || undefined
        : undefined;
    const { task, projectNumber } = await this.runScoped(user, async (tx, workspaceId) => {
      const projectWhere = await this.exclusiveProjectWhere(tx, user, args);
      if (!projectWhere) {
        throw new ToolError('Project not found or no access');
      }
      const project = await tx.project.findFirst({
        where: projectWhere,
        select: { id: true, projectNumber: true },
      });
      if (!project) {
        throw new ToolError('Project not found or no access');
      }
      await this.assertGuestTaskWrite(tx, user, project.id, {
        assignedToId: args.assignedToId,
        recurrenceRule: args.recurrenceRule,
        fixedAmount: args.fixedAmount,
      });
      await this.assertAssignee(tx, workspaceId, args.assignedToId);

      // Mirror TasksService.createInTx parent validation: workspace RLS makes
      // cross-workspace parents invisible (not-found); same-project is explicit.
      let resolvedParentTaskId = parentTaskId;
      if (parentTaskId) {
        resolvedParentTaskId = (await this.resolveTaskId(tx, user, parentTaskId)) ?? undefined;
        if (!resolvedParentTaskId) {
          throw new ToolError(`Parent task with ID ${parentTaskId} not found`);
        }
        // PO-CDX30-C2-R2-W5: a full-UUID parent skips the prefix resolver's
        // visibility follow-up, so the parent read itself must require the
        // caller's workspace and project visibility.
        const parent = await tx.task.findFirst({
          where: {
            id: resolvedParentTaskId,
            workspaceId,
            project: this.projectWhere(user),
          },
          select: { id: true, projectId: true },
        });
        if (!parent) {
          throw new ToolError(`Parent task with ID ${parentTaskId} not found`);
        }
        if (parent.projectId !== project.id) {
          throw new ToolError('Parent task must belong to the same project as the subtask');
        }
      }

      // Validate + fold custom-field VALUES on the SAME workspace tx (the
      // CustomFieldsValidator contract requires the caller's tx so the
      // definitions read stays under one RLS scope). New task → no existing
      // metadata, so the base is empty.
      const metadata = await this.resolveTaskMetadata(tx, workspaceId, {}, args.customFields);
      const created = await tx.task.create({
        data: {
          workspaceId,
          projectId: project.id,
          title: args.title,
          description: args.description,
          type,
          priority,
          ...(status !== undefined ? { status } : {}),
          // Same rule as patch_task / update_task_status: arriving COMPLETED
          // means completed now, so stamp completedAt at create time.
          ...(status === 'COMPLETED' ? { completedAt: new Date() } : {}),
          dueDate: args.dueDate ? coerceDateOnly(args.dueDate) : null,
          ...(resolvedParentTaskId ? { parentTaskId: resolvedParentTaskId } : {}),
          ...(args.recurrenceRule !== undefined ? { recurrenceRule: args.recurrenceRule } : {}),
          ...(args.estimatedHours !== undefined ? { estimatedHours: args.estimatedHours } : {}),
          ...(args.fixedAmount !== undefined ? { fixedAmount: args.fixedAmount } : {}),
          ...(metadata !== undefined ? { metadata } : {}),
          createdById: user.id,
          assignedToId: args.assignedToId ?? user.id,
        },
        select: {
          id: true,
          title: true,
          status: true,
          priority: true,
          dueDate: true,
          completedAt: true,
          parentTaskId: true,
          recurrenceRule: true,
          estimatedHours: true,
          fixedAmount: true,
          metadata: true,
          project: { select: { projectNumber: true, title: true } },
        },
      });
      return { task: created, projectNumber: project.projectNumber };
    });
    this.logger.log(
      `MCP create_task: user=${user.email} project=${projectNumber} task=${task.id}` +
        (parentTaskId ? ` parent=${parentTaskId}` : ''),
    );
    return task;
  }

  /**
   * List direct subtasks of a parent task. Mirrors REST TasksService.getSubtasks:
   * parent must be visible via its project (buildVisibilityFilter); returns
   * ordered children with assignee/creator + nested comment/subtask counts.
   */
  async listTaskSubtasks(user: User, args: { taskId: string }) {
    if (!args.taskId || !String(args.taskId).trim()) {
      throw new ToolError('taskId is required');
    }
    const taskId = String(args.taskId).trim();

    const result = await this.runScoped(user, async (tx, workspaceId) => {
      const resolvedId = await this.resolveTaskId(tx, user, taskId);
      if (!resolvedId) return null;
      const parent = await tx.task.findFirst({
        where: {
          id: resolvedId,
          workspaceId,
          project: this.projectWhere(user),
        },
        select: {
          id: true,
          title: true,
          status: true,
          project: {
            select: { id: true, projectNumber: true, title: true },
          },
        },
      });
      if (!parent) {
        return null;
      }

      // PO-FENCE-1: the parent read above is fenced to the caller's visible
      // projects, but a child's parentTaskId may still point at that parent
      // after the child was MOVED to another project (update_task and the REST
      // update path do not clear parentTaskId on a cross-project move). Return
      // only children the caller can already see, ANDing the SAME project
      // visibility clause the parent read carries into the children query.
      // `AND` is used so the existing `parentTaskId` where key is never
      // overwritten. Mirrors REST TasksService.getSubtasks, which fences its
      // children with the guest scope.
      const subtasks = await tx.task.findMany({
        where: {
          parentTaskId: parent.id,
          workspaceId,
          AND: [{ project: this.projectWhere(user) }],
        },
        orderBy: [{ priority: 'desc' }, { dueDate: 'asc' }, { createdAt: 'desc' }],
        select: {
          id: true,
          title: true,
          description: true,
          type: true,
          status: true,
          priority: true,
          dueDate: true,
          completedAt: true,
          estimatedHours: true,
          parentTaskId: true,
          createdAt: true,
          updatedAt: true,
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
          // R4-S1: counts carry the workspace.
          _count: {
            select: {
              comments: { where: { workspaceId } },
              subtasks: { where: { workspaceId } },
            },
          },
        },
      });
      const blockedTaskIds = await this.loadBlockedTaskIds(
        tx,
        workspaceId,
        subtasks.map((task) => task.id),
      );

      return {
        parent: {
          id: parent.id,
          title: parent.title,
          status: parent.status,
          project: parent.project,
        },
        subtasks: subtasks.map(({ _count, ...t }) => ({
          ...t,
          commentsCount: _count.comments,
          subtasksCount: _count.subtasks,
          isBlocked: blockedTaskIds.has(t.id),
        })),
      };
    });

    if (!result) {
      throw new ToolError("Task not found or you don't have access");
    }

    return {
      parent: result.parent,
      subtasks: result.subtasks,
      count: result.subtasks.length,
    };
  }

  /**
   * Ingest candidate action items from an external agent (Meeting-Ops, etc.)
   * into the PO triage agent. Propose-only: the TriageService writes
   * TriageProposal rows for human review — no tasks/projects are created
   * here. Idempotent on (sourceType, sourceActionItemId). CLIENT-role users
   * cannot call this.
   */
  async submitCandidateActionItems(
    user: User,
    args: {
      items: Array<{
        text: string;
        owner?: string;
        sourceActionItemId?: string;
        sourceRef?: Record<string, any>;
      }>;
      sourceType?: string;
    },
  ) {
    this.assertCanWrite(user);
    if (!this.triage) {
      throw new ToolError('Triage is not enabled on this server');
    }
    const items = (args.items ?? []).map((it) => ({
      text: it.text,
      owner: it.owner,
      sourceActionItemId: it.sourceActionItemId,
      sourceType: args.sourceType,
      sourceRef: it.sourceRef,
    }));
    this.logger.log(
      `MCP submit_candidate_action_items: user=${user.email} items=${items.length} sourceType=${args.sourceType ?? 'MANUAL'}`,
    );
    // Membership-aware chokepoint (request D4 → claim → DEFAULT MEMBERSHIP),
    // identical to runScoped / @CurrentWorkspace / every other MCP write. The
    // previous resolveWorkspaceId(user, DEFAULT_WORKSPACE_ID) path forced
    // partner users whose only membership is not the env default through the
    // wrong workspace (then 403'd inside triage runForUser) — same class of bug
    // the time-tracking tools already fixed. triage.ingestCandidates
    // re-authorizes via runForUser.
    const workspaceId = await this.requireWorkspace().resolveAuthorized(
      user,
      this.requestWorkspaceId,
    );
    return this.triage.ingestCandidates(workspaceId, user, items);
  }

  async listTriageProposals(user: User, args: TriageListOptions = {}) {
    if (!this.triage) {
      throw new ToolError('Triage is not enabled on this server');
    }
    // Same gate as GET /triage/proposals: a CLIENT has no triage surface. The
    // per-project narrowing for STAFF happens inside triage.listProposals.
    if (user.role === UserRole.CLIENT) {
      throw new ForbiddenException('Triage proposals are not available to client accounts.');
    }
    const workspaceId = await this.requireWorkspace().resolveAuthorized(
      user,
      this.requestWorkspaceId,
    );
    return this.triage.listProposals(workspaceId, user, args);
  }

  async ruleTriageProposals(user: User, args: { decisions: TriageDecision[] }) {
    this.assertCanWrite(user);
    if (!this.triage) {
      throw new ToolError('Triage is not enabled on this server');
    }
    if (!Array.isArray(args?.decisions) || args.decisions.length === 0) {
      throw new ToolError('decisions must contain at least one proposal decision');
    }
    const workspaceId = await this.requireWorkspace().resolveAuthorized(
      user,
      this.requestWorkspaceId,
    );
    const decisions: TriageDecision[] = [];
    // PO-CDX30-C2 r3 R3-T1: before W2 a full proposal UUID went straight to
    // TriageService.applyDecisions, which answers a proposal it cannot see
    // PER DECISION ({ ok: false, error: 'proposal not found' }) and still
    // applies the rest of the batch. A UUID that fails the workspace check
    // gets exactly that result here (never reaching the service), so a
    // foreign proposal and a missing one stay indistinguishable and one stale
    // id does not abort the whole batch. Index -> local result.
    const missed = new Map<number, TriageDecisionResult>();
    for (const [index, decision] of args.decisions.entries()) {
      const next = { ...decision };
      if (next.proposalId) {
        try {
          next.proposalId =
            (await this.resolveDelegatedId(
              user,
              next.proposalId,
              (tx, u, v, workspaceId) => this.resolveTriageProposalId(tx, u, v, workspaceId),
              'Proposal not found or no access',
              (id) => new ExactIdMiss(id),
            )) ?? next.proposalId;
        } catch (error) {
          if (!(error instanceof ExactIdMiss)) throw error;
          // The service checks the action before it looks the proposal up.
          const action = String(next.action);
          missed.set(index, {
            id: error.id,
            ok: false,
            error:
              action === 'approve' || action === 'reject'
                ? 'proposal not found'
                : 'action must be approve or reject',
          });
          next.proposalId = error.id;
        }
      }
      if (next.targetProjectId) {
        next.targetProjectId =
          (await this.resolveDelegatedId(
            user,
            next.targetProjectId,
            (tx, u, v) => this.resolveProjectId(tx, u, v),
            'Project not found or no access',
          )) ?? next.targetProjectId;
      }
      if (next.duplicateOfTaskId) {
        next.duplicateOfTaskId =
          (await this.resolveDelegatedId(
            user,
            next.duplicateOfTaskId,
            (tx, u, v) => this.resolveTaskId(tx, u, v),
            "Task not found or you don't have access",
          )) ?? next.duplicateOfTaskId;
      }
      if (!missed.has(index)) decisions.push(next);
    }
    if (missed.size === 0) return this.triage.applyDecisions(workspaceId, user, decisions);
    // The service's batch cap counts every decision, local misses included.
    if (args.decisions.length > 200) {
      throw new BadRequestException('a maximum of 200 triage decisions is allowed');
    }
    const applied =
      decisions.length > 0 ? await this.triage.applyDecisions(workspaceId, user, decisions) : [];
    let cursor = 0;
    return args.decisions.map((_decision, index) => missed.get(index) ?? applied[cursor++]);
  }

  async updateTaskStatus(
    user: User,
    args: {
      taskId: string;
      status: string;
      force?: boolean;
      overrideDependencies?: boolean;
    },
  ) {
    this.assertCanWrite(user);
    const status = normalizeTaskStatus(args.status);
    if (!status) {
      throw new ToolError('status is required');
    }
    const dependencyOverrideRequested = args.force === true || args.overrideDependencies === true;
    const { updated, dependencyOverrideBlockers, activeWorkspaceId } = await this.runScoped(
      user,
      async (tx, workspaceId) => {
        const resolvedTaskId = await this.resolveTaskId(tx, user, args.taskId);
        if (!resolvedTaskId) {
          throw new ToolError('Task not found or no access');
        }
        const found = await tx.task.findFirst({
          where: {
            id: resolvedTaskId,
            workspaceId,
            project: this.projectWhere(user),
          },
          select: { id: true, projectId: true, status: true },
        });
        if (!found) {
          throw new ToolError('Task not found or no access');
        }
        await this.assertGuestTaskWrite(tx, user, found.projectId, {
          force: args.force,
          overrideDependencies: args.overrideDependencies,
        });

        const dependencyOverrideBlockers =
          status === TaskStatus.COMPLETED && found.status !== TaskStatus.COMPLETED
            ? await this.assertCompletionAllowed(
                tx,
                workspaceId,
                user,
                found.id,
                dependencyOverrideRequested,
              )
            : [];
        const updated = await tx.task.update({
          where: { id: found.id },
          data: {
            status,
            ...(status === TaskStatus.COMPLETED
              ? { completedAt: new Date() }
              : { completedAt: null }),
          },
          select: { id: true, projectId: true, title: true, status: true, completedAt: true },
        });
        return { updated, dependencyOverrideBlockers, activeWorkspaceId: workspaceId };
      },
    );
    if (dependencyOverrideBlockers.length > 0) {
      await this.auditDependencyOverride(
        activeWorkspaceId,
        user,
        updated.id,
        updated.projectId,
        dependencyOverrideBlockers,
      );
    }
    this.logger.log(
      `MCP update_task_status: user=${user.email} task=${updated.id} → ${updated.status}`,
    );
    return updated;
  }

  /** Add a FINISH_TO_START dependency: taskId depends on dependsOnTaskId. */
  async addTaskDependency(
    user: User,
    args: { taskId: string; dependsOnTaskId: string; type?: string },
  ) {
    this.assertCanWrite(user);
    if (!args?.taskId || !args?.dependsOnTaskId) {
      throw new ToolError('taskId and dependsOnTaskId are required');
    }
    const type = normalizeTaskDependencyType(args.type);

    return this.runScoped(user, async (tx, workspaceId) => {
      const [successorId, predecessorId] = await Promise.all([
        this.resolveTaskId(tx, user, args.taskId),
        this.resolveTaskId(tx, user, args.dependsOnTaskId),
      ]);
      if (!successorId || !predecessorId) {
        throw new ToolError('Task not found or no access');
      }
      const [successor, predecessor] = await Promise.all([
        tx.task.findFirst({
          where: { id: successorId, workspaceId, project: this.projectWhere(user) },
          select: { id: true, workspaceId: true },
        }),
        tx.task.findFirst({
          where: { id: predecessorId, workspaceId, project: this.projectWhere(user) },
          select: { id: true, workspaceId: true },
        }),
      ]);
      if (!successor || (successor.workspaceId && successor.workspaceId !== workspaceId)) {
        throw new ToolError('Task not found or no access');
      }
      if (!predecessor || (predecessor.workspaceId && predecessor.workspaceId !== workspaceId)) {
        throw new ToolError('Task not found or no access');
      }
      if (successor.id === predecessor.id) {
        throw new BadRequestException('A task cannot depend on itself');
      }
      if (await this.wouldCreateDependencyCycle(tx, workspaceId, predecessor.id, successor.id)) {
        throw new BadRequestException('This dependency would create a cycle in the task graph');
      }

      try {
        return await tx.taskDependency.create({
          data: {
            workspaceId,
            predecessorId: predecessor.id,
            successorId: successor.id,
            type,
            createdById: user.id,
          },
          include: {
            predecessor: { select: { id: true, title: true, status: true } },
            successor: { select: { id: true, title: true, status: true } },
          },
        });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw new BadRequestException('This dependency already exists between these two tasks');
        }
        throw error;
      }
    });
  }

  /** Remove a dependency after re-checking both endpoint visibility/workspace. */
  async removeTaskDependency(user: User, args: { dependencyId: string }) {
    this.assertCanWrite(user);
    if (!args?.dependencyId) {
      throw new ToolError('dependencyId is required');
    }

    return this.runScoped(user, async (tx, workspaceId) => {
      const resolvedDepId = await this.resolveDependencyId(tx, user, args.dependencyId);
      if (!resolvedDepId) {
        throw new ToolError('Dependency not found or no access');
      }
      const dependency = await tx.taskDependency.findUnique({
        where: { id: resolvedDepId, workspaceId },
        select: { id: true, workspaceId: true, predecessorId: true, successorId: true },
      });
      if (!dependency || dependency.workspaceId !== workspaceId) {
        throw new ToolError('Dependency not found or no access');
      }

      const [predecessor, successor] = await Promise.all([
        tx.task.findFirst({
          where: { id: dependency.predecessorId, workspaceId, project: this.projectWhere(user) },
          select: { id: true },
        }),
        tx.task.findFirst({
          where: { id: dependency.successorId, workspaceId, project: this.projectWhere(user) },
          select: { id: true },
        }),
      ]);
      if (!predecessor || !successor) {
        throw new ToolError('Dependency not found or no access');
      }

      await tx.taskDependency.delete({ where: { id: dependency.id } });
      return { deleted: true, dependencyId: dependency.id };
    });
  }

  /**
   * Permanently delete a task. Mirrors REST `DELETE /tasks/:id`
   * (`TasksController.remove` @Roles(UserRole.ADMIN) + `TasksService.remove`):
   * ADMIN only — not STAFF/MANAGER/CLIENT. Visibility is checked first via
   * runScoped + project filter (defense in depth; ADMIN filter is open).
   *
   * Intentional asymmetry vs `archive_project`: project hard-delete is NOT
   * exposed to agents (archive is the safe reversible alternative). Task
   * hard-delete IS exposed because REST already allows it for ADMIN and
   * agents need cleanup of mistaken creates. Projects cascade more and are
   * irreversible in ways tasks are not treated as.
   */
  async deleteTask(user: User, args: { taskId: string }) {
    this.assertAdmin(user, 'delete tasks');
    if (!args?.taskId) {
      throw new ToolError("'taskId' is required.");
    }
    const result = await this.runScoped(user, async (tx, workspaceId) => {
      const resolvedTaskId = await this.resolveTaskId(tx, user, args.taskId);
      if (!resolvedTaskId) {
        throw new ToolError('Task not found or no access');
      }
      const found = await tx.task.findFirst({
        where: {
          id: resolvedTaskId,
          workspaceId,
          project: this.projectWhere(user),
        },
        select: { id: true },
      });
      if (!found) {
        throw new ToolError('Task not found or no access');
      }
      await tx.task.delete({ where: { id: found.id } });
      return { message: 'Task deleted successfully', id: found.id };
    });
    this.logger.log(`MCP delete_task: user=${user.email} task=${result.id}`);
    return result;
  }

  async listProjectDocuments(user: User, args: { projectId?: string; projectNumber?: string }) {
    this.assertCanWrite(user); // Internal documents: clients use the curated portal.
    if (!args.projectId && !args.projectNumber) {
      throw new ToolError('Either projectId or projectNumber must be provided');
    }
    const { project, documents } = await this.runScoped(user, async (tx, workspaceId) => {
      const projectWhere = await this.exclusiveProjectWhere(tx, user, args);
      if (!projectWhere) {
        throw new ToolError('Project not found or no access');
      }
      const proj = await tx.project.findFirst({
        where: projectWhere,
        select: { id: true, projectNumber: true },
      });
      if (!proj) {
        throw new ToolError('Project not found or no access');
      }
      const docs = await tx.document.findMany({
        where: { projectId: proj.id, workspaceId },
        orderBy: { uploadedAt: 'desc' },
        select: {
          id: true,
          fileName: true,
          fileSize: true,
          mimeType: true,
          status: true,
          description: true,
          uploadedAt: true,
          uploadedBy: { select: { firstName: true, lastName: true } },
        },
      });
      return { project: proj, documents: docs };
    });
    return { project, documents, count: documents.length };
  }

  /**
   * Fetch a document's bytes from MinIO and return text content when the mime
   * type is text-friendly. For PDFs we attempt `pdf-parse` (lazy require so a
   * missing dep degrades gracefully). If extraction fails or the type is
   * binary, return `{ supported: false, downloadUrl }` for authenticated
   * retrieval through the backend.
   *
   * Output cap: 50KB of text, then truncated marker. Visibility is enforced
   * via buildVisibilityFilter on the parent project; orphan documents (no
   * project) are admin-only.
   */
  async getDocumentContent(
    user: User,
    args: { documentId?: string; fileName?: string; projectNumber?: string },
    apiBaseUrl = `/${getApiPrefix()}`,
  ) {
    this.assertCanWrite(user); // Internal documents: clients use the curated portal.
    const TEXT_CAP = 50 * 1024;

    if (!args.documentId && !(args.fileName && args.projectNumber)) {
      throw new ToolError("Provide 'documentId', or both 'fileName' and 'projectNumber'.");
    }

    // Metadata lookup runs inside the workspace tx; the MinIO byte I/O below
    // stays OUTSIDE it (B4 — never hold a DB transaction open across object
    // storage round-trips).
    // Keep the relation branch non-empty: Prisma prunes project:{} inside
    // OR for ADMIN/MANAGER, otherwise leaving only the orphan-document branch.
    const found = await this.runScoped(user, async (tx, workspaceId) => {
      const doc = await (async () => {
        if (args.documentId) {
          const documentId = await this.resolveDocumentId(tx, user, args.documentId);
          if (!documentId) return null;
          return tx.document.findFirst({
            where: {
              id: documentId,
              ...this.documentVisibilityWhere(user),
            },
          });
        }
        return tx.document.findFirst({
          where: {
            fileName: args.fileName!,
            workspaceId,
            project: {
              ...this.projectWhere(user),
              projectNumber: args.projectNumber!,
            },
          },
          orderBy: { uploadedAt: 'desc' },
        });
      })();
      if (!doc) return null;
      return { doc, keyOwned: await storageKeyOwned(tx, doc, workspaceId) };
    });

    if (!found) {
      throw new ToolError("Document not found or you don't have access");
    }
    // All workspaces share one bucket: never read a key outside this workspace.
    if (!found.keyOwned) {
      this.logger.warn(
        `MCP get_document_content: refused ${found.doc.id}, storage key outside workspace`,
      );
      throw new ToolError('Document storage key is not in this workspace');
    }
    const document = found.doc;

    // A PENDING row has no confirmed object yet (or a partial one a failed
    // PUT left behind): reading it whole would buffer unconfirmed bytes into
    // the agent's context. Refuse it.
    if (document.status === 'PENDING') {
      this.logger.warn(
        `MCP get_document_content: refused PENDING document ${document.id} (no confirmed object)`,
      );
      throw new ToolError(
        'Document upload is not confirmed yet (PENDING) - retry after upload completes',
      );
    }
    // Text extraction buffers the object whole, so it is capped far below the
    // document max: a document above MCP_CONTENT_EXTRACT_LIMIT is refused
    // (use its download URL) instead of pulled into the agent's memory.
    if ((document.fileSize ?? 0) > MCP_CONTENT_EXTRACT_LIMIT) {
      this.logger.warn(
        `MCP get_document_content: refused large document ${document.id} (${document.fileSize} > ${MCP_CONTENT_EXTRACT_LIMIT})`,
      );
      throw new ToolError(
        `Document exceeds the ${MCP_CONTENT_EXTRACT_LIMIT}-byte limit for content extraction; use its download URL`,
      );
    }

    const downloadUrl = `${apiBaseUrl}/documents/${encodeURIComponent(document.id)}/download`;
    const downloadNote =
      'Call downloadUrl with your own Authorization header in the same workspace.';

    const mime = (document.mimeType || '').toLowerCase();

    if (!isTextFriendlyMime(mime)) {
      return {
        documentId: document.id,
        fileName: document.fileName,
        mimeType: document.mimeType,
        fileSize: document.fileSize,
        supported: false,
        downloadUrl,
        note: `Text extraction is unavailable for this file type. ${downloadNote}`,
      };
    }

    let buffer: Buffer;
    try {
      const stream = await this.minio.getObjectStream(document.s3Key);
      buffer = await streamToBuffer(stream, MCP_CONTENT_EXTRACT_LIMIT);
    } catch (err) {
      this.logger.warn(
        `MCP get_document_content: stream failed for ${document.id}: ${(err as Error).message}`,
      );
      return {
        documentId: document.id,
        fileName: document.fileName,
        mimeType: document.mimeType,
        supported: false,
        downloadUrl,
        note: `Failed to read object from storage. ${downloadNote}`,
      };
    }

    let text: string | null = null;
    let extractionMode: 'utf8' | 'pdf-parse' | 'raw' = 'utf8';

    if (mime === 'application/pdf') {
      try {
        // Lazy require — pdf-parse is optional; if not installed, fall through.
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const pdfParse = require('pdf-parse');
        const parsed: any = await parsePdfWithTimeout(buffer, pdfParse);
        text = String(parsed?.text ?? '');
        extractionMode = 'pdf-parse';
      } catch (err) {
        this.logger.warn(
          `MCP get_document_content: pdf-parse unavailable or failed for ${document.id}: ${(err as Error).message}`,
        );
        return {
          documentId: document.id,
          fileName: document.fileName,
          mimeType: document.mimeType,
          fileSize: document.fileSize,
          supported: false,
          downloadUrl,
          note: `PDF text extraction is unavailable. ${downloadNote}`,
        };
      }
    } else if (mime.startsWith('text/') || mime === 'application/json') {
      text = buffer.toString('utf8');
      extractionMode = 'utf8';
    } else {
      // Office formats — emit raw bytes as utf8 best-effort. The LLM gets
      // *something* but we mark it raw so it knows the rendering may be poor.
      text = buffer.toString('utf8');
      extractionMode = 'raw';
    }

    const truncated = text.length > TEXT_CAP;
    const content = truncated ? text.slice(0, TEXT_CAP) : text;

    this.logger.log(
      `MCP get_document_content: user=${user.email} doc=${document.id} mode=${extractionMode} truncated=${truncated}`,
    );

    return {
      documentId: document.id,
      fileName: document.fileName,
      mimeType: document.mimeType,
      fileSize: document.fileSize,
      supported: true,
      extractionMode,
      truncated,
      contentLength: content.length,
      content,
      downloadUrl,
      note: downloadNote,
    };
  }

  /**
   * Ingest a new document directly via MCP. Decodes the payload (base64 for
   * binary mime types, plain text for text/*), uploads to MinIO via the
   * shared MinioService, and creates a Document row owned by the calling
   * user. Skips the staged presigned-URL flow — this is for agents that
   * already have the bytes in memory.
   *
   * Caps: 25 MB after decoding. Mime type required and must be a recognised
   * top-level type.
   */
  async uploadDocument(
    user: User,
    args: {
      projectId?: string;
      projectNumber?: string;
      fileName: string;
      content: string;
      mimeType: string;
      description?: string;
    },
  ) {
    this.assertCanWrite(user);

    if (!args.projectId && !args.projectNumber) {
      throw new ToolError("Either 'projectId' or 'projectNumber' is required.");
    }
    if (!args.fileName || !args.fileName.trim()) {
      throw new ToolError("'fileName' is required.");
    }
    if (typeof args.content !== 'string') {
      throw new ToolError("'content' must be a string (base64 for binary, plain for text).");
    }
    if (!args.mimeType || !args.mimeType.trim() || !args.mimeType.includes('/')) {
      throw new ToolError("'mimeType' is required and must look like 'type/subtype'.");
    }

    // Same-site storage renders uploaded HTML/SVG with the site's cookies:
    // refuse dangerous types by claimed mime AND file name extension before
    // any workspace lookup or bytes reach the shared bucket (parity with the
    // REST upload paths). The check runs before runScoped so a PAT with no
    // workspace claim still gets a clear 400-style refusal.
    if (isDangerousMime(args.mimeType) || isDangerousExtension(safeExtension(args.fileName))) {
      throw new ToolError(
        'File type is not allowed (browser-rendered content such as HTML or SVG is refused)',
      );
    }

    // Access check (read) inside the workspace tx, before we touch bytes.
    const project = await this.runScoped(user, async (tx, workspaceId) => {
      const projectWhere = await this.exclusiveProjectWhere(tx, user, args);
      if (!projectWhere) return null;
      const p = await tx.project.findFirst({
        where: projectWhere,
        select: { id: true, projectNumber: true },
      });
      return p ? { ...p, workspaceId } : null;
    });
    if (!project) {
      throw new ToolError('Project not found or no access');
    }

    const mime = args.mimeType.toLowerCase();
    const isText = mime.startsWith('text/') || mime === 'application/json';

    let buffer: Buffer;
    try {
      buffer = isText ? Buffer.from(args.content, 'utf8') : Buffer.from(args.content, 'base64');
    } catch (err) {
      // PO-154-P3b: never echo the raw decode error to the MCP caller (it can
      // carry payload bytes); keep the detail in the server log only.
      this.logger.warn(`MCP upload_document: content decode failed: ${(err as Error).message}`);
      throw new ToolError('Failed to decode content.');
    }

    const MAX_BYTES = 25 * 1024 * 1024;
    if (buffer.length === 0) {
      throw new ToolError('Decoded content is empty.');
    }
    if (buffer.length > MAX_BYTES) {
      throw new ToolError(`Content exceeds 25MB cap (got ${buffer.length} bytes).`);
    }

    // Server-chosen key under the resolved workspace's prefix.
    const s3Key = newDocumentKey(project.workspaceId, args.fileName);

    // MinIO byte upload runs OUTSIDE the workspace tx (B4 — no DB transaction
    // held open across object-storage I/O); the metadata write below runs back
    // inside the workspace tx and stamps the active workspaceId.
    await this.minio.uploadObject(s3Key, buffer, buffer.length, {
      'Content-Type': args.mimeType,
    });

    // Schema's DocumentStatus enum has no COMPLETED — UPLOADED is the
    // post-upload terminal state used by the existing proxy upload path.
    const document = await this.runScoped(user, (tx, workspaceId) =>
      tx.document.create({
        data: {
          workspaceId,
          projectId: project.id,
          uploadedById: user.id,
          fileName: args.fileName,
          fileSize: buffer.length,
          mimeType: args.mimeType,
          s3Key,
          s3Bucket: this.minio.getBucketName(),
          status: 'UPLOADED',
          description: args.description,
        },
        select: {
          id: true,
          fileName: true,
          fileSize: true,
          mimeType: true,
          status: true,
          description: true,
          uploadedAt: true,
        },
      }),
    );

    this.logger.log(
      `MCP upload_document: user=${user.email} project=${project.projectNumber} doc=${document.id} size=${buffer.length}`,
    );

    return {
      project: { id: project.id, projectNumber: project.projectNumber },
      document,
    };
  }

  /**
   * Patch document metadata (description, tags, display fileName). Mirrors
   * REST PATCH /documents/:id for the safe metadata surface — not storage
   * fields (s3Key / fileSize / mimeType / projectId / status), which agents
   * must not rewrite. Visibility is the same chokepoint as get_document_content
   * (project buildVisibilityFilter; orphan docs admin/manager only). CLIENT
   * users are read-only (assertCanWrite).
   */
  async updateDocument(
    user: User,
    args: {
      documentId: string;
      description?: string | null;
      tags?: string[];
      fileName?: string;
    },
  ) {
    this.assertCanWrite(user);

    if (!args.documentId || !String(args.documentId).trim()) {
      throw new ToolError("'documentId' is required.");
    }
    const documentId = String(args.documentId).trim();

    const data: Prisma.DocumentUpdateInput = {};
    if (args.description !== undefined) {
      // null / empty string both clear the description (matches Partial REST patch).
      const d = args.description;
      data.description =
        d === null || (typeof d === 'string' && d.trim() === '') ? null : String(d);
    }
    if (args.tags !== undefined) {
      if (!Array.isArray(args.tags) || args.tags.some((t) => typeof t !== 'string')) {
        throw new ToolError("'tags' must be an array of strings.");
      }
      data.tags = args.tags.map((t) => String(t));
    }
    if (args.fileName !== undefined) {
      const name = String(args.fileName ?? '').trim();
      if (!name) {
        throw new ToolError("'fileName' must be a non-empty string when provided.");
      }
      if (name.length > 500) {
        throw new ToolError("'fileName' must be at most 500 characters.");
      }
      data.fileName = name;
    }

    if (Object.keys(data).length === 0) {
      throw new ToolError(
        "Provide at least one of 'description', 'tags', or 'fileName' to update.",
      );
    }

    const updated = await this.runScoped(user, async (tx) => {
      const resolvedId = await this.resolveDocumentId(tx, user, documentId);
      if (!resolvedId) {
        throw new ToolError("Document not found or you don't have access");
      }
      const existing = await tx.document.findFirst({
        where: {
          id: resolvedId,
          ...this.documentVisibilityWhere(user),
        },
        select: { id: true },
      });
      if (!existing) {
        throw new ToolError("Document not found or you don't have access");
      }

      return tx.document.update({
        where: { id: existing.id },
        data,
        select: {
          id: true,
          projectId: true,
          fileName: true,
          fileSize: true,
          mimeType: true,
          status: true,
          description: true,
          tags: true,
          uploadedAt: true,
          updatedAt: true,
        },
      });
    });

    this.logger.log(
      `MCP update_document: user=${user.email} doc=${updated.id} fields=${Object.keys(data).join(',')}`,
    );
    return { document: updated };
  }

  /**
   * Delete a document the caller can see. Mirrors REST DELETE /documents/:id:
   * MinIO object removal runs OUTSIDE the workspace tx (B4 — no DB transaction
   * held open across object-storage I/O); the row delete runs inside a second
   * scoped tx. Visibility matches get_document_content. CLIENT users cannot.
   * MinIO failures are logged and do not block the DB delete (same as REST).
   */
  async deleteDocument(user: User, args: { documentId: string }) {
    this.assertCanWrite(user);

    if (!args.documentId || !String(args.documentId).trim()) {
      throw new ToolError("'documentId' is required.");
    }
    const documentId = String(args.documentId).trim();
    // PO-MCP-1: the delete itself is DocumentsService.remove, the method REST
    // DELETE /documents/:id calls, so storage-key ownership, the guest refusal
    // and the AuditService DELETE row cannot drift from REST again. Without
    // the service there is no delete (fail closed).
    const documents = this.documents;
    if (!documents) {
      throw new ToolError('Document deletion is not enabled on this server');
    }

    const target = await this.runScoped(user, async (tx, workspaceId) => {
      // Same gate as REST: @Roles(ADMIN, MANAGER) on the EFFECTIVE role in the
      // active workspace (runScoped re-read the caller just above).
      this.assertManagerOrAdmin(user, 'delete documents');
      const resolvedId = await this.resolveDocumentId(tx, user, documentId);
      if (!resolvedId) return null;
      const doc = await tx.document.findFirst({
        where: {
          id: resolvedId,
          ...this.documentVisibilityWhere(user),
        },
        select: { id: true },
      });
      return doc ? { id: doc.id, workspaceId } : null;
    });

    if (!target) {
      throw new ToolError("Document not found or you don't have access");
    }

    const deleted = await documents.remove(target.workspaceId, user, target.id);

    this.logger.log(
      `MCP delete_document: user=${user.email} doc=${deleted.id} file=${deleted.fileName}`,
    );
    return {
      deleted: true,
      documentId: deleted.id,
      fileName: deleted.fileName,
      projectId: deleted.projectId,
    };
  }

  async updateBillingFields(
    user: User,
    args: {
      id?: string;
      projectNumber?: string;
      invoiceNumber?: string;
      billingAmount?: number;
      amountPaid?: number | null;
      paymentStatus?: string;
      billingDate?: string;
      paymentDueDate?: string;
      paymentReceivedDate?: string;
      billingNotes?: string;
      flatFeeAmount?: number | null;
      customerOpsCustomerId?: string | null;
      contactOpsContactId?: string | null;
    },
  ) {
    this.assertCanWrite(user);
    if (!args.id && !args.projectNumber) {
      throw new ToolError('Either id or projectNumber must be provided');
    }
    // Only patch fields the caller actually passed — undefined skips the
    // column so an empty PATCH doesn't blank out fields by accident.
    const data: Prisma.ProjectUpdateInput = {};
    if (args.invoiceNumber !== undefined) data.invoiceNumber = args.invoiceNumber;
    if (args.billingAmount !== undefined) {
      if (!validInvoiceTotal(args.billingAmount)) throw new ToolError('Invalid billingAmount');
      data.billingAmount = args.billingAmount as any;
    }
    if (args.amountPaid !== undefined) data.amountPaid = args.amountPaid as any;
    if (args.paymentStatus !== undefined) {
      const status = Object.values(PaymentStatus).find((value) => value === args.paymentStatus);
      if (!status) throw new ToolError('Invalid paymentStatus');
      data.paymentStatus = status;
    }
    for (const field of ['billingDate', 'paymentDueDate', 'paymentReceivedDate'] as const) {
      const value = args[field];
      if (value === undefined) continue;
      if (value && !isDateString(value, { strict: true })) throw new ToolError(`Invalid ${field}`);
      try {
        data[field] = value ? coerceDateOnly(value) : null;
      } catch {
        throw new ToolError(`Invalid ${field}`);
      }
    }
    if (args.billingNotes !== undefined) data.billingNotes = args.billingNotes;
    if (args.flatFeeAmount !== undefined) data.flatFeeAmount = args.flatFeeAmount as any;
    if (args.customerOpsCustomerId !== undefined) {
      data.customerOpsCustomerId = args.customerOpsCustomerId;
    }
    if (args.contactOpsContactId !== undefined) data.contactOpsContactId = args.contactOpsContactId;

    const updated = await this.runScoped(user, async (tx, workspaceId) => {
      // Resolve the effective role in the addressed workspace before any project lookup.
      this.assertManagerOrAdmin(user, 'update project billing');
      if (!Object.keys(data).length) throw new ToolError('Supply at least one billing field');
      const where = await this.exclusiveProjectWhere(tx, user, args);
      if (!where) {
        throw new ToolError('Project not found or no access');
      }
      const found = await tx.project.findFirst({
        where,
        select: {
          id: true,
          projectNumber: true,
          flatFeeAmount: true,
          flatFeeInvoicedAt: true,
        },
      });
      if (!found) {
        throw new ToolError('Project not found or no access');
      }
      const amounts = await checkProjectAmounts(tx, found.id, workspaceId, args);
      if (amounts === 'missing') throw new ToolError('Project not found or no access');
      if (amounts === 'invalid') {
        throw new ToolError('Invalid payment amount or amount exceeds the invoice total');
      }
      if (args.flatFeeAmount !== undefined && found.flatFeeInvoicedAt) {
        const next = args.flatFeeAmount == null ? null : new Decimal(args.flatFeeAmount).toFixed(2);
        const previous =
          found.flatFeeAmount == null ? null : new Decimal(found.flatFeeAmount).toFixed(2);
        if (next !== previous) {
          throw new ToolError('This project flat fee was already invoiced and cannot be changed');
        }
      }
      const result = await tx.project.update({
        where: { id: found.id, workspaceId },
        data,
        select: {
          id: true,
          projectNumber: true,
          invoiceNumber: true,
          billingAmount: true,
          amountPaid: true,
          paymentStatus: true,
          billingDate: true,
          paymentDueDate: true,
          paymentReceivedDate: true,
          billingNotes: true,
          flatFeeAmount: true,
          flatFeeInvoicedAt: true,
          customerOpsCustomerId: true,
          contactOpsContactId: true,
        },
      });
      await this.projects.auditBillingChange(tx, workspaceId, user.id, found.id, data);
      return result;
    });
    this.logger.log(
      `MCP update_billing_fields: user=${user.email} project=${updated.projectNumber}`,
    );
    // PO-CDX30-B-R2-K2: same contract as update_task: no raw claim token.
    return redactClaimInvoiceRef(updated);
  }

  // ─────────────────────────────────────────────────────────────────────
  // Wave 2 tools — reporting / capacity / automations / custom-fields /
  // approvals. Each delegates to the SAME service the REST controller uses,
  // so RBAC + workspace RLS + validation are shared (one code path). Like the
  // time-tracking tools, the active workspace is resolved through the SAME
  // membership-aware chokepoint (claim → default membership) and handed to the
  // service, whose `runForUser` re-authorizes membership against it. Role gates
  // mirror the controllers' @Roles exactly.
  // ─────────────────────────────────────────────────────────────────────

  /** Wave 2 services are always wired by McpService; fail loudly if not. */
  private requireWave2(): Wave2Deps {
    if (!this.wave2) {
      throw new ToolError('Wave 2 services are not enabled on this server');
    }
    return this.wave2;
  }

  /**
   * Resolve the caller's active workspace via the membership-aware chokepoint
   * (request-addressed D4 workspace → token claim → default membership — never
   * the global default), the same id the REST `@CurrentWorkspace` resolves.
   * The delegated service then runs its own `runForUser(user, …, workspaceId)`,
   * which re-authorizes membership and pins the RLS GUC — identical to the
   * time-tracking tools.
   */
  private resolveWorkspace(user: User): Promise<string> {
    return this.requireWorkspace().resolveAuthorized(user, this.requestWorkspaceId);
  }

  /**
   * The caller's EFFECTIVE app role for this call (effective-role.ts): the
   * global role raised by their membership in the active workspace, which
   * `resolveCaller` re-reads at the start of every scoped tool call. So a
   * workspace OWNER who is STAFF globally is an ADMIN here, in this workspace
   * only, exactly as RolesGuard treats them on REST. Before the caller is
   * resolved (unit doubles, the unscoped gates) the request stamp or the
   * global role applies.
   */
  private roleOf(user: User): UserRole {
    const state = this.scopedCaller.getStore();
    const caller = state?.userId === user.id ? state.caller : null;
    if (caller) {
      return effectiveUserRole(caller.role, caller.workspaceActive ? caller.workspaceRole : null);
    }
    return effectiveRoleOf(user);
  }

  private isManagerOrAdmin(user: User): boolean {
    const role = this.roleOf(user);
    return role === UserRole.ADMIN || role === UserRole.MANAGER;
  }

  /** MANAGER/ADMIN gate — mirrors the controllers' @Roles(ADMIN, MANAGER). */
  private assertManagerOrAdmin(user: User, surface: string) {
    if (!this.isManagerOrAdmin(user)) {
      throw new ToolError(`Only ADMIN or MANAGER roles can ${surface}.`);
    }
  }

  /** ADMIN-only gate — mirrors controllers' @Roles(ADMIN), e.g. DELETE /tasks/:id. */
  private assertAdmin(user: User, surface: string) {
    if (this.roleOf(user) !== UserRole.ADMIN) {
      throw new ToolError(`Only ADMIN can ${surface}.`);
    }
  }

  /**
   * Validate + fold custom-field VALUES into TASK metadata exactly as
   * TasksService.resolveMetadataWithCustomFields does: no values supplied →
   * metadata untouched; otherwise validate against the workspace TASK
   * definitions ON THE CALLER'S tx (the validator contract requires it) and
   * merge under `metadata.customFields`, preserving other metadata keys.
   */
  private async resolveTaskMetadata(
    tx: WorkspaceTxClient,
    workspaceId: string,
    incomingMetadata: Prisma.JsonValue | null | undefined,
    customFields: Record<string, any> | undefined,
  ): Promise<Prisma.InputJsonValue | undefined> {
    if (customFields === undefined) return undefined;
    const normalized = await this.requireWave2().customFields.validateValues(
      tx,
      workspaceId,
      CustomFieldEntity.TASK,
      customFields,
    );
    const base =
      incomingMetadata && typeof incomingMetadata === 'object' && !Array.isArray(incomingMetadata)
        ? (incomingMetadata as Record<string, any>)
        : {};
    return { ...base, customFields: normalized } as Prisma.InputJsonValue;
  }

  /** PROJECT counterpart of resolveTaskMetadata (entity = PROJECT). */
  private async resolveProjectMetadata(
    tx: WorkspaceTxClient,
    workspaceId: string,
    incomingMetadata: Prisma.JsonValue | null | undefined,
    customFields: Record<string, any> | undefined,
  ): Promise<Prisma.InputJsonValue | undefined> {
    if (customFields === undefined) return undefined;
    const normalized = await this.requireWave2().customFields.validateValues(
      tx,
      workspaceId,
      CustomFieldEntity.PROJECT,
      customFields,
    );
    const base =
      incomingMetadata && typeof incomingMetadata === 'object' && !Array.isArray(incomingMetadata)
        ? (incomingMetadata as Record<string, any>)
        : {};
    return { ...base, customFields: normalized } as Prisma.InputJsonValue;
  }

  // ── Reporting ────────────────────────────────────────────────────────

  /** Portfolio health roll-up + workspace totals. Read-only (any member). */
  async getPortfolioReport(user: User, args: { organizationId?: string }) {
    const w2 = this.requireWave2();
    const res = await w2.reporting.getPortfolio(
      await this.resolveWorkspace(user),
      user,
      args?.organizationId,
    );
    this.logger.log(`MCP get_portfolio_report: user=${user.email}`);
    return res;
  }

  /**
   * Profitability (billable / cost / margin / realization). MANAGER/ADMIN only,
   * mirroring the controller's @Roles — cost + margin are internal. Optional
   * from/to ISO window.
   */
  async getProfitabilityReport(
    user: User,
    args: { from?: string; to?: string; organizationId?: string },
  ) {
    this.assertManagerOrAdmin(user, 'view the profitability report');
    const w2 = this.requireWave2();
    const res = await w2.reporting.getProfitability(await this.resolveWorkspace(user), user, {
      from: args?.from,
      to: args?.to,
      organizationId: args?.organizationId,
    });
    this.logger.log(`MCP get_profitability_report: user=${user.email}`);
    return res;
  }

  /** Throughput (tasks/projects completed by week + status). Read-only. */
  async getThroughputReport(
    user: User,
    args: { from?: string; to?: string; organizationId?: string },
  ) {
    const w2 = this.requireWave2();
    const res = await w2.reporting.getThroughput(await this.resolveWorkspace(user), user, {
      from: args?.from,
      to: args?.to,
      organizationId: args?.organizationId,
    });
    this.logger.log(`MCP get_throughput_report: user=${user.email}`);
    return res;
  }

  // ── Capacity ─────────────────────────────────────────────────────────

  /** Team capacity vs committed load. MANAGER/ADMIN only (planning surface). */
  async getTeamCapacity(user: User, args: { from?: string; to?: string }) {
    this.assertManagerOrAdmin(user, 'view team capacity');
    const w2 = this.requireWave2();
    const res = await w2.capacity.getTeamCapacity(
      await this.resolveWorkspace(user),
      user,
      args?.from,
      args?.to,
    );
    this.logger.log(`MCP get_team_capacity: user=${user.email}`);
    return res;
  }

  /** The caller's OWN capacity (any active member). 403s a non-member. */
  async getMyCapacity(user: User, args: { from?: string; to?: string }) {
    const w2 = this.requireWave2();
    const res = await w2.capacity.getMyCapacity(
      await this.resolveWorkspace(user),
      user,
      args?.from,
      args?.to,
    );
    this.logger.log(`MCP get_my_capacity: user=${user.email}`);
    return res;
  }

  // ── Automations ──────────────────────────────────────────────────────
  // The REST controller gates EVERY route ADMIN/MANAGER, so list is gated too.

  /** List automation rules. ADMIN/MANAGER. Optional trigger/enabled filter. */
  async listAutomations(user: User, args: { trigger?: string; enabled?: boolean }) {
    this.assertManagerOrAdmin(user, 'view automations');
    const w2 = this.requireWave2();
    const trigger = this.parseAutomationTrigger(args?.trigger);
    const res = await w2.automations.findAll(await this.resolveWorkspace(user), user, {
      trigger,
      enabled: typeof args?.enabled === 'boolean' ? args.enabled : undefined,
    });
    this.logger.log(`MCP list_automations: user=${user.email} count=${res.length}`);
    return { automations: res, count: res.length };
  }

  /** Create an automation rule. ADMIN/MANAGER. */
  async createAutomation(
    user: User,
    args: {
      name: string;
      trigger: string;
      conditions?: unknown[];
      actions: unknown[];
      enabled?: boolean;
    },
  ) {
    this.assertManagerOrAdmin(user, 'create automations');
    const trigger = this.parseAutomationTrigger(args?.trigger);
    if (!trigger) {
      throw new ToolError(
        `Invalid trigger. Must be one of: ${Object.values(AutomationTrigger).join(', ')}.`,
      );
    }
    if (!Array.isArray(args?.actions) || args.actions.length === 0) {
      throw new ToolError('actions is required and must be a non-empty array of { type, params }.');
    }
    const w2 = this.requireWave2();
    // The service persists conditions/actions as JSON; the REST DTO validates
    // their shape, so we pass the same {name, trigger, enabled, conditions,
    // actions} shape through.
    const res = await w2.automations.create(await this.resolveWorkspace(user), user, {
      name: args.name,
      trigger,
      enabled: args.enabled,
      conditions: args.conditions ?? [],
      actions: args.actions,
    } as any);
    this.logger.log(`MCP create_automation: user=${user.email} rule=${res.id}`);
    return res;
  }

  /** Enable/disable an automation rule. ADMIN/MANAGER. */
  async setAutomationEnabled(user: User, args: { id: string; enabled: boolean }) {
    this.assertManagerOrAdmin(user, 'update automations');
    if (!args?.id) throw new ToolError("'id' is required.");
    if (typeof args?.enabled !== 'boolean') throw new ToolError("'enabled' (boolean) is required.");
    const w2 = this.requireWave2();
    const ruleId = await this.resolveDelegatedId(
      user,
      args.id,
      (tx, u, v, workspaceId) => this.resolveAutomationId(tx, u, v, workspaceId),
      'Automation not found or no access',
      automationRuleNotFound,
    );
    const res = await w2.automations.update(await this.resolveWorkspace(user), user, ruleId!, {
      enabled: args.enabled,
    } as any);
    this.logger.log(
      `MCP set_automation_enabled: user=${user.email} rule=${ruleId} → ${args.enabled}`,
    );
    return res;
  }

  /** Delete an automation rule. ADMIN/MANAGER. */
  async deleteAutomation(user: User, args: { id: string }) {
    this.assertManagerOrAdmin(user, 'delete automations');
    if (!args?.id) throw new ToolError("'id' is required.");
    const w2 = this.requireWave2();
    const ruleId = await this.resolveDelegatedId(
      user,
      args.id,
      (tx, u, v, workspaceId) => this.resolveAutomationId(tx, u, v, workspaceId),
      'Automation not found or no access',
      automationRuleNotFound,
    );
    const res = await w2.automations.remove(await this.resolveWorkspace(user), user, ruleId!);
    this.logger.log(`MCP delete_automation: user=${user.email} rule=${ruleId}`);
    return res;
  }

  /** Coerce a trigger string to the AutomationTrigger enum (or undefined). */
  private parseAutomationTrigger(raw: string | undefined): AutomationTrigger | undefined {
    if (!raw) return undefined;
    return (AutomationTrigger as Record<string, AutomationTrigger>)[raw] ?? undefined;
  }

  // ── Custom fields ────────────────────────────────────────────────────

  /** List custom-field DEFINITIONS for an entity (TASK|PROJECT). Any member. */
  async listCustomFields(user: User, args: { entity: string }) {
    const entity = (CustomFieldEntity as Record<string, CustomFieldEntity>)[args?.entity ?? ''];
    if (!entity) {
      throw new ToolError(
        `Invalid entity. Must be one of: ${Object.values(CustomFieldEntity).join(', ')}.`,
      );
    }
    const w2 = this.requireWave2();
    const res = await w2.customFields.findAllForEntity(
      await this.resolveWorkspace(user),
      user,
      entity,
    );
    this.logger.log(
      `MCP list_custom_fields: user=${user.email} entity=${entity} count=${res.length}`,
    );
    return { entity, customFields: res, count: res.length };
  }

  // ── Approvals (staff side of the client-portal loop) ─────────────────
  // Both are STAFF surfaces (@Roles ADMIN/MANAGER/STAFF) — i.e. not clients;
  // assertCanWrite is exactly that gate (CLIENT-only rejection).

  /** List ALL approvals on a project (the requester/staff view). Staff only. */
  async listProjectApprovals(user: User, args: { projectId: string }) {
    this.assertCanWrite(user);
    if (!args?.projectId) throw new ToolError("'projectId' is required.");
    const w2 = this.requireWave2();
    const projectId = await this.resolveDelegatedId(
      user,
      args.projectId,
      (tx, u, v) => this.resolveProjectId(tx, u, v),
      'Project not found or no access',
    );
    const res = await w2.approvals.listForProject(
      await this.resolveWorkspace(user),
      user,
      projectId!,
    );
    this.logger.log(`MCP list_project_approvals: user=${user.email} project=${projectId}`);
    return res;
  }

  /**
   * Request a client approval on a document / deliverable / project. Staff only
   * (CLIENT cannot). Mirrors the staff-guarded POST /client-portal/approvals.
   */
  async requestApproval(
    user: User,
    args: {
      entityType: string;
      entityId: string;
      projectId?: string;
      approverContactId?: string;
      note?: string;
    },
  ) {
    this.assertCanWrite(user);
    const entityType = (ApprovalEntityType as Record<string, ApprovalEntityType>)[
      args?.entityType ?? ''
    ];
    if (!entityType) {
      throw new ToolError(
        `Invalid entityType. Must be one of: ${Object.values(ApprovalEntityType).join(', ')}.`,
      );
    }
    if (!args?.entityId) throw new ToolError("'entityId' is required.");
    const w2 = this.requireWave2();
    const projectId = await this.resolveDelegatedId(
      user,
      args.projectId,
      (tx, u, v) => this.resolveProjectId(tx, u, v),
      'Project not found or no access',
    );
    let entityId = args.entityId;
    if (
      entityType === ApprovalEntityType.DOCUMENT ||
      entityType === ApprovalEntityType.DELIVERABLE
    ) {
      entityId =
        (await this.resolveDelegatedId(
          user,
          args.entityId,
          (tx, u, v) => this.resolveDocumentId(tx, u, v),
          "Document not found or you don't have access",
        )) ?? args.entityId;
    } else if (entityType === ApprovalEntityType.PROJECT) {
      entityId =
        (await this.resolveDelegatedId(
          user,
          args.entityId,
          (tx, u, v) => this.resolveProjectId(tx, u, v),
          'Project not found or no access',
        )) ?? args.entityId;
    }
    const res = await w2.approvals.request(await this.resolveWorkspace(user), user, {
      entityType,
      entityId,
      projectId,
      approverContactId: args.approverContactId,
      note: args.note,
    } as any);
    this.logger.log(`MCP request_approval: user=${user.email} approval=${res.id}`);
    return res;
  }

  // ── Custom-field definitions: create ─────────────────────────────────

  /**
   * Create a custom-field DEFINITION for an entity (TASK|PROJECT). Mirrors the
   * REST POST, which is workspace-membership-gated with NO @Roles — so any
   * non-CLIENT member. CustomFieldsService.create owns validation (key
   * slugify, SELECT/MULTISELECT options requirement), the (workspaceId, entity,
   * key) uniqueness conflict, RLS, and audit.
   */
  async createCustomField(
    user: User,
    args: {
      entity: string;
      label: string;
      type: string;
      key?: string;
      options?: string[];
      required?: boolean;
      position?: number;
    },
  ) {
    this.assertCanWrite(user);
    const entity = (CustomFieldEntity as Record<string, CustomFieldEntity>)[args?.entity ?? ''];
    if (!entity) {
      throw new ToolError(
        `Invalid entity. Must be one of: ${Object.values(CustomFieldEntity).join(', ')}.`,
      );
    }
    const type = (CustomFieldType as Record<string, CustomFieldType>)[args?.type ?? ''];
    if (!type) {
      throw new ToolError(
        `Invalid type. Must be one of: ${Object.values(CustomFieldType).join(', ')}.`,
      );
    }
    if (!args?.label || !args.label.trim()) {
      throw new ToolError("'label' is required.");
    }
    const w2 = this.requireWave2();
    const res = await w2.customFields.create(await this.resolveWorkspace(user), user, {
      entity,
      label: args.label,
      type,
      key: args.key,
      options: args.options,
      required: args.required,
      position: args.position,
    } as any);
    this.logger.log(`MCP create_custom_field: user=${user.email} entity=${entity} type=${type}`);
    return res;
  }

  // ── Billing: issue invoice ───────────────────────────────────────────

  /**
   * Issue an invoice: the same rollup as a preview, then post the draft.
   * Stamps flat fees and time entries only when Accounting-Ops accepts the issue.
   */
  async issueInvoice(
    user: User,
    args: {
      projectId?: string;
      clientId?: string;
      periodStart?: string;
      periodEnd?: string;
      groupBy?: string;
    },
  ) {
    return this.createBillableDraft(user, { ...args, issue: true });
  }

  // ── Project lifecycle: archive (the safe alternative to deletion) ────

  /**
   * Archive (retire) a project by setting status=ARCHIVED — the safe,
   * reversible alternative to deletion. Project-Ops intentionally does NOT
   * expose permanent project deletion through the agent surface (a hard delete
   * is irreversible and cascades); archived projects drop out of active views
   * but are preserved. Reuses updateProjectStatus, so it shares the exact
   * visibility check + assertCanWrite gate. Un-archive via update_project_status.
   */
  async archiveProject(user: User, args: { id?: string; projectNumber?: string }) {
    return this.updateProjectStatus(user, { ...args, status: 'ARCHIVED' });
  }

  // ── Workspace member management ──────────────────────────────────────
  // Delegate to WorkspacesService, which owns the control-plane `memberships`
  // table (deliberately NON-RLS) and re-resolves the CALLER'S WorkspaceRole in
  // the target workspace for every op (OWNER/ADMIN gates + last-owner
  // protection live there, not here). The target is always the caller's ACTIVE
  // workspace — resolved through the same membership-aware chokepoint as every
  // other tool. NOTE: roles here are WORKSPACE roles
  // (VIEWER/MEMBER/MANAGER/ADMIN/OWNER), distinct from the app-level User.role.

  /** WorkspacesService is wired by McpService; fail loudly if a caller forgot it. */
  private requireWorkspaceAdmin(): WorkspacesService {
    if (!this.workspaceAdmin) {
      throw new ToolError('Workspace administration is not enabled on this server');
    }
    return this.workspaceAdmin;
  }

  /**
   * List the members of the caller's active workspace, including pending
   * invites. Any active member (WorkspacesService.listMembers requires
   * membership). Each row carries the `userKey` to pass to update_member_role /
   * remove_member.
   */
  async listMembers(user: User, _args: Record<string, never>) {
    const wa = this.requireWorkspaceAdmin();
    const res = await wa.listMembers(user, await this.resolveWorkspace(user));
    this.logger.log(`MCP list_members: user=${user.email}`);
    return res;
  }

  /**
   * Invite a member to the caller's active workspace by email. The answer is
   * always the same 202 {status:'pending'}, whether or not an account exists
   * (nothing is revealed, no link is returned); the invitee still has to
   * accept before they are a member. OWNER/ADMIN only and
   * OWNER cannot be granted here (both enforced by WorkspacesService.addMember).
   * role defaults to MEMBER.
   */
  async inviteMember(user: User, args: { email: string; role?: string }) {
    if (!args?.email || !args.email.trim()) {
      throw new ToolError("'email' is required.");
    }
    const role = args?.role
      ? (WorkspaceRole as Record<string, WorkspaceRole>)[args.role]
      : undefined;
    if (args?.role && !role) {
      throw new ToolError(
        `Invalid role. Must be one of: ${Object.values(WorkspaceRole).join(', ')}.`,
      );
    }
    const wa = this.requireWorkspaceAdmin();
    const res = await wa.addMember(user, await this.resolveWorkspace(user), {
      email: args.email,
      role,
    } as any);
    this.logger.log(`MCP invite_member: user=${user.email} invitee=${args.email}`);
    return res;
  }

  /**
   * Change a member's WORKSPACE role. OWNER only; refuses to demote the last
   * active OWNER (both enforced by WorkspacesService.updateMemberRole).
   * `userKey` identifies the target (from list_members).
   */
  async updateMemberRole(user: User, args: { userKey: string; role: string }) {
    if (!args?.userKey) throw new ToolError("'userKey' is required (get it from list_members).");
    const role = (WorkspaceRole as Record<string, WorkspaceRole>)[args?.role ?? ''];
    if (!role) {
      throw new ToolError(
        `Invalid role. Must be one of: ${Object.values(WorkspaceRole).join(', ')}.`,
      );
    }
    const wa = this.requireWorkspaceAdmin();
    const res = await wa.updateMemberRole(
      user,
      await this.resolveWorkspace(user),
      args.userKey,
      role,
    );
    this.logger.log(`MCP update_member_role: user=${user.email} target=${args.userKey} → ${role}`);
    return res;
  }

  /**
   * Remove a member from the caller's active workspace. OWNER only; refuses to
   * remove the last active OWNER (both enforced by WorkspacesService.removeMember).
   * `userKey` identifies the target (from list_members).
   */
  async removeMember(user: User, args: { userKey: string }) {
    if (!args?.userKey) throw new ToolError("'userKey' is required (get it from list_members).");
    const wa = this.requireWorkspaceAdmin();
    const res = await wa.removeMember(user, await this.resolveWorkspace(user), args.userKey);
    this.logger.log(`MCP remove_member: user=${user.email} target=${args.userKey}`);
    return res;
  }
}
