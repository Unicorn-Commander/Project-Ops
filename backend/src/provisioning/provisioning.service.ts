import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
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
  constructor(private readonly prisma: PrismaService) {}

  async upsert(input: UpsertWorkspaceInput): Promise<UpsertWorkspaceResult> {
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
