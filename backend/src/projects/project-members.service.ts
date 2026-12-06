import { assertWebAppChange } from '../auth/web-app-session';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { MembershipStatus, ProjectRole, User, UserRole, WorkspaceRole } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { WorkspaceTxClient } from '../prisma/prisma.service';
import { MembershipService } from '../common/workspace/membership.service';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import {
  isGuest,
  ProjectCaller,
  projectReadWhere,
  projectRoleOf,
  resolveProjectCaller,
} from '../common/workspace/project-visibility';
import { AddProjectMemberDto } from './dto/project-member.dto';

const WORKSPACE_MANAGEMENT_ROLES: readonly WorkspaceRole[] = [
  WorkspaceRole.OWNER,
  WorkspaceRole.ADMIN,
  WorkspaceRole.MANAGER,
];

/** The one answer a guest manager gets for anyone they may not attach. */
export const GUEST_ATTACH_REFUSED =
  'A project guest can add only someone who is already on one of their projects.';

/**
 * Who is on ONE project (`project_members`), and the minimal API to change it
 * (task ed38db55, step a). Inviting someone who is not in the workspace yet is
 * the invitation flow, a later step: adding such a person answers 400 here.
 *
 * Reading the list follows the project visibility rule. Changing it needs a
 * workspace OWNER / ADMIN / MANAGER, a global ADMIN / MANAGER, or a
 * PROJECT_MANAGER of that project. A workspace GUEST qualifies only through
 * PROJECT_MANAGER, whatever their global role is, and may then attach only a
 * non-guest who is already on one of their projects (`guestAttachableKey`).
 */
@Injectable()
export class ProjectMembersService {
  private readonly logger = new Logger(ProjectMembersService.name);

  constructor(
    private readonly workspaceContext: WorkspaceContextService,
    private readonly audit: AuditService,
    @Optional() private readonly membership?: MembershipService,
  ) {}

  private caller(user: User, workspaceId: string): Promise<ProjectCaller> {
    return resolveProjectCaller([this.membership, this.workspaceContext], user, workspaceId);
  }

  /** 404 unless the caller may read the project (same rule as GET /projects/:id). */
  private async assertReadable(
    tx: WorkspaceTxClient,
    caller: ProjectCaller,
    projectId: string,
  ): Promise<void> {
    const project = await tx.project.findFirst({
      where: { AND: [{ id: projectId }, projectReadWhere(caller)] },
      select: { id: true },
    });
    if (!project) throw new NotFoundException(`Project with ID ${projectId} not found`);
  }

  private async assertCanManage(
    tx: WorkspaceTxClient,
    caller: ProjectCaller,
    projectId: string,
  ): Promise<void> {
    const projectRole = await projectRoleOf(tx, caller, projectId);
    if (projectRole === ProjectRole.PROJECT_MANAGER) return;
    if (!isGuest(caller)) {
      if (caller.role === UserRole.ADMIN || caller.role === UserRole.MANAGER) return;
      if (
        caller.workspaceActive &&
        caller.workspaceRole !== null &&
        WORKSPACE_MANAGEMENT_ROLES.includes(caller.workspaceRole)
      ) {
        return;
      }
    }
    throw new ForbiddenException(
      'Only a workspace manager or a manager of this project can change who is on it.',
    );
  }

