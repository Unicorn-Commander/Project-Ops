import { BadRequestException } from '@nestjs/common';
import { MembershipStatus, Prisma, WorkspaceRole } from '@prisma/client';

/**
 * The ONE last-owner rule, shared by WorkspacesService (demote / pause /
 * remove a membership) and UsersService (deactivate / delete the user row):
 * the sole USABLE OWNER of a workspace can never be taken out of play, or the
 * workspace is orphaned. Kept in a dependency-free module so the users
 * surface can reuse it without importing the whole workspaces service graph.
 *
 * "Usable" means an ACTIVE OWNER membership whose user row is still active:
 * `memberships` has no FK to `users` (userKey is the uchub sub, or the local
 * id for non-SSO users), and deactivating a user leaves their membership
 * ACTIVE, so a count of memberships alone let two owners deactivate each
 * other in turn and leave nobody who can sign in.
 *
 * The check is a read followed by a write, so the callers that take a user
 * out of play run it inside ONE transaction after `lockActiveOwners`: the
 * row lock serialises concurrent removals in the same workspace, and the
 * second one re-counts after the first has committed.
 */

/** The slice of a Prisma client, or transaction client, this rule reads. */
export type LastOwnerClient = Pick<Prisma.TransactionClient, 'membership' | 'user'>;

/** User rows behind a set of membership keys (keycloakId, else the local id). */
function usersBehindKeys(keys: string[]): Prisma.UserWhereInput {
  return { OR: [{ keycloakId: { in: keys } }, { keycloakId: null, id: { in: keys } }] };
}

/** Count of ACTIVE OWNER memberships in a workspace whose user is active. */
export async function countUsableOwners(db: LastOwnerClient, workspaceId: string): Promise<number> {
  const owners = await db.membership.findMany({
    where: { workspaceId, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
    select: { userKey: true },
  });
  if (owners.length === 0) return 0;
  return db.user.count({
    where: { AND: [{ isActive: true }, usersBehindKeys(owners.map((o) => o.userKey))] },
  });
}

/**
 * Lock the workspace's ACTIVE OWNER membership rows for the rest of `tx`.
 * Two transactions taking owners out of the same workspace queue here; the
 * one that waits re-reads after the other has committed.
 */
export async function lockActiveOwners(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  workspaceId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT "userKey" FROM memberships WHERE "workspaceId"=${workspaceId} AND role='OWNER'::"WorkspaceRole" AND status='ACTIVE'::"MembershipStatus" FOR UPDATE`;
}

/**
 * Refuse (400) if `userKey` is the sole usable OWNER of `workspaceId`.
 * `verb` names the attempted action in the message ("deactivate", "delete").
 * Anyone who is not currently an active owner: no-op. Call inside the
 * transaction that performs the write, after `lockActiveOwners`.
 */
export async function assertNotLastActiveOwner(
  db: LastOwnerClient,
  workspaceId: string,
  userKey: string,
  verb: string,
): Promise<void> {
  const target = await db.membership.findUnique({
    where: { userKey_workspaceId: { userKey, workspaceId } },
  });
  if (!target || target.role !== WorkspaceRole.OWNER || target.status !== MembershipStatus.ACTIVE) {
    return;
  }
  if ((await countUsableOwners(db, workspaceId)) <= 1) {
    throw new BadRequestException(
      `Cannot ${verb} the last owner. Promote another member to OWNER first.`,
    );
  }
}
