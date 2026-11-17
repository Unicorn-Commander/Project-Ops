import { BadRequestException } from '@nestjs/common';
import { MembershipStatus, WorkspaceRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/**
 * The ONE last-owner rule, shared by WorkspacesService (demote / pause /
 * remove a membership) and UsersService (deactivate / delete the user row):
 * the sole ACTIVE OWNER of a workspace can never be taken out of play, or the
 * workspace is orphaned. Kept in a dependency-free module so the users
 * surface can reuse it without importing the whole workspaces service graph.
 */

/** Count of ACTIVE OWNER memberships in a workspace. */
export async function countActiveOwners(
  prisma: Pick<PrismaService, 'membership'>,
  workspaceId: string,
): Promise<number> {
  return prisma.membership.count({
    where: { workspaceId, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
  });
}

/**
 * Refuse (400) if `userKey` is the sole ACTIVE OWNER of `workspaceId`.
 * `verb` names the attempted action in the message ("deactivate", "delete").
 * Anyone who is not currently an active owner: no-op.
 */
export async function assertNotLastActiveOwner(
  prisma: Pick<PrismaService, 'membership'>,
  workspaceId: string,
  userKey: string,
  verb: string,
): Promise<void> {
  const target = await prisma.membership.findUnique({
    where: { userKey_workspaceId: { userKey, workspaceId } },
  });
  if (!target || target.role !== WorkspaceRole.OWNER || target.status !== MembershipStatus.ACTIVE) {
    return;
  }
  if ((await countActiveOwners(prisma, workspaceId)) <= 1) {
    throw new BadRequestException(
      `Cannot ${verb} the last owner. Promote another member to OWNER first.`,
    );
  }
}
