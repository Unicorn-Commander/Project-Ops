import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { MembershipStatus, Prisma, WorkspaceRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { conflictProblem } from '../common/http/problem-document';
import { endWorkspaceMembership } from '../auth/pat/pat.service';
import { ProvisionedStatus } from './dto/provision-workspace.dto';

export interface ProvisionedWorkspace {
  id: string;
  orgId: string | null;
  slug: string;
  displayName: string;
  status: string;
}

export interface UpsertWorkspaceInput {
  orgId: string;
  workspaceId?: string;
  slug: string;
  displayName: string;
  status?: ProvisionedStatus;
  /** Identity-provider subject of the workspace owner, when Ops-Center names one. */
  ownerSubject?: string;
}

export interface PatchWorkspaceInput {
  orgId: string;
  slug?: string;
  displayName?: string;
  status?: ProvisionedStatus;
}

export interface UpsertWorkspaceResult {
  workspace: ProvisionedWorkspace;
  created: boolean;
}

function normalizeUuid(value: string): string {
  return value.trim().toLowerCase();
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

/**
 * Upsert a workspace on the Ops-Center organization UUID.
 *
 * The workspace id is never replaced once chosen. The first create uses the
 * caller-supplied workspace_id, or the org UUID when none is supplied (the
 * same key the entitled-login path already uses, so PO does not mint a second
 * id). A workspace that already exists with id == org UUID and a null orgId
 * is adopted instead of duplicated.
 */
@Injectable()
export class ProvisioningService {
  private readonly logger = new Logger(ProvisioningService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async upsert(input: UpsertWorkspaceInput): Promise<UpsertWorkspaceResult> {
    const result = await this.upsertWorkspace(input);
    await this.setOwner(result.workspace.id, input.ownerSubject);
    return result;
  }

  private async upsertWorkspace(input: UpsertWorkspaceInput): Promise<UpsertWorkspaceResult> {
    const orgId = normalizeUuid(input.orgId);
    const requestedId = input.workspaceId ? normalizeUuid(input.workspaceId) : undefined;
    const slug = input.slug.trim();
    const displayName = input.displayName.trim();

    const existing = await this.findForOrg(orgId);
    if (existing) {
      // A replay with a changed body is not an error: a slug another
      // workspace already holds is left as it was.
      const workspace = await this.apply(existing, {
        orgId,
        slug: (await this.slugAvailableFor(slug, existing.id)) ? slug : undefined,
        displayName,
        status: input.status,
      });
      return { workspace, created: false };
    }

    const id = requestedId ?? orgId;
    try {
      const workspace = await this.prisma.workspace.create({
        data: {
          id,
          orgId,
          slug,
          displayName,
          status: input.status ?? 'active',
          syncedAt: new Date(),
        },
      });
      return { workspace, created: true };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const raced = await this.findForOrg(orgId);
      if (!raced) {
        throw conflictProblem('A workspace with that slug already exists.');
      }
      const workspace = await this.apply(raced, {
        orgId,
        slug,
        displayName,
        status: input.status,
      });
      return { workspace, created: false };
    }
  }

  /**
   * Create the FIRST owner membership for `subject` in the workspace, as part
   * of the idempotent workspace create-or-update (POST /provisioning/workspaces).
   *
   * This route NEVER reactivates a REVOKED tombstone (PO-REMOVE-2A / HIGH-1):
   * the POST body carries no ownership revision and its Idempotency-Key is the
   * fixed `<org_id>:project-ops`, so a delayed or retried POST — or any routine
   * sync that still names the subject as owner — cannot be told apart from a
   * fresh create. If it raised a REVOKED row, a stale command would hand OWNER
   * back to someone a removal (in-app or via DELETE .../members/:subject) has
   * since taken away. So this route only CREATES when no row exists and leaves
   * every existing row — ACTIVE, SUSPENDED or REVOKED — exactly as it is.
   *
   * The sanctioned Ops-Center way back for a removed person is the explicit,
   * ordered add-member route (`addMember` below), not this upsert. Promoting an
   * EXISTING ACTIVE member to owner stays an in-app owner action or an operator
   * action (/operator, InstanceOperatorGuard), never this route.
   *
   * No other member is demoted: co-owners are allowed, and the previous owner's
   * demotion is Ops-Center's to send through the entitlement. The audit row is
   * attributed to no user: the actor is the Ops-Center service, which has no
   * user row here.
   */
  async setOwner(workspaceId: string, subject: string | undefined): Promise<void> {
    const userKey = subject?.trim();
    if (!userKey) return;
    await this.applyOwnerMembership(workspaceId, userKey, false);
  }

  /**
   * The explicit, ordered Ops-Center way back for a removed person: re-add
   * `subject` to the workspace as OWNER. Unlike the workspace upsert, this is a
   * single-subject command that means "grant this person access now", so it is
   * allowed to flip a REVOKED tombstone back to ACTIVE at OWNER (audited).
   *
   *  - No membership: create it ACTIVE as OWNER (their first workspace becomes
   *    their default, as at sign-in). Their user row is created just in time
   *    when they sign in; the key is the IdP subject.
   *  - REVOKED membership: flip it back to ACTIVE at OWNER (audited).
   *  - ACTIVE or SUSPENDED membership, any role: left exactly as it is. No
   *    promotion, no reactivation, no audit row.
   *
   * Throws 404 for an unknown workspace (only org-bound workspaces are
   * addressable, so the control plane cannot reach the operator workspace).
   */
  async addMember(workspaceId: string, subject: string): Promise<void> {
    const workspace = await this.getById(workspaceId);
    const userKey = subject?.trim();
    if (!userKey) return;
    await this.applyOwnerMembership(workspace.id, userKey, true);
  }

  /**
   * Shared write behind `setOwner` (reactivateRevoked = false) and `addMember`
   * (true): create the OWNER row when none exists, and — only when
   * `reactivateRevoked` — flip a REVOKED tombstone back to ACTIVE OWNER. Any
   * other existing row is left untouched. Returns the outcome for logging.
   */
  private async applyOwnerMembership(
    workspaceId: string,
    userKey: string,
    reactivateRevoked: boolean,
  ): Promise<void> {
    const outcome = await this.writeOwnerMembership(workspaceId, userKey, reactivateRevoked);
    if (!outcome) {
      this.logger.log(
        `Provisioning owner exists as member: not promoted by provisioning (workspace ${workspaceId})`,
      );
      return;
    }
    await this.audit.log({
      workspaceId,
      action: 'CREATE',
      resource: 'Membership',
      resourceId: userKey,
      details: {
        actor: 'ops-center-provisioning',
        from: outcome === 'reactivated' ? MembershipStatus.REVOKED : null,
        to: WorkspaceRole.OWNER,
      },
    });
    this.logger.log(
      outcome === 'reactivated'
        ? `Provisioning reactivated the removed OWNER membership on workspace ${workspaceId}`
        : `Provisioning created the OWNER membership on workspace ${workspaceId}`,
    );
  }

  /**
   * Insert the OWNER row when none exists; flip a REVOKED row back to ACTIVE
   * OWNER only when `reactivateRevoked` (the explicit add-member route). The
   * existence check and the write are not one statement, so a sign-in or a
   * concurrent provisioning call can create the row in between; the unique
   * violation that follows is treated the same as a pre-existing row (nothing
   * changed). Returns what the write did, or null for no write.
   */
  private async writeOwnerMembership(
    workspaceId: string,
    userKey: string,
    reactivateRevoked: boolean,
  ): Promise<'created' | 'reactivated' | null> {
    const current = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey, workspaceId } },
    });
    if (current?.status === MembershipStatus.REVOKED) {
      // The workspace upsert never undoes a removal (HIGH-1); only the explicit
      // add-member route may, and even then conditionally on REVOKED so a
      // concurrent explicit add that already reinstated the row wins.
      if (!reactivateRevoked) return null;
      const { count } = await this.prisma.membership.updateMany({
        where: { userKey, workspaceId, status: MembershipStatus.REVOKED },
        data: { role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE, revokedAt: null },
      });
      return count === 1 ? 'reactivated' : null;
    }
    if (current) return null;
    const hasAny = await this.prisma.membership.findFirst({
      where: { userKey, status: { not: MembershipStatus.REVOKED } },
    });
    try {
      await this.prisma.membership.create({
        data: {
          userKey,
          workspaceId,
          role: WorkspaceRole.OWNER,
          status: MembershipStatus.ACTIVE,
          isDefault: !hasAny,
        },
      });
      return 'created';
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      return null;
    }
  }

  async getByOrg(orgId: string): Promise<ProvisionedWorkspace> {
    const workspace = await this.findForOrg(normalizeUuid(orgId));
    if (!workspace) throw new NotFoundException('Workspace not found.');
    return workspace;
  }

  async patch(input: PatchWorkspaceInput): Promise<ProvisionedWorkspace> {
    const orgId = normalizeUuid(input.orgId);
    const existing = await this.findForOrg(orgId);
    if (!existing) throw new NotFoundException('Workspace not found.');
    return this.apply(existing, {
      orgId,
      slug: input.slug?.trim(),
      displayName: input.displayName?.trim(),
      status: input.status,
    });
  }

  /**
   * Read a workspace by its id. Only workspaces bound to an Ops-Center org
   * (orgId set, by POST or adoption) are addressable here, so the control
   * plane cannot reach the operator's own bootstrap workspace by id.
   */
  async getById(workspaceId: string): Promise<ProvisionedWorkspace> {
    const workspace = await this.prisma.workspace.findUnique({ where: { id: workspaceId } });
    if (!workspace || !workspace.orgId) throw new NotFoundException('Workspace not found.');
    return workspace;
  }

  async setState(workspaceId: string, state: ProvisionedStatus): Promise<ProvisionedWorkspace> {
    const existing = await this.getById(workspaceId);
    return this.prisma.workspace.update({
      where: { id: existing.id },
      data: { status: state, syncedAt: new Date() },
    });
  }

  /**
   * End `subject`'s membership of the workspace and revoke their personal
   * access tokens that could reach it, in one transaction. An unknown subject
   * or a repeat call changes nothing. Throws 404 for an unknown workspace.
   */
  async removeMember(workspaceId: string, subject: string): Promise<void> {
    const workspace = await this.getById(workspaceId);
    await this.prisma.$transaction((tx) => endWorkspaceMembership(tx, subject, workspace.id));
  }

  private async slugAvailableFor(slug: string, workspaceId: string): Promise<boolean> {
    const holder = await this.prisma.workspace.findUnique({ where: { slug } });
    return !holder || holder.id === workspaceId;
  }

  private async findForOrg(orgId: string): Promise<ProvisionedWorkspace | null> {
    const byOrg = await this.prisma.workspace.findUnique({ where: { orgId } });
    if (byOrg) return byOrg;
    const byId = await this.prisma.workspace.findUnique({ where: { id: orgId } });
    if (!byId) return null;
    if (byId.orgId && byId.orgId !== orgId) return null;
    return byId;
  }

  private async apply(
    existing: ProvisionedWorkspace,
    desired: {
      orgId: string;
      slug?: string;
      displayName?: string;
      status?: ProvisionedStatus;
    },
  ): Promise<ProvisionedWorkspace> {
    const data: Prisma.WorkspaceUpdateInput = { syncedAt: new Date() };
    if (!existing.orgId) data.orgId = desired.orgId;
    if (desired.slug) data.slug = desired.slug;
    if (desired.displayName) data.displayName = desired.displayName;
    if (desired.status) data.status = desired.status;
    try {
      return await this.prisma.workspace.update({ where: { id: existing.id }, data });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw conflictProblem('A workspace with that slug already exists.');
      }
      throw err;
    }
  }
}
