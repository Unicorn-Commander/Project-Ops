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
 * The check is a read followed by a write, so EVERY path that takes a user
 * out of play goes through `guardLastOwner`: one interactive transaction
 * that locks the workspace's owner rows, counts, and writes. The row lock
 * serialises the concurrent removals in one workspace, whichever route they
 * come through (deactivate A from the users surface while pausing B from
 * the members surface), and the one that waited re-counts after the other
 * has committed.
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
 * PO-HOOK-LAST-OWNER-1: count of ACTIVE OWNER-or-ADMIN memberships in a
 * workspace whose user is active — the staffing set the provisioning DELETE
 * member hook refuses to empty. Same "usable" rule as `countUsableOwners`.
 * `excludingUserKey` drops that key from the count, so the hook can ask how
 * many usable staff stand BESIDES the removal target.
 */
export async function countUsableOwnersAndAdmins(
  db: LastOwnerClient,
  workspaceId: string,
  excludingUserKey?: string,
): Promise<number> {
  const staff = await db.membership.findMany({
    where: {
      workspaceId,
      role: { in: [WorkspaceRole.OWNER, WorkspaceRole.ADMIN] },
      status: MembershipStatus.ACTIVE,
    },
    select: { userKey: true },
  });
  const keys = staff.map((s) => s.userKey).filter((key) => key !== excludingUserKey);
  if (keys.length === 0) return 0;
  return db.user.count({
    where: { AND: [{ isActive: true }, usersBehindKeys(keys)] },
  });
}

/**
 * PO-HOOK-LAST-OWNER-1: true when `userKey` sits behind a User row that is
 * still active (keycloakId match, else the local id for non-SSO users). A
 * subject Ops-Center seated who never signed in has NO User row, and
 * deactivating a user leaves their memberships ACTIVE, so a target who is not
 * an active user takes no usable staff out of play when removed.
 */
export async function hasActiveUser(db: LastOwnerClient, userKey: string): Promise<boolean> {
  return (
    (await db.user.count({ where: { AND: [{ isActive: true }, usersBehindKeys([userKey])] } })) > 0
  );
}

/**
 * PO-HOOK-LAST-OWNER-1: lock the workspace's ACTIVE OWNER and ADMIN membership
 * rows for the rest of `tx`, so concurrent hook removals of the last two
 * staff members queue here and the one that waited re-counts after the other
 * has committed. Superset of `lockActiveOwners` (OWNER rows).
 */
export async function lockActiveOwnersAndAdmins(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  workspaceId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT "userKey" FROM memberships WHERE "workspaceId"=${workspaceId} AND role IN ('OWNER'::"WorkspaceRole", 'ADMIN'::"WorkspaceRole") AND status='ACTIVE'::"MembershipStatus" FOR UPDATE`;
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

/** The client slice `guardLastOwner` needs: an interactive transaction. */
export interface InteractiveTransactionClient {
  $transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T>;
}

/**
 * THE path for a write that can take a usable owner of `workspaceId` out of
 * play: deactivate or delete `userKey`'s user row, pause, demote or remove
 * their membership. Lock, count, write, in one transaction; the lock is held
 * until `write` has committed. Refuses (400) when `userKey` is the sole
 * usable OWNER; a target who is not an active owner passes straight through.
 */
export async function guardLastOwner<T>(
  prisma: InteractiveTransactionClient,
  workspaceId: string,
  userKey: string,
  verb: string,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await lockActiveOwners(tx, workspaceId);
    await assertNotLastActiveOwner(tx, workspaceId, userKey, verb);
    return write(tx);
  });
}
