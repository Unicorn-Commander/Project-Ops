import { Injectable, Logger } from '@nestjs/common';
import { PrismaService, WorkspaceTxClient } from '../prisma/prisma.service';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { ProjectStatus, User, UserRole, Prisma } from '@prisma/client';
import { effectiveRoleOf, isEffectiveManagerOrAdmin } from '../common/workspace/effective-role';
import { withProjectQuote } from '../common/serializers/client-metadata';
import {
  addCalendarDays,
  businessDateForInstant,
  businessMonthBoundsUtc,
  dateOnlyToUtcDate,
} from '../common/time/business-time';

function upcomingDueDateBounds(now: Date, days: number) {
  const startDate = businessDateForInstant(now);
  const endDate = addCalendarDays(startDate, days);
  return {
    gte: dateOnlyToUtcDate(startDate),
    lt: dateOnlyToUtcDate(addCalendarDays(endDate, 1)),
  };
}

/**
 * Dashboard aggregates: overview counts, project statistics, due-date lists,
 * per-user activity, recent system activity, and monthly rollups.
 *
 * SUITE TENANCY (Phase 2, B7): every batch of reads runs inside a single
 * `WorkspaceContextService.runForUser(user, tx => ..., workspaceId)` so the DB
 * RLS GUC scopes the scoped tables (projects/documents/comments/audit_logs) to
 * the active workspace. ALL DB access goes through the passed `tx`, never
 * `this.prisma` — and each `Promise.all` batch is moved INSIDE one runForUser
 * callback so the whole aggregate is computed under one workspace-pinned
 * transaction (R4: a Promise.all left outside the tx would run unscoped). The
 * `users` table is intentionally NOT workspace-scoped (not in scoped_tables), so
 * the admin/manager user-count simply runs through `tx` alongside the rest of
 * its batch.
 *
 * RBAC (buildRoleBasedWhere) is a SEPARATE concern from tenancy and is left as
 * is: it narrows by role (CLIENT/STAFF) within whatever workspace RLS already
 * fenced. Additive + inert while PROJECT_OPS_TENANCY_ENABLED is off (membership
 * resolution is a no-op and withWorkspace runs under the BYPASSRLS owner
 * connection).
 */
@Injectable()
export class DashboardService {
  private readonly logger = new Logger(DashboardService.name);

  constructor(
    private prisma: PrismaService,
    private readonly workspaceContext: WorkspaceContextService,
  ) {}

  /**
   * Number of users holding an ACTIVE membership in `workspaceId`.
   *
   * `users` has no workspaceId column and no RLS policy, so it is the one
   * table in this aggregate that the workspace-pinned `tx` does NOT fence.
   * Tenancy for users lives in `memberships` (userKey == keycloakId, or the
   * local id for non-SSO users), so the count goes through that join.
   */
  private async countWorkspaceUsers(tx: WorkspaceTxClient, workspaceId: string): Promise<number> {
    const members = await tx.membership.findMany({
      where: { workspaceId, status: 'ACTIVE' },
      select: { userKey: true },
    });
    if (members.length === 0) return 0;
    const keys = members.map((m) => m.userKey);
    return tx.user.count({
      where: { OR: [{ keycloakId: { in: keys } }, { id: { in: keys } }] },
    });
  }

