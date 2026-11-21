import {
  CanActivate,
  ConflictException,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ProjectRole, User } from '@prisma/client';
import { PrismaService, WorkspaceTxClient } from '../../prisma/prisma.service';
import { GUEST_ACCESS_KEY, GuestAccessMeta, GuestTarget } from './guest-access.decorator';
import { MembershipService } from './membership.service';
import {
  guestProjectFence,
  isGuest,
  PROJECT_WRITE_ROLES,
  ProjectCaller,
  projectRoleOf,
} from './project-visibility';
import { AmbiguousIdPrefixError, resolveTaskIdByPrefix } from './task-id-prefix';
import { ucUidOf, WithWorkspaceClaim } from './workspace.util';

const READ_METHODS = ['GET', 'HEAD', 'OPTIONS'];
const REFUSED = 'This account can only open the projects it was added to.';

/**
 * Default deny for a workspace GUEST (task ed38db55).
 *
 * GLOBAL (APP_GUARD, registered right after WorkspaceMembershipGuard, which
 * resolves `req.workspaceId`). For every caller it reads the membership row
 * once and stashes the resulting `ProjectCaller` on `req.projectCaller`. For
 * everyone who is not a GUEST that is all it does.
 *
 * A GUEST is refused on every route that is not marked `@GuestAccess(...)`:
 * the member roster, invitations, audit log, reports, capacity, organizations,
 * contacts, billing, automations, custom fields, workspace settings, project
 * create and clone, triage, and anything added later. On a marked
 * project-scoped route the request's target is resolved to a project HERE and
 * checked against the guest's `project_members` row, so no handler can forget
 * it: no row is a 404, a read needs any role, a write needs contributor or
 * manager. List routes carry no target; their service fences the result.
 */
@Injectable()
export class GuestAccessGuard implements CanActivate {
  constructor(
    private readonly membership: MembershipService,
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const req = context.switchToHttp().getRequest();
    const user: (User & Partial<WithWorkspaceClaim>) | undefined = req?.user;
    const workspaceId: string | undefined = req?.workspaceId;
    // No user: the auth guard owns that. No resolved workspace: the route opted
    // out of workspace membership (login, profile, health) and reads nothing
    // from a workspace. A federation actor is not a member of anything.
    if (!user || !workspaceId || req.federationActor) return true;

    const caller = await this.membership.projectCaller(user, workspaceId);
    req.projectCaller = caller;
    if (!isGuest(caller)) return true;

    const meta = this.reflector.getAllAndOverride<GuestAccessMeta | undefined>(GUEST_ACCESS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!meta) throw new ForbiddenException(REFUSED);
    if (meta.scope === 'self' || meta.scope === 'tools') return true;

    const isWrite = !READ_METHODS.includes(String(req.method || 'GET').toUpperCase());
    if (isWrite && !(meta.write === true && meta.target)) throw new ForbiddenException(REFUSED);
    if (!meta.target) return true; // a list: the service fences it

    const target = meta.target;
    await this.prisma.withWorkspace(workspaceId, ucUidOf(user), (tx) =>
      this.assertTarget(tx, caller, meta, target, isWrite, req),
    );
    return true;
  }

  private async assertTarget(
    tx: WorkspaceTxClient,
    caller: ProjectCaller,
    meta: GuestAccessMeta,
    target: GuestTarget,
    isWrite: boolean,
    req: any,
  ): Promise<void> {
    const resolved = await this.resolveTarget(tx, caller, target, isWrite, req);
    const role = resolved.projectId ? await projectRoleOf(tx, caller, resolved.projectId) : null;
    // Not on the project (or no such row): the thing does not exist for a guest.
    if (!role) throw new NotFoundException('Not found');
    if (!isWrite) return;

    if (meta.scope === 'project-manager') {
      if (role !== ProjectRole.PROJECT_MANAGER) {
        throw new ForbiddenException('Only a manager of this project can change who is on it.');
      }
      return;
    }
    if (!PROJECT_WRITE_ROLES.includes(role)) {
      throw new ForbiddenException('Your role on this project is read-only.');
    }
    // A guest changes only their own comments, whatever their global role.
    if (resolved.authorId !== undefined && resolved.authorId !== caller.id) {
      throw new ForbiddenException('A project guest can change only their own comments.');
    }
  }

  /** The project a request targets, read inside the workspace transaction. */
  private async resolveTarget(
    tx: WorkspaceTxClient,
    caller: ProjectCaller,
    target: GuestTarget,
    isWrite: boolean,
    req: any,
  ): Promise<{ projectId: string | null; authorId?: string }> {
    const raw = target.from === 'param' ? req.params?.[target.key] : req.body?.[target.key];
    if (typeof raw !== 'string' || !raw.trim()) return { projectId: null };
    const id = raw.trim();
    switch (target.kind) {
      case 'project':
        return { projectId: id };
      case 'task': {
        // Reads on a route marked `idPrefix` (only REST GET /tasks/:id today)
        // resolve an 8+ hex prefix with the SHARED resolver (task-id-prefix.ts,
        // same as the service and MCP get_task) under the guest's own fence,
        // so a guest is never worse off than a member on a prefix. Never
        // wider than the exact-id check: the fence is the guest's
        // `project_members` clause, zero matches stay a 404, and an ambiguous
        // prefix is a 409, never a silent pick. Writes stay exact-id.
        let taskId = id;
        if (target.idPrefix && !isWrite) {
          try {
            const resolvedId = await resolveTaskIdByPrefix(tx, id, {
              project: guestProjectFence(caller) ?? {},
            });
            if (resolvedId === null) return { projectId: null };
            taskId = resolvedId;
          } catch (error) {
            if (error instanceof AmbiguousIdPrefixError) {
              throw new ConflictException(error.message);
            }
            throw error;
          }
        }
        const task = await tx.task.findUnique({
          where: { id: taskId },
          select: { projectId: true },
        });
        return { projectId: task?.projectId ?? null };
      }
      case 'taskComment': {
        const comment = await tx.taskComment.findUnique({
          where: { id },
          select: { authorId: true, task: { select: { projectId: true } } },
        });
        return { projectId: comment?.task?.projectId ?? null, authorId: comment?.authorId ?? '' };
      }
      case 'comment': {
        const comment = await tx.comment.findUnique({
          where: { id },
          select: { projectId: true, authorId: true },
        });
        return { projectId: comment?.projectId ?? null, authorId: comment?.authorId ?? '' };
      }
      case 'document': {
        const document = await tx.document.findUnique({
          where: { id },
          select: { projectId: true },
        });
        return { projectId: document?.projectId ?? null };
      }
      default:
        return { projectId: null };
    }
  }
}