  async list(workspaceId: string, user: User, projectId: string) {
    const caller = await this.caller(user, workspaceId);
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        await this.assertReadable(tx, caller, projectId);
        const rows = await tx.projectMember.findMany({
          where: { projectId },
          orderBy: { createdAt: 'asc' },
        });
        const keys = rows.map((row) => row.userKey);
        const users = keys.length
          ? await tx.user.findMany({
              where: { OR: [{ keycloakId: { in: keys } }, { id: { in: keys } }] },
              select: { id: true, keycloakId: true, email: true, firstName: true, lastName: true },
            })
          : [];
        const byKey = new Map<string, (typeof users)[number]>();
        for (const u of users) byKey.set(u.keycloakId ?? u.id, u);

        if (isGuest(caller)) {
          // Decision C: a guest sees the names of the people on their project
          // and each person's project role. Nothing else: no address, no
          // membership key, no record of who added whom.
          return rows.map((row) => {
            const person = byKey.get(row.userKey);
            return {
              id: person?.id ?? null,
              firstName: person?.firstName ?? null,
              lastName: person?.lastName ?? null,
              role: row.role,
            };
          });
        }
        return rows.map((row) => {
          const person = byKey.get(row.userKey);
          return {
            userKey: row.userKey,
            role: row.role,
            addedByKey: row.addedByKey,
            createdAt: row.createdAt,
            user: person
              ? {
                  id: person.id,
                  email: person.email,
                  firstName: person.firstName,
                  lastName: person.lastName,
                }
              : null,
          };
        });
      },
      workspaceId,
    );
  }

  async add(workspaceId: string, user: User, projectId: string, dto: AddProjectMemberDto) {
    assertWebAppChange();
    const userKey = dto.userKey?.trim();
    const email = dto.email?.trim();
    if ((userKey ? 1 : 0) + (email ? 1 : 0) !== 1) {
      throw new BadRequestException('Give exactly one of userKey or email.');
    }
    const caller = await this.caller(user, workspaceId);

    const row = await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        await this.assertReadable(tx, caller, projectId);
        await this.assertCanManage(tx, caller, projectId);

        const foundKey = userKey ?? (await this.keyForEmail(tx, email as string));
        const targetKey = isGuest(caller)
          ? await this.guestAttachableKey(tx, caller, workspaceId, foundKey)
          : await this.memberKey(tx, workspaceId, foundKey);

        return tx.projectMember.upsert({
          where: { projectId_userKey: { projectId, userKey: targetKey } },
          update: { role: dto.role },
          create: {
            projectId,
            userKey: targetKey,
            workspaceId,
            role: dto.role,
            addedByKey: caller.userKey,
          },
        });
      },
      workspaceId,
    );

    await this.audit.log({
      workspaceId,
      userId: user.id,
      projectId,
      action: 'UPDATE',
      resource: 'ProjectMember',
      resourceId: `${projectId}:${row.userKey}`,
      details: { op: 'set', userKey: row.userKey, role: row.role },
    });
    this.logger.log(
      `Project member set: project=${projectId} member=${row.userKey} role=${row.role} by=${user.id} ws=${workspaceId}`,
    );
    return isGuest(caller)
      ? { role: row.role }
      : {
          userKey: row.userKey,
          role: row.role,
          addedByKey: row.addedByKey,
          createdAt: row.createdAt,
        };
  }

  /**
   * Remove a person from the project. `target` is their membership key, or
   * their user id (the only handle a guest manager is shown).
   *
   * Removing a GUEST's last project leaves their workspace membership as it
   * is (they then see no project at all); revoking the membership belongs to
   * the invitation step.
   */
  async remove(workspaceId: string, user: User, projectId: string, target: string) {
    assertWebAppChange();
    const caller = await this.caller(user, workspaceId);
    const removedKey = await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        await this.assertReadable(tx, caller, projectId);
        await this.assertCanManage(tx, caller, projectId);

        let key = target.trim();
        let row = await tx.projectMember.findUnique({
          where: { projectId_userKey: { projectId, userKey: key } },
          select: { userKey: true },
        });
        if (!row) {
          const person = await tx.user.findUnique({
            where: { id: key },
            select: { id: true, keycloakId: true },
          });
          if (person) {
            key = person.keycloakId ?? person.id;
            row = await tx.projectMember.findUnique({
              where: { projectId_userKey: { projectId, userKey: key } },
              select: { userKey: true },
            });
          }
        }
        if (!row) throw new NotFoundException('This person is not on the project.');
        await tx.projectMember.delete({
          where: { projectId_userKey: { projectId, userKey: row.userKey } },
        });
        return row.userKey;
      },
      workspaceId,
    );

    await this.audit.log({
      workspaceId,
      userId: user.id,
      projectId,
      action: 'DELETE',
      resource: 'ProjectMember',
      resourceId: `${projectId}:${removedKey}`,
      details: { op: 'remove', userKey: removedKey },
    });
    this.logger.log(
      `Project member removed: project=${projectId} member=${removedKey} by=${user.id} ws=${workspaceId}`,
    );
    return { removed: true };
  }

  /**
   * What a workspace GUEST who manages a project may attach to it: only an
   * ACTIVE workspace member who is not a GUEST and who is already on one of
   * the caller's own projects, that is someone `list` has already shown them.
   *
   * Every other input (an unknown address, a person outside the workspace, a
   * workspace member the guest has never been shown, another guest) answers
   * the SAME error, so a guest cannot use this route to test who else is in
   * the workspace. Same rule as `assertGuestTaskInput` for assignees.
   */
  private async guestAttachableKey(
    tx: WorkspaceTxClient,
    caller: ProjectCaller,
    workspaceId: string,
    targetKey: string | null,
  ): Promise<string> {
    // Both lookups always run, even for an unknown address, so neither the
    // answer nor the work done depends on which check fails.
    const key = targetKey ?? '';
    const membership = await tx.membership.findUnique({
      where: { userKey_workspaceId: { userKey: key, workspaceId } },
      select: { role: true, status: true },
    });
    const shared = await tx.projectMember.findFirst({
      where: {
        workspaceId,
        userKey: key,
        project: { workspaceId, members: { some: { userKey: caller.userKey } } },
      },
      select: { projectId: true },
    });
    if (
      !targetKey ||
      !membership ||
      membership.status !== MembershipStatus.ACTIVE ||
      membership.role === WorkspaceRole.GUEST ||
      !shared
    ) {
      throw new ForbiddenException(GUEST_ATTACH_REFUSED);
    }
    return targetKey;
  }

  /** Non-guest managers: anyone with an ACTIVE membership of this workspace. */
  private async memberKey(
    tx: WorkspaceTxClient,
    workspaceId: string,
    targetKey: string | null,
  ): Promise<string> {
    const target = targetKey
      ? await tx.membership.findUnique({
          where: { userKey_workspaceId: { userKey: targetKey, workspaceId } },
          select: { status: true },
        })
      : null;
    if (!targetKey || target?.status !== MembershipStatus.ACTIVE) {
      throw new BadRequestException(
        'This person is not a member of this workspace yet. Inviting someone new to a project is not available yet; add them to the workspace first.',
      );
    }
    return targetKey;
  }

  private async keyForEmail(tx: WorkspaceTxClient, email: string): Promise<string | null> {
    const person = await tx.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      select: { id: true, keycloakId: true },
    });
    return person ? (person.keycloakId ?? person.id) : null;
  }
}
