import { NotFoundException } from '@nestjs/common';
import { WorkspaceTxClient } from '../../prisma/prisma.service';

/**
 * PO-CLIENT-PICK-1 (B3): a caller may narrow a list by client (organization)
 * only to one of THIS workspace's organizations. The organization lookup runs
 * on the workspace-pinned tx (RLS on), names the workspace explicitly, and a
 * miss is a single generic 404: the id is not echoed, so the body neither
 * confirms nor denies that another workspace holds an organization with it.
 * Unset is the identity (the "All clients" default).
 */
export async function assertOrganizationInWorkspace(
  tx: WorkspaceTxClient,
  workspaceId: string,
  organizationId: string | null | undefined,
): Promise<void> {
  if (organizationId === undefined || organizationId === null) return;
  const target = await tx.organization.findFirst({
    where: { id: organizationId, workspaceId },
    select: { id: true },
  });
  if (!target) {
    throw new NotFoundException('Organization not found');
  }
}
