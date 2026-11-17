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
   * Make `subject` an OWNER of the workspace: the one path that PROMOTES an
   * existing membership from the control plane. Sign-in never promotes (a
   * replayed bearer must not hand OWNER back after a demotion), so an
   * ownership transfer or restore that Ops-Center decides lands here.
   *
   *  - No membership: create it ACTIVE as OWNER (the person's first
   *    workspace becomes their default, as at sign-in). Their user row is
   *    created just in time when they sign in; the key is the IdP subject.
   *  - ACTIVE membership below OWNER: raise the role. Nothing else changes.
   *  - ACTIVE OWNER already: no write, no audit row (idempotent).
   *  - SUSPENDED or REVOKED membership: left exactly as it is. Only an
   *    explicit owner resume reactivates a paused member, and a removed one
   *    is re-added by invite; the control plane naming them owner does not
   *    bypass either.
   *
   * No other member is demoted: co-owners are allowed, and the previous
   * owner's demotion is Ops-Center's to send through the entitlement.
   * The audit row is attributed to no user: the actor is the Ops-Center
   * service, which has no user row here.
   */
  async setOwner(workspaceId: string, subject: string | undefined): Promise<void> {
    const userKey = subject?.trim();
    if (!userKey) return;

    const write = await this.promoteToOwner(workspaceId, userKey);
    if (write === 'unchanged') return;
    if (write === 'inactive') {
      this.logger.warn(
        `Provisioning named an owner whose membership is not active; left unchanged ` +
          `(workspace ${workspaceId})`,
      );
      return;
    }
    await this.audit.log({
      workspaceId,
      action: write.action,
      resource: 'Membership',
      resourceId: userKey,
      details: { actor: 'ops-center-provisioning', from: write.from, to: WorkspaceRole.OWNER },
    });
    this.logger.log(
      `Provisioning set OWNER on workspace ${workspaceId} (${write.action === 'CREATE' ? 'new membership' : `was ${write.from}`})`,
    );
  }

  private async promoteToOwner(
    workspaceId: string,
    userKey: string,
  ): Promise<
    'unchanged' | 'inactive' | { action: 'CREATE' | 'UPDATE'; from: WorkspaceRole | null }
  > {
    const current = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey, workspaceId } },
    });
    if (!current) {
      const hasAny = await this.prisma.membership.findFirst({ where: { userKey } });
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
        return { action: 'CREATE', from: null };
      } catch (err) {
        // A sign-in or a concurrent provisioning call created the row first:
        // fall through to the conditional update on what is there now.
        if (!isUniqueViolation(err)) throw err;
      }
    }
    if (current && current.status !== MembershipStatus.ACTIVE) return 'inactive';
    // Conditional on status and role, so it can never reactivate a row that
    // was suspended or revoked in between, and a repeat is a no-op.
    const { count } = await this.prisma.membership.updateMany({
      where: {
        userKey,
        workspaceId,
        status: MembershipStatus.ACTIVE,
        role: { not: WorkspaceRole.OWNER },
      },
      data: { role: WorkspaceRole.OWNER },
    });
    if (count === 0) {
      if (current) return 'unchanged';
      // The row appeared during the create race; report what it is now.
      const raced = await this.prisma.membership.findUnique({
        where: { userKey_workspaceId: { userKey, workspaceId } },
      });
      return raced && raced.status !== MembershipStatus.ACTIVE ? 'inactive' : 'unchanged';
    }
    return { action: 'UPDATE', from: current?.role ?? null };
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
