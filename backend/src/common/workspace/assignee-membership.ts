import { NotFoundException } from '@nestjs/common';
import { MembershipStatus } from '@prisma/client';
import type { WorkspaceTxClient } from '../../prisma/prisma.service';
import { tenancyEnabled } from './feature-flags';

/**
 * Whether the membership half of the assignee check applies. The workspace
 * context answers from the application config; a minimal test double without
 * the accessor falls back to the process environment.
 */
export function assigneeCheckEnforced(
  workspace: { isTenancyEnabled?: () => boolean } | null | undefined,
): boolean {
  return typeof workspace?.isTenancyEnabled === 'function'
    ? workspace.isTenancyEnabled()
    : tenancyEnabled();
}

/**
 * AUD-PO-3: an assignee must hold an ACTIVE membership of THIS workspace.
 *
 * `users` is global (no RLS), so a user lookup alone lets a hand-made call
 * point a project or task (and its notification) at someone in another
 * workspace. `memberships` has no RLS either, so the query names the stored
 * workspace id explicitly. With tenancy off (`enforce` false) only the user
 * row is checked: the workspace guard does no membership check in that mode
 * either. Same rule as TasksService.assertAssigneeInWorkspace; the answer for
 * "no such user" and "not a member here" is the same 404, so the check is not
 * a user-id oracle.
 */
export async function assertAssigneeInWorkspace(
  tx: WorkspaceTxClient,
  workspaceId: string,
  assignedToId: string,
  enforce: boolean,
): Promise<void> {
  const notFound = () => new NotFoundException(`User with ID ${assignedToId} not found`);
  if (typeof assignedToId !== 'string' || !assignedToId) throw notFound();
  const assignee = await tx.user.findUnique({
    where: { id: assignedToId },
    select: { id: true, keycloakId: true },
  });
  if (!assignee) throw notFound();
  if (!enforce) return;

  const membership = await tx.membership.findUnique({
    where: {
      userKey_workspaceId: { userKey: assignee.keycloakId ?? assignee.id, workspaceId },
    },
    select: { status: true },
  });
  if (membership?.status === MembershipStatus.ACTIVE) return;
  throw notFound();
}
