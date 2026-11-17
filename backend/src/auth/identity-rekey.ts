import { Logger } from '@nestjs/common';
import {
  AuditAction,
  Membership,
  MembershipStatus,
  Prisma,
  ProjectRole,
  WorkspaceRole,
} from '@prisma/client';

/**
 * Move every row keyed by a user's OLD membership key to the NEW one when an
 * unbound local account is linked to an IdP subject.
 *
 * `MembershipService.membershipKey(user)` is `keycloakId ?? id`. A local
 * account therefore holds its rows under the local user id; the link sets
 * `keycloakId`, and from that moment every lookup uses the new key. Without
 * this step the person silently loses every workspace, and the shared-identity
 * check (`UsersService.otherWorkspacesOf`) stops seeing the rows.
 *
 * Tables that carry the key (grep `userKey|ByKey|actorKey` in schema.prisma):
 *
 *  - memberships.userKey            access-granting, control plane (no RLS)
 *  - project_members.userKey        access-granting, RLS-fenced
 *  - project_members.addedByKey     attribution, RLS-fenced
 *  - workspace_invitations.createdByKey / acceptedByKey   attribution, no RLS
 *  - agent_events.actorKey          attribution (a human actor's key), RLS-fenced
 *
 * Not touched: `audit_logs.userId`, `personal_access_tokens.userId` and every
 * other `userId` column are foreign keys to `users.id`, which does not change;
 * an `agent_events.actorKey` of the form `pat:<userId>` is a token principal,
 * not the person.
 *
 * The RLS-fenced tables are only visible and writable under the workspace GUC
 * (`workspace_isolation`: USING and WITH CHECK on `workspaceId =
 * current_workspace_id()`), and the link transaction runs outside any request
 * scope. So each workspace the user belongs to (under either key) is visited
 * with `SET LOCAL app.current_workspace`, and the GUC is cleared again before
 * the transaction ends. The audit row is written per workspace for the same
 * reason: a workspace-less audit row fails WITH CHECK under the runtime role.
 *
 * Conflict rule when `(newKey, workspace)` already exists: one row survives.
 * The row with the higher status wins outright (ACTIVE > SUSPENDED > REVOKED,
 * so exactly one ACTIVE row is kept as it is and REVOKED loses to anything);
 * on equal status the stronger role is kept. Nothing here can mint a role
 * neither row already had, OWNER included. The surviving row keeps the earlier
 * `createdAt`. A project membership conflict keeps the stronger project role.
 *
 * Runs on the caller's transaction and throws on any failure, so the link
 * rolls back with it and the user stays unlinked.
 */

export interface RekeyIdentity {
  /** `users.id` of the row being linked; the audit row's userId. */
  userId: string;
  /** The key the rows are under today (the local user id for an unbound row). */
  oldKey: string;
  /** The key they must end up under (the IdP subject / keycloakId). */
  newKey: string;
}

export interface RekeyCounts {
  workspaces: number;
  memberships: number;
  membershipsMerged: number;
  projectMembers: number;
  projectMembersMerged: number;
  attributions: number;
  agentEvents: number;
}

const STATUS_RANK: Record<MembershipStatus, number> = {
  [MembershipStatus.ACTIVE]: 2,
  [MembershipStatus.SUSPENDED]: 1,
  [MembershipStatus.REVOKED]: 0,
};

// Suite role ranking (SUITE-IDENTITY §7), as WorkspacesService.ROLE_RANK.
const ROLE_RANK: Record<WorkspaceRole, number> = {
  [WorkspaceRole.GUEST]: -1,
  [WorkspaceRole.VIEWER]: 0,
  [WorkspaceRole.MEMBER]: 1,
  [WorkspaceRole.MANAGER]: 2,
  [WorkspaceRole.ADMIN]: 3,
  [WorkspaceRole.OWNER]: 4,
};

const PROJECT_ROLE_RANK: Record<ProjectRole, number> = {
  [ProjectRole.PROJECT_VIEWER]: 0,
  [ProjectRole.PROJECT_CONTRIBUTOR]: 1,
  [ProjectRole.PROJECT_MANAGER]: 2,
};

type MembershipFacts = Pick<Membership, 'role' | 'status' | 'createdAt'>;

/**
 * The fields of the one row that survives a `(key, workspace)` collision
 * between the row already under the new key (`kept`) and the row being moved
 * (`moved`). See the conflict rule in the file comment.
 */
export function resolveMembershipConflict(
  kept: MembershipFacts,
  moved: MembershipFacts,
): MembershipFacts {
  const byStatus = STATUS_RANK[kept.status] - STATUS_RANK[moved.status];
  const winner = byStatus > 0 ? kept : byStatus < 0 ? moved : null;
  const role = winner
    ? winner.role
    : ROLE_RANK[kept.role] >= ROLE_RANK[moved.role]
      ? kept.role
      : moved.role;
  const status = winner ? winner.status : kept.status;
  const createdAt = kept.createdAt <= moved.createdAt ? kept.createdAt : moved.createdAt;
  return { role, status, createdAt };
}

const zero = (): RekeyCounts => ({
  workspaces: 0,
  memberships: 0,
  membershipsMerged: 0,
  projectMembers: 0,
  projectMembersMerged: 0,
  attributions: 0,
  agentEvents: 0,
});

