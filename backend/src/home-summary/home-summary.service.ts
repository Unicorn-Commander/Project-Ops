import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Membership,
  MembershipStatus,
  Prisma,
  TaskStatus,
  User,
  Workspace,
  WorkspaceRole,
} from '@prisma/client';
import { PrismaService, WorkspaceTxClient } from '../prisma/prisma.service';
import {
  ProjectCaller,
  projectCallerFrom,
  projectReadWhere,
} from '../common/workspace/project-visibility';
import { EXCLUDED_FROM_OPEN_WORK } from '../tasks/open-work-statuses';

export interface HomeSummaryMetric {
  label: string;
  value: number;
  href: string | null;
}

export interface HomeSummaryItem {
  title: string;
  subtitle: string | null;
  href: string | null;
  at: string | null;
  kind: string;
}

export interface HomeSummaryResponse {
  state: 'ok' | 'empty' | 'not_member';
  updatedAt: string;
  metrics: HomeSummaryMetric[];
  items: HomeSummaryItem[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_UI_URL = 'https://projectops.unicorncommander.ai';

/**
 * Read-only Home summary (HOME SUMMARY CONTRACT v1 + v1.1 role scope).
 *
 * Resolves `workspace` (by workspaces.id OR the Ops-Center orgId column,
 * exactly one match) and `email` (trimmed, case-insensitive, exactly one
 * active user who is an ACTIVE member), then answers with that person's
 * numbers under the role scope of CONTRACT v1.1:
 *  - OWNER / ADMIN: workspace totals;
 *  - MEMBER (and MANAGER, conservatively): only rows assigned to them;
 *  - VIEWER: what the app's own project-visibility rule already lets them
 *    read (projectReadWhere — may be nothing);
 *  - GUEST: no summary (not in the contract) -> not_member, fail closed.
 *
 * Task reads run inside prisma.withWorkspace so the RLS GUC is set (tasks is
 * an RLS-scoped table). Nothing here writes.
 */
@Injectable()
export class HomeSummaryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async summary(workspaceValue: string, email: string): Promise<HomeSummaryResponse> {
    const computedAt = new Date();
    const notMember = (): HomeSummaryResponse => ({
      state: 'not_member',
      updatedAt: computedAt.toISOString(),
      metrics: [],
      items: [],
    });

    // Workspace: id OR Ops-Center org id; exactly one workspace must match.
    const workspaces = await this.prisma.workspace.findMany({
      where: { OR: [{ id: workspaceValue }, { orgId: workspaceValue }] },
    });
    if (workspaces.length !== 1) return notMember();
    const workspace = workspaces[0];
    if (workspace.status !== 'active') return notMember();

    // Person: exactly one user for the (trimmed, case-insensitive) email,
    // active, and an ACTIVE member of this workspace. Never say which failed.
    const people = await this.prisma.user.findMany({
      where: { email: { equals: email, mode: 'insensitive' } },
    });
    if (people.length !== 1) return notMember();
    const person = people[0];
    if (!person.isActive) return notMember();

    const userKey = person.keycloakId ?? person.id;
    const membership = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey, workspaceId: workspace.id } },
    });
    if (!membership || membership.status !== MembershipStatus.ACTIVE) return notMember();
    if (membership.role === WorkspaceRole.GUEST) return notMember();

    const { where: scopeWhere, listHref } = this.scopeFor(person, workspace, membership);
    const ui = this.uiUrl();

    // BACKLOG is filed work, not open work (open-work-statuses.ts); the same
    // exclusion the app's own open-work and overdue reads use.
    const openWhere = { ...scopeWhere, status: { notIn: [...EXCLUDED_FROM_OPEN_WORK] } };
    const weekEnd = new Date(computedAt.getTime() + 7 * DAY_MS);
    const dayStart = Date.UTC(
      computedAt.getUTCFullYear(),
      computedAt.getUTCMonth(),
      computedAt.getUTCDate(),
    );
    const completedTodayWhere = {
      ...scopeWhere,
      status: TaskStatus.COMPLETED,
      completedAt: { gte: new Date(dayStart), lt: new Date(dayStart + DAY_MS) },
    };
    const fencedOpenWhere: Prisma.TaskWhereInput = {
      AND: [openWhere, { project: { workspaceId: workspace.id } }],
    };
    const fencedCompletedTodayWhere: Prisma.TaskWhereInput = {
      AND: [completedTodayWhere, { project: { workspaceId: workspace.id } }],
    };

    const [open, dueThisWeek, overdue, completedToday, rows] = await this.prisma.withWorkspace(
      workspace.id,
      userKey,
      (tx: WorkspaceTxClient) =>
        Promise.all([
          tx.task.count({ where: fencedOpenWhere }),
          tx.task.count({
            where: { AND: [fencedOpenWhere, { dueDate: { gte: computedAt, lt: weekEnd } }] },
          }),
          tx.task.count({ where: { AND: [fencedOpenWhere, { dueDate: { lt: computedAt } }] } }),
          tx.task.count({ where: fencedCompletedTodayWhere }),
          tx.task.findMany({
            where: fencedOpenWhere,
            orderBy: { dueDate: { sort: 'asc', nulls: 'last' } },
            take: 5,
            select: {
              id: true,
              title: true,
              dueDate: true,
              project: { select: { title: true } },
            },
          }),
        ]),
    );

    const items: HomeSummaryItem[] = rows.map((row) => ({
      title: row.title,
      subtitle: row.project?.title ?? null,
      href: `${ui}/dashboard/tasks/${row.id}`,
      at: row.dueDate ? row.dueDate.toISOString() : null,
      kind: 'task',
    }));

    const metrics: HomeSummaryMetric[] = [
      { label: 'Open tasks assigned to you', value: open, href: listHref },
      { label: 'Due this week', value: dueThisWeek, href: listHref },
      { label: 'Overdue', value: overdue, href: listHref },
      { label: 'Completed today', value: completedToday, href: listHref },
    ];

    const nothing = items.length === 0 && metrics.every((metric) => metric.value === 0);
    return {
      state: nothing ? 'empty' : 'ok',
      updatedAt: computedAt.toISOString(),
      metrics,
      items,
    };
  }

  /**
   * CONTRACT v1.1 role scope. OWNER/ADMIN: workspace totals. MEMBER/MANAGER:
   * only their own rows. VIEWER: the app's own project-visibility rule, so a
   * number never shows what the app UI hides from that viewer.
   */
  private scopeFor(
    person: User,
    workspace: Workspace,
    membership: Membership,
  ): { where: Record<string, unknown>; listHref: string } {
    const ui = this.uiUrl();
    if (membership.role === WorkspaceRole.OWNER || membership.role === WorkspaceRole.ADMIN) {
      // The workspace task board (no /dashboard/tasks list page exists).
      return { where: { workspaceId: workspace.id }, listHref: `${ui}/dashboard/kanban` };
    }
    if (membership.role === WorkspaceRole.VIEWER) {
      const caller: ProjectCaller = projectCallerFrom(
        person,
        {
          role: membership.role,
          status: membership.status,
          workspace: { status: workspace.status },
        },
        true,
      );
      return {
        where: { workspaceId: workspace.id, project: projectReadWhere(caller) },
        listHref: `${ui}/dashboard/my-tasks`,
      };
    }
    return {
      where: { workspaceId: workspace.id, assignedToId: person.id },
      listHref: `${ui}/dashboard/my-tasks`,
    };
  }

  /** The app's own public UI URL (never localhost; existing env FRONTEND_URL). */
  private uiUrl(): string {
    return (this.config.get<string>('FRONTEND_URL') || DEFAULT_UI_URL).replace(/\/$/, '');
  }
}