  async getOverview(workspaceId: string, user: User) {
    // PO-B93-3: pin workspaceId in every where clause. The RLS GUC already
    // fences the query to this workspace, but the explicit filter keeps the
    // intent obvious and protects against RLS misconfiguration.
    const roleWhere = { ...this.buildRoleBasedWhere(user), workspaceId };
    const dueDateBounds = upcomingDueDateBounds(new Date(), 7);

    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const [
          totalProjects,
          totalUsers,
          totalDocuments,
          activeProjects,
          completedProjects,
          upcomingDeadlines,
        ] = await Promise.all([
          tx.project.count({ where: roleWhere }),
          // Only admins and managers see the user count. The `users` table is
          // NOT workspace-scoped and carries no RLS policy, so a bare
          // `tx.user.count()` returns the INSTANCE-WIDE total and leaks the
          // size of every other tenant. Count through the memberships join for
          // the workspace this request already resolved.
          isEffectiveManagerOrAdmin(user)
            ? this.countWorkspaceUsers(tx, workspaceId)
            : Promise.resolve(0),
          tx.document.count({ where: { workspaceId, project: roleWhere } }),
          tx.project.count({
            where: {
              ...roleWhere,
              status: {
                in: [ProjectStatus.NEW, ProjectStatus.IN_PROGRESS, ProjectStatus.UNDER_REVIEW],
              },
            },
          }),
          tx.project.count({
            where: { ...roleWhere, status: ProjectStatus.COMPLETED },
          }),
          tx.project.count({
            where: {
              ...roleWhere,
              dueDate: dueDateBounds,
              status: { not: ProjectStatus.COMPLETED },
            },
          }),
        ]);

        return {
          totalProjects,
          totalUsers,
          totalDocuments,
          activeProjects,
          completedProjects,
          upcomingDeadlines,
        };
      },
      workspaceId,
    );
  }

  /**
   * Lightweight status/priority COUNTS for the dashboard charts.
   *
   * Replaces the frontend anti-pattern of fetching `?limit=1000` projects just
   * to bucket them client-side: the aggregation runs in the DB via `groupBy`
   * (workspace-scoped through the RLS `tx`, role-narrowed like every other
   * dashboard read) and returns only the counts. Shape mirrors the `byStatus` /
   * `byPriority` arrays already produced by `getProjectStatistics` so the
   * frontend can swap the data source without reshaping.
   */
  async getProjectBreakdown(workspaceId: string, user: User) {
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const [byStatus, byPriority] = await Promise.all([
          this.getProjectsByStatus(tx, workspaceId, user),
          this.getProjectsByPriority(tx, workspaceId, user),
        ]);

        return { byStatus, byPriority };
      },
      workspaceId,
    );
  }

  async getProjectStatistics(workspaceId: string, user: User) {
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const [byStatus, byPriority, recentProjects] = await Promise.all([
          this.getProjectsByStatus(tx, workspaceId, user),
          this.getProjectsByPriority(tx, workspaceId, user),
          this.getRecentProjects(tx, workspaceId, 10, user),
        ]);

        return {
          byStatus,
          byPriority,
          recentProjects,
        };
      },
      workspaceId,
    );
  }

  /**
   * Helper: runs through the caller's workspace `tx`. Callers must already be
   * inside a runForUser callback (see getProjectStatistics).
   * PO-B93-3: pins workspaceId in the where clause (RLS already fences the
   * query, but the explicit filter keeps the intent obvious).
   */
  async getProjectsByStatus(tx: WorkspaceTxClient, workspaceId: string, user: User) {
    const roleWhere = { ...this.buildRoleBasedWhere(user), workspaceId };

    const stats = await tx.project.groupBy({
      by: ['status'],
      where: roleWhere,
      _count: true,
    });

    return stats.map((stat) => ({
      status: stat.status,
      count: stat._count,
    }));
  }

  /**
   * Helper: runs through the caller's workspace `tx`. Callers must already be
   * inside a runForUser callback (see getProjectStatistics).
   * PO-B93-3: pins workspaceId in the where clause (RLS already fences the
   * query, but the explicit filter keeps the intent obvious).
   */
  async getProjectsByPriority(tx: WorkspaceTxClient, workspaceId: string, user: User) {
    const roleWhere = { ...this.buildRoleBasedWhere(user), workspaceId };

    const stats = await tx.project.groupBy({
      by: ['priority'],
      where: roleWhere,
      _count: true,
    });

    return stats.map((stat) => ({
      priority: stat.priority,
      count: stat._count,
    }));
  }

  /**
   * Helper: runs through the caller's workspace `tx`. Callers must already be
   * inside a runForUser callback (see getProjectStatistics).
   * PO-B93-3: pins workspaceId in the where clause (RLS already fences the
   * query, but the explicit filter keeps the intent obvious).
   */
  async getRecentProjects(
    tx: WorkspaceTxClient,
    workspaceId: string,
    limit: number = 10,
    user: User,
  ) {
    const roleWhere = { ...this.buildRoleBasedWhere(user), workspaceId };

    const projects = await tx.project.findMany({
      where: roleWhere,
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: {
        createdBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
          },
        },
        assignedTo: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
          },
        },
        _count: {
          select: {
            documents: { where: { workspaceId } },
            comments: { where: { workspaceId } },
          },
        },
      },
    });

    // Same CLIENT-role mask as the REST project list: strip commercial columns
    // + quote foreign ids. These full-row summaries are CLIENT-reachable.
    return projects.map((p) => withProjectQuote(p, user));
  }

  async getUpcomingDueDates(workspaceId: string, days: number = 7, user: User) {
    // PO-B93-3: pin workspaceId in the where clause (RLS already fences the
    // query, but the explicit filter keeps the intent obvious).
    const roleWhere = { ...this.buildRoleBasedWhere(user), workspaceId };
    const dueDateBounds = upcomingDueDateBounds(new Date(), days);

    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const projects = await tx.project.findMany({
          where: {
            ...roleWhere,
            dueDate: dueDateBounds,
            status: { not: ProjectStatus.COMPLETED },
          },
          orderBy: { dueDate: 'asc' },
          include: {
            createdBy: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
              },
            },
            assignedTo: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
              },
            },
          },
        });

        // Same CLIENT-role mask as the REST project list.
        return projects.map((p) => withProjectQuote(p, user));
      },
      workspaceId,
    );
  }

  async getUserActivity(workspaceId: string, user: User) {
    const userId = user.id;
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        // PO-B93-3: pin workspaceId in every where clause (RLS already fences
        // the query, but the explicit filter keeps the intent obvious).
        const [createdProjects, assignedProjects, comments, documents] = await Promise.all([
          tx.project.count({ where: { workspaceId, createdById: userId } }),
          tx.project.count({ where: { workspaceId, assignedToId: userId } }),
          tx.comment.count({ where: { workspaceId, authorId: userId } }),
          tx.document.count({ where: { workspaceId, uploadedById: userId } }),
        ]);

        return {
          createdProjects,
          assignedProjects,
          comments,
          documents,
        };
      },
      workspaceId,
    );
  }

  async getRecentActivity(workspaceId: string, user: User, limit: number = 20) {
    return this.workspaceContext.runForUser(
      user,
      (tx) =>
        tx.auditLog.findMany({
          // PO-B93-3: pin workspaceId in the where clause (RLS already fences
          // the query, but the explicit filter keeps the intent obvious).
          where: {
            AND: [{ workspaceId }, { OR: [{ projectId: null }, { project: { workspaceId } }] }],
          },
          take: limit,
          orderBy: { timestamp: 'desc' },
          include: {
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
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
      workspaceId,
    );
  }

  async getMonthlyStats(workspaceId: string, user: User, year: number, month: number) {
    const monthBounds = businessMonthBoundsUtc(year, month);
    const startDate = monthBounds.from;
    const endDateExclusive = new Date(monthBounds.to.getTime() + 1);

    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        // PO-B93-3: pin workspaceId in every where clause (RLS already fences
        // the query, but the explicit filter keeps the intent obvious).
        const [projectsCreated, projectsCompleted, documentsUploaded, commentsPosted] =
          await Promise.all([
            tx.project.count({
              where: {
                workspaceId,
                createdAt: {
                  gte: startDate,
                  lt: endDateExclusive,
                },
              },
            }),
            tx.project.count({
              where: {
                workspaceId,
                completedAt: {
                  gte: startDate,
                  lt: endDateExclusive,
                },
              },
            }),
            tx.document.count({
              where: {
                workspaceId,
                uploadedAt: {
                  gte: startDate,
                  lt: endDateExclusive,
                },
              },
            }),
            tx.comment.count({
              where: {
                workspaceId,
                createdAt: {
                  gte: startDate,
                  lt: endDateExclusive,
                },
              },
            }),
          ]);

        return {
          year,
          month,
          projectsCreated,
          projectsCompleted,
          documentsUploaded,
          commentsPosted,
        };
      },
      workspaceId,
    );
  }

  /**
   * Build where clause based on user role for row-level security.
   *
   * This is RBAC, NOT workspace tenancy: it narrows by the acting user's role
   * (CLIENT sees own-created, STAFF sees assigned, ADMIN/MANAGER see all) WITHIN
   * the workspace the RLS GUC has already fenced. The role is the EFFECTIVE
   * one in the active workspace (effective-role.ts): a workspace OWNER who is
   * STAFF globally keeps the workspace-wide totals, deadlines and activity.
   */
  private buildRoleBasedWhere(user: User): Prisma.ProjectWhereInput {
    const role = effectiveRoleOf(user);
    if (role === UserRole.CLIENT) {
      return { createdById: user.id };
    } else if (role === UserRole.STAFF) {
      return { assignedToId: user.id };
    }
    // ADMIN and MANAGER see all projects
    return {};
  }
}