export async function rekeyIdentity(
  tx: Prisma.TransactionClient,
  identity: RekeyIdentity,
  logger: Pick<Logger, 'log' | 'warn'>,
): Promise<RekeyCounts> {
  const { userId, oldKey, newKey } = identity;
  const total = zero();
  if (oldKey === newKey) return total;

  const [oldRows, newRows] = await Promise.all([
    tx.membership.findMany({ where: { userKey: oldKey } }),
    tx.membership.findMany({ where: { userKey: newKey } }),
  ]);
  if (oldRows.length === 0 && newRows.length === 0) return total;

  const perWorkspace = new Map<string, RekeyCounts>();
  const countsFor = (workspaceId: string): RekeyCounts => {
    let c = perWorkspace.get(workspaceId);
    if (!c) {
      c = zero();
      perWorkspace.set(workspaceId, c);
    }
    return c;
  };
  for (const row of newRows) countsFor(row.workspaceId);

  // ---- memberships (control plane, no RLS) --------------------------------
  const keptByWorkspace = new Map(newRows.map((r) => [r.workspaceId, r]));
  // A user who already has a default under the new key keeps it; otherwise the
  // moved default (if any) comes along.
  const newHasDefault = newRows.some((r) => r.isDefault);
  for (const moved of oldRows) {
    const c = countsFor(moved.workspaceId);
    const kept = keptByWorkspace.get(moved.workspaceId);
    if (!kept) {
      await tx.membership.update({
        where: { userKey_workspaceId: { userKey: oldKey, workspaceId: moved.workspaceId } },
        data: { userKey: newKey, isDefault: newHasDefault ? false : moved.isDefault },
      });
      c.memberships += 1;
      continue;
    }
    const survivor = resolveMembershipConflict(kept, moved);
    await tx.membership.update({
      where: { userKey_workspaceId: { userKey: newKey, workspaceId: kept.workspaceId } },
      data: {
        ...survivor,
        isDefault: newHasDefault ? kept.isDefault : moved.isDefault,
      },
    });
    await tx.membership.delete({
      where: { userKey_workspaceId: { userKey: oldKey, workspaceId: moved.workspaceId } },
    });
    c.membershipsMerged += 1;
  }

  // ---- workspace_invitations (control plane, no RLS) ----------------------
  const [created, accepted] = await Promise.all([
    tx.workspaceInvitation.updateMany({
      where: { createdByKey: oldKey },
      data: { createdByKey: newKey },
    }),
    tx.workspaceInvitation.updateMany({
      where: { acceptedByKey: oldKey },
      data: { acceptedByKey: newKey },
    }),
  ]);
  total.attributions += created.count + accepted.count;

  // ---- RLS-fenced tables, one workspace GUC at a time ---------------------
  // A failure anywhere below propagates and the caller's transaction rolls
  // back, which also discards the SET LOCAL values.
  for (const [workspaceId, c] of perWorkspace) {
    await tx.$executeRaw`SELECT set_config('app.current_workspace', ${workspaceId}, true)`;
    await tx.$executeRaw`SELECT set_config('app.uc_uid', ${newKey}, true)`;

    const projectRows = await tx.projectMember.findMany({
      where: { userKey: oldKey, workspaceId },
    });
    for (const moved of projectRows) {
      const kept = await tx.projectMember.findUnique({
        where: { projectId_userKey: { projectId: moved.projectId, userKey: newKey } },
      });
      if (!kept) {
        await tx.projectMember.update({
          where: { projectId_userKey: { projectId: moved.projectId, userKey: oldKey } },
          data: { userKey: newKey },
        });
        c.projectMembers += 1;
        continue;
      }
      if (PROJECT_ROLE_RANK[moved.role] > PROJECT_ROLE_RANK[kept.role]) {
        await tx.projectMember.update({
          where: { projectId_userKey: { projectId: kept.projectId, userKey: newKey } },
          data: { role: moved.role },
        });
      }
      await tx.projectMember.delete({
        where: { projectId_userKey: { projectId: moved.projectId, userKey: oldKey } },
      });
      c.projectMembersMerged += 1;
    }

    const added = await tx.projectMember.updateMany({
      where: { addedByKey: oldKey, workspaceId },
      data: { addedByKey: newKey },
    });
    c.attributions += added.count;

    const events = await tx.agentEvent.updateMany({
      where: { actorKey: oldKey, workspaceId },
      data: { actorKey: newKey },
    });
    c.agentEvents += events.count;

    // A workspace the person already held under the new key, with nothing
    // under the old one, saw no change: no audit row for it.
    if (Object.values(c).every((n) => n === 0)) continue;

    // Counts only: the audit row never carries an email or a key.
    await tx.auditLog.create({
      data: {
        workspaceId,
        userId,
        action: AuditAction.UPDATE,
        resource: 'membership',
        resourceId: userId,
        details: { event: 'sso_link_rekey', ...c },
      },
    });

    total.workspaces += 1;
    total.memberships += c.memberships;
    total.membershipsMerged += c.membershipsMerged;
    total.projectMembers += c.projectMembers;
    total.projectMembersMerged += c.projectMembersMerged;
    total.attributions += c.attributions;
    total.agentEvents += c.agentEvents;
  }

  // SET LOCAL dies with the transaction anyway; clear it so nothing that runs
  // later on this transaction inherits the last workspace by accident.
  await tx.$executeRaw`SELECT set_config('app.current_workspace', '', true)`;
  await tx.$executeRaw`SELECT set_config('app.uc_uid', '', true)`;

  logger.log(
    `Re-keyed user ${userId} on SSO link: ${total.memberships} membership(s) moved, ` +
      `${total.membershipsMerged} merged, ${total.projectMembers} project membership(s) moved, ` +
      `${total.projectMembersMerged} merged, ${total.attributions} attribution(s), ` +
      `${total.agentEvents} agent event(s) across ${total.workspaces} workspace(s)`,
  );
  return total;
}
