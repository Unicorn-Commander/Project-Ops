import { Prisma } from '@prisma/client';

/** The client slice this step needs: an interactive transaction. */
export interface SeedTransactionClient {
  $transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T>;
}

/**
 * STRICT ISOLATION reconcile of the phase 2 seed: REVOKE every membership of
 * `userKey` outside `keepWorkspaceId` that is not REVOKED already, and return
 * the workspaces it revoked.
 *
 * POREM-R5-3: the seed is a removal like any other, so it follows the same
 * rules as endWorkspaceMembership (src/auth/pat/pat.service.ts), in ONE
 * transaction:
 *  - the rows are locked first, in a statement of their own, so the stamp is
 *    read after any lock wait;
 *  - revokedAt comes from the DATABASE clock in UTC, never the application
 *    clock: the accept fence compares it with invitation.createdAt, which is
 *    the database clock too. A seed host whose clock trails the database
 *    would otherwise leave a fence older than an invitation issued before it;
 *  - a pending invitation for the person's email in a workspace revoked here
 *    is revoked with it, so an old link is not a way back.
 * Lock order: membership rows, then invitation rows. A row already REVOKED is
 * left as it is (re-running the seed is idempotent and moves no fence).
 */
export async function revokeOtherMemberships(
  prisma: SeedTransactionClient,
  userKey: string,
  email: string | null | undefined,
  keepWorkspaceId: string,
): Promise<string[]> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "userKey" FROM memberships
      WHERE "userKey" = ${userKey} AND "workspaceId" <> ${keepWorkspaceId}
        AND status <> 'REVOKED'::"MembershipStatus"
      ORDER BY "workspaceId" FOR UPDATE`;
    const revoked = await tx.$queryRaw<Array<{ workspaceId: string }>>`UPDATE memberships
      SET status = 'REVOKED', "isDefault" = false,
          "revokedAt" = GREATEST("revokedAt", (clock_timestamp() AT TIME ZONE 'UTC'))
      WHERE "userKey" = ${userKey} AND "workspaceId" <> ${keepWorkspaceId}
        AND status <> 'REVOKED'::"MembershipStatus"
      RETURNING "workspaceId"`;
    const workspaceIds = revoked.map((row) => row.workspaceId);
    const normalized = email?.trim().toLowerCase();
    if (normalized && workspaceIds.length > 0) {
      await tx.workspaceInvitation.updateMany({
        where: { workspaceId: { in: workspaceIds }, email: normalized, status: 'pending' },
        data: { status: 'revoked' },
      });
    }
    return workspaceIds;
  });
}
