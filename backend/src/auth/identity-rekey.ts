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
 * Conflict rule when `(newKey, workspace)` already exists: one row survives,
 * and the merge resolves in the RESTRICTIVE direction. The MOST RESTRICTIVE
 * status wins (REVOKED beats SUSPENDED beats ACTIVE) and the survivor keeps
 * that row's role as well, so a link never reinstates access an operator
 * removed and never raises a role. Only when both rows are ACTIVE does the
 * stronger of the two existing roles survive; on an equal non-ACTIVE status
 * the row already under the new key stands. Nothing here can mint a role
 * neither row already had, OWNER included. The surviving row keeps the
 * earlier `createdAt`.
 *
 * A project membership collision follows the same direction: the stronger
 * project role survives only when the merged workspace row is ACTIVE;
 * under a REVOKED or SUSPENDED workspace row the project row already under
 * the new key stands as it is.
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

// Lower is more restrictive; the lower-ranked status wins a collision.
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

type MembershipFacts = Pick<Membership, 'role' | 'status' | 'createdAt'> & {
  revokedAt?: Date | null;
};

/**
 * The fields of the one row that survives a `(key, workspace)` collision
 * between the row already under the new key (`kept`) and the row being moved
 * (`moved`). See the conflict rule in the file comment: the more restrictive
 * status wins with its own role; two ACTIVE rows keep the stronger role. A
 * REVOKED survivor carries ITS OWN `revokedAt` (POREM-R3-1): a tombstone under
 * either key wins, and the ordering every later reinstatement is checked
 * against travels with it.
 */
