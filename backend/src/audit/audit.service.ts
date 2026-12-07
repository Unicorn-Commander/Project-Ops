import { Injectable, Logger } from '@nestjs/common';
import { PrismaService, WorkspaceTxClient } from '../prisma/prisma.service';
import { redactError } from '../common/logging/redact-error';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { CreateAuditLogDto } from './dto/create-audit-log.dto';
import { AuditLog, Prisma, User } from '@prisma/client';

/**
 * PO-SILENT-4: process-local count of lost (standalone) audit-log writes.
 * Exported so a spec can assert the counter moves; reset between tests.
 */
export let AUDIT_LOG_FAILURES = 0;

/** Test-only: clear the lost-audit-row counter between specs. */
export function resetAuditLogFailuresForTests(): void {
  AUDIT_LOG_FAILURES = 0;
}

/**
 * F92-16: hard page cap for the unbounded audit reads (findByProject,
 * findByResource). Newest-first, so the cap keeps the freshest rows; a
 * caller that needs more pages through the paginated findAll endpoint.
 */
export const AUDIT_READ_PAGE_CAP = 500;

/**
 * Audit log store + read surface.
 *
 * SUITE TENANCY (Phase 2, B8): every audit-log READ runs inside
 * `WorkspaceContextService.runForUser(user, tx => ..., workspaceId)` so the DB
 * RLS GUC scopes it to the active workspace; all read DB access goes through the
 * passed `tx`, never `this.prisma`. `audit_logs` is one of the 9 RLS-scoped
 * wire-through tables (workspaceId column + index + workspace_isolation policy).
 *
 * The `log()` WRITE path has two shapes.
 *
 * - The caller already holds the workspace transaction (`tx`). The insert runs
 *   on that `tx`. This is required when `projectId` or `userId` was inserted
 *   in the same transaction and is not committed yet. `runInWorkspace` checks
 *   out a second pooled connection; Postgres then rejects the row with
 *   `audit_logs_projectId_fkey` / `audit_logs_userId_fkey` because the parent
 *   is invisible. The caller's `withWorkspace` already set the RLS GUCs, so a
 *   second transaction is neither needed nor safe. A failure on `tx` is
 *   rethrown: a failed statement aborts that transaction, and returning null
 *   would leave the caller running on a dead tx.
 *
 * - No `tx`. The create runs inside the DTO's workspace GUC via
 *   `runInWorkspace`, so the row satisfies the RLS WITH CHECK under the
 *   NOBYPASSRLS runtime role. (The original A1 note assumed a BYPASSRLS owner
 *   connection — the runtime flipped to project_ops_app on 2026-06-09 and bare
 *   creates were silently rejected by WITH CHECK until this fix; the catch's
 *   never-throw contract hid it. 0 rows landed 06-09→06-10.) A DTO without a
 *   workspaceId falls back to a bare create: correct while tenancy is off
 *   (owner connection), and correctly fail-closed (logged, never thrown) if a
 *   future unstamped caller appears under RLS. Callers that audit after their
 *   own commit (comments, approvals) use this shape; the parent row is already
 *   visible, so the foreign key holds.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  private requireWorkspace(workspaceId: string): void {
    if (!workspaceId?.trim()) throw new Error('Audit reads require a non-empty workspaceId');
  }

  constructor(
    private prisma: PrismaService,
    private readonly workspaceContext: WorkspaceContextService,
  ) {}

  async log(
    createAuditLogDto: CreateAuditLogDto,
    tx?: WorkspaceTxClient,
  ): Promise<AuditLog | null> {
    try {
      // Under the NOBYPASSRLS runtime role the WITH CHECK policy requires the
      // row's workspaceId to equal the GUC. A caller-supplied `tx` already has
      // that GUC (withWorkspace set it) and can see rows this transaction has
      // inserted but not committed. Otherwise runInWorkspace opens that scope
      // on a new connection. It performs no membership check: audit is a
      // system write, already authorized by the calling request.
      // PO-MASS-4: pick the audit columns explicitly, like email.service's
      // saveConfig/updateConfig do. Handing the whole DTO to `data` lets any
      // extra key a caller passes (real column or not) ride into the create;
      // id and timestamp must stay under the database defaults only.
      const data: Prisma.AuditLogUncheckedCreateInput = {
        workspaceId: createAuditLogDto.workspaceId,
        userId: createAuditLogDto.userId,
        projectId: createAuditLogDto.projectId,
        action: createAuditLogDto.action,
        resource: createAuditLogDto.resource,
        resourceId: createAuditLogDto.resourceId,
        details: createAuditLogDto.details,
        ipAddress: createAuditLogDto.ipAddress,
        userAgent: createAuditLogDto.userAgent,
      };

      const auditLog = tx
        ? await tx.auditLog.create({ data })
        : createAuditLogDto.workspaceId
          ? await this.workspaceContext.runInWorkspace(
              createAuditLogDto.workspaceId,
              createAuditLogDto.userId ?? '',
              (inner) => inner.auditLog.create({ data }),
            )
          : await this.prisma.auditLog.create({ data });

      this.logger.debug(
        `Audit log created: ${createAuditLogDto.action} on ${createAuditLogDto.resource}`,
      );

      return auditLog;
    } catch (error) {
      // PO-SILENT-4: a lost audit row must be a loud, countable event, not a
      // quiet null. ERROR with the action name and a process-local counter so
      // an operator greps one line and sees how many rows were lost. (The repo
      // has no generic counter for service failures; the MCP surface keeps its
      // own metrics, so this is a process-local counter like mcp.metrics.ts.)
      // The user's request still succeeds: the audit write is best-effort.
      AUDIT_LOG_FAILURES++;
      this.logger.error(
        `Audit log write failed (lost row): action=${createAuditLogDto.action} ` +
          `resource=${createAuditLogDto.resource} resourceId=${createAuditLogDto.resourceId} ` +
          `lostSoFar=${AUDIT_LOG_FAILURES} ${redactError(error)}`,
      );
      // A failed statement aborts `tx`. Swallowing it would let the caller
      // continue and then fail with "current transaction is aborted".
      if (tx) throw error;
      // Standalone writes must not break a request whose own work already
      // committed (or never shared this transaction).
      return null;
    }
  }

  async findAll(
    workspaceId: string,
    user: User,
    params?: {
      skip?: number;
      take?: number;
      where?: Prisma.AuditLogWhereInput;
      orderBy?: Prisma.AuditLogOrderByWithRelationInput;
    },
  ): Promise<{ logs: AuditLog[]; total: number }> {
    this.requireWorkspace(workspaceId);
    const { skip, take, where, orderBy } = params || {};

    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        // PO-B93-3: pin workspaceId in the where clause so a caller cannot
        // widen the RLS scope by omitting it from the where input. The GUC
        // still enforces the same boundary, but an explicit filter makes the
        // intent obvious and protects against RLS misconfiguration.
        const effectiveWhere: Prisma.AuditLogWhereInput = {
          ...(where ?? {}),
          workspaceId,
          // Prisma cannot filter a singular relation inside `include`. Exclude
          // malformed A logs linked to a B project before loading the relation.
          AND: [
            ...(Array.isArray(where?.AND) ? where.AND : where?.AND ? [where.AND] : []),
            { OR: [{ projectId: null }, { project: { is: { workspaceId } } }] },
          ],
        };
        const [logs, total] = await Promise.all([
          tx.auditLog.findMany({
            skip,
            take,
            where: effectiveWhere,
            orderBy,
            include: {
              user: {
                select: {
                  id: true,
                  email: true,
                  firstName: true,
                  lastName: true,
                },
              },
              project: {
                select: {
                  id: true,
                  projectNumber: true,
                  title: true,
                },
              },
            },
          }),
          tx.auditLog.count({ where: effectiveWhere }),
        ]);

        return { logs, total };
      },
      workspaceId,
    );
  }

  async findByUser(
    workspaceId: string,
    user: User,
    userId: string,
    limit: number = 50,
  ): Promise<AuditLog[]> {
    this.requireWorkspace(workspaceId);
    return this.workspaceContext.runForUser(
      user,
      (tx) =>
        tx.auditLog.findMany({
          where: {
            userId,
            workspaceId,
            OR: [{ projectId: null }, { project: { is: { workspaceId } } }],
          },
          orderBy: { timestamp: 'desc' },
          take: limit,
          include: {
            project: {
              select: {
                id: true,
                projectNumber: true,
                title: true,
              },
            },
          },
        }),
      workspaceId,
    );
  }

  async findByProject(workspaceId: string, user: User, projectId: string): Promise<AuditLog[]> {
    this.requireWorkspace(workspaceId);
    return this.workspaceContext.runForUser(
      user,
      (tx) =>
        tx.auditLog.findMany({
          where: { projectId, workspaceId },
          orderBy: { timestamp: 'desc' },
          take: AUDIT_READ_PAGE_CAP,
          include: {
            user: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        }),
      workspaceId,
    );
  }

  async findByResource(
    workspaceId: string,
    user: User,
    resource: string,
    resourceId: string,
  ): Promise<AuditLog[]> {
    this.requireWorkspace(workspaceId);
    return this.workspaceContext.runForUser(
      user,
      (tx) =>
        tx.auditLog.findMany({
          where: {
            workspaceId,
            resource,
            resourceId,
          },
          orderBy: { timestamp: 'desc' },
          take: AUDIT_READ_PAGE_CAP,
          include: {
            user: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        }),
      workspaceId,
    );
  }

  async getStatsByAction(
    workspaceId: string,
    user: User,
    startDate?: Date,
    endDate?: Date,
  ): Promise<any> {
    this.requireWorkspace(workspaceId);
    const where: Prisma.AuditLogWhereInput = { workspaceId };

    if (startDate || endDate) {
      where.timestamp = {
        ...(startDate ? { gte: startDate } : {}),
        ...(endDate ? { lte: endDate } : {}),
      };
    }

    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const stats = await tx.auditLog.groupBy({
          by: ['action'],
          where,
          _count: true,
        });

        return stats.reduce((acc, stat) => {
          acc[stat.action] = stat._count;
          return acc;
        }, {});
      },
      workspaceId,
    );
  }

  async getStatsByResource(
    workspaceId: string,
    user: User,
    startDate?: Date,
    endDate?: Date,
  ): Promise<any> {
    this.requireWorkspace(workspaceId);
    const where: Prisma.AuditLogWhereInput = { workspaceId };

    if (startDate || endDate) {
      where.timestamp = {
        ...(startDate ? { gte: startDate } : {}),
        ...(endDate ? { lte: endDate } : {}),
      };
    }

    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const stats = await tx.auditLog.groupBy({
          by: ['resource'],
          where,
          _count: true,
        });

        return stats.reduce((acc, stat) => {
          acc[stat.resource] = stat._count;
          return acc;
        }, {});
      },
      workspaceId,
    );
  }
}