export function resolveMembershipConflict(
  kept: MembershipFacts,
  moved: MembershipFacts,
): MembershipFacts {
  const createdAt = kept.createdAt <= moved.createdAt ? kept.createdAt : moved.createdAt;
  const byStatus = STATUS_RANK[kept.status] - STATUS_RANK[moved.status];
  if (byStatus !== 0) {
    const winner = byStatus < 0 ? kept : moved;
    return {
      role: winner.role,
      status: winner.status,
      createdAt,
      revokedAt: winner.status === MembershipStatus.REVOKED ? (winner.revokedAt ?? null) : null,
    };
  }
  if (kept.status !== MembershipStatus.ACTIVE) {
    // POREM-R4-3: two tombstones under the two keys merge to the LATER
    // revokedAt — the merge must never move the fence back. A NULL stamp counts
    // as "now" (the latest possible instant), so if either side is unstamped
    // the survivor stays unstamped (fails closed) rather than adopting the
    // older stamp.
    const mergedRevokedAt =
      kept.status === MembershipStatus.REVOKED
        ? kept.revokedAt == null || moved.revokedAt == null
          ? null
          : kept.revokedAt >= moved.revokedAt
            ? kept.revokedAt
            : moved.revokedAt
        : null;
    return {
      role: kept.role,
      status: kept.status,
      createdAt,
      revokedAt: mergedRevokedAt,
    };
  }
  const role = ROLE_RANK[kept.role] >= ROLE_RANK[moved.role] ? kept.role : moved.role;
  return { role, status: kept.status, createdAt, revokedAt: null };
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

export interface RekeyOptions {
  /**
   * PO-231: called with every membership row under either key (its
   * workspace and status), read AFTER those rows are locked FOR UPDATE and
   * before any membership write, so a status changed meanwhile is the one
   * seen. The SSO caller restarts here when a row's workspace is not in its
   * locked set and refuses when a row that can veto (r2: not REVOKED) sits
   * in a workspace that is not open; a throw rolls back the link.
   */
  beforeMembershipWrites?: (
    memberships: Array<Pick<Membership, 'workspaceId' | 'status'>>,
  ) => void | Promise<void>;
}

export async function rekeyIdentity(
  tx: Prisma.TransactionClient,
  identity: RekeyIdentity,
  logger: Pick<Logger, 'log' | 'warn'>,
  options: RekeyOptions = {},
): Promise<RekeyCounts> {
  const { userId, oldKey, newKey } = identity;
  const total = zero();
  if (oldKey === newKey) return total;

  // PO-4: lock the membership rows for the rest of the transaction BEFORE
  // reading them, so a concurrent write to one of them (role change, revoke,
  // removal) waits for the link instead of racing the re-key. The reads below
  // then see the committed state.
  //
  // POREM-R5-2: the rows under BOTH keys are locked, not only the old key's.
  // The merge below writes the row already under the new key; with that row
  // unlocked, a removal could commit REVOKED after the read and the merge
  // would then write the stale ACTIVE survivor over it and clear revokedAt
  // (a revival nobody asked for). Locked and read after the lock, a REVOKED
  // row under either key is seen and wins (resolveMembershipConflict).
  //
  // This is also the first lock the re-key takes, ahead of the invitation
  // rows below: the module order is membership row, then invitation rows,
  // the same as every removal and as invitation accept. A row INSERTED under
  // either key meanwhile cannot be locked; under the old key the sweep after
  // the moves catches it, under the new key the move hits the primary key
  // and the whole link rolls back for the next sign-in to retry.
  await tx.$queryRaw`SELECT "userKey" FROM memberships
    WHERE "userKey" IN (${oldKey}, ${newKey})
    ORDER BY "workspaceId", "userKey" FOR UPDATE`;

  // ---- workspace_invitations (control plane, no RLS) ----------------------
  // Attribution only, so it does not depend on the user holding any
  // membership: a person who invited others and then left still invited them.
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

  const [oldRows, newRows] = await Promise.all([
    tx.membership.findMany({ where: { userKey: oldKey } }),
    tx.membership.findMany({ where: { userKey: newKey } }),
  ]);
  if (oldRows.length === 0 && newRows.length === 0) {
    if (total.attributions > 0) logRekey(logger, userId, total);
    return total;
  }
  // A REVOKED tombstone moves with the account like any other row (or
  // merges, the tombstone winning): left under the old key it would trip the
  // sweep below, and keyed by nobody it would stop fencing the removed
  // person out of that workspace.
  await options.beforeMembershipWrites?.(
    [...oldRows, ...newRows].map(({ workspaceId, status }) => ({ workspaceId, status })),
  );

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
  // The status the user ends up with per workspace: a project collision may
  // raise the project role only where this is ACTIVE.
  const statusByWorkspace = new Map(newRows.map((r) => [r.workspaceId, r.status]));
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
      statusByWorkspace.set(moved.workspaceId, moved.status);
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
    statusByWorkspace.set(moved.workspaceId, survivor.status);
    c.membershipsMerged += 1;
  }

  // Sweep: nothing may be left under the old key. A membership created under
  // it during the link would silently lose its access; fail instead, so the
  // whole link rolls back and the next sign-in retries with that row visible.
  if (await tx.membership.findFirst({ where: { userKey: oldKey } })) {
    throw new Error('Membership appeared under the old key during the SSO link; retry');
  }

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
      // Same direction as the workspace rule: a project role is raised only
      // under an ACTIVE workspace row, never where an operator revoked or
      // suspended the person.
      const mayRaise = statusByWorkspace.get(workspaceId) === MembershipStatus.ACTIVE;
      if (mayRaise && PROJECT_ROLE_RANK[moved.role] > PROJECT_ROLE_RANK[kept.role]) {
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

  logRekey(logger, userId, total);
  return total;
}

function logRekey(logger: Pick<Logger, 'log' | 'warn'>, userId: string, total: RekeyCounts): void {
  logger.log(
    `Re-keyed user ${userId} on SSO link: ${total.memberships} membership(s) moved, ` +
      `${total.membershipsMerged} merged, ${total.projectMembers} project membership(s) moved, ` +
      `${total.projectMembersMerged} merged, ${total.attributions} attribution(s), ` +
      `${total.agentEvents} agent event(s) across ${total.workspaces} workspace(s)`,
  );
}
