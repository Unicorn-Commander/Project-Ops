import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { MembershipStatus, Prisma, WorkspaceRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ProblemDocumentException, conflictProblem } from '../common/http/problem-document';
import { endWorkspaceMembership } from '../auth/pat/pat.service';
import { countUsableOwners, hasActiveUser, lockActiveOwners } from '../workspaces/last-owner';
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
    await this.applyMembership(workspaceId, userKey, WorkspaceRole.OWNER, false);
  }

  /**
   * The explicit, ordered Ops-Center way back for a removed person: re-add
   * `subject` to the workspace. Unlike the workspace upsert, this is a
   * single-subject command that means "grant this person access now", so it is
   * allowed to flip a REVOKED tombstone back to ACTIVE (audited). The role it
   * grants is the `role` the caller sent (POREM-FU-H), defaulting to OWNER: a
   * body without a role is accepted and written exactly as it was before.
   *
   *  - No membership: create it ACTIVE at the given role, OWNER when the role
   *    is absent (their first workspace becomes their default, as at sign-in).
   *    Their user row is created just in time when they sign in; the key is
   *    the IdP subject.
   *  - REVOKED membership: flip it back to ACTIVE at the given role (audited)
   *    ONLY when `eventAt` — the instant Ops-Center decided this add — is
   *    strictly later than the row's `revokedAt`. The check lives inside the
   *    conditional UPDATE itself (`WHERE status = 'REVOKED' AND "revokedAt" <
   *    eventAt`), never as a read-then-write. An event at or before the
   *    removal (or a tombstone with no stamp to order against) answers 409
   *    with the stable code `stale_membership_event` and the row stays REVOKED:
   *    a replayed or delayed ADD can never undo a removal (POREM-R3-2).
   *  - ACTIVE or SUSPENDED membership, whatever the role sent: left exactly
   *    as it is. No silent promotion, no demotion, no reactivation, no audit
   *    row: this route never changes a live membership.
   *
   * Throws 404 for an unknown workspace (only org-bound workspaces are
   * addressable, so the control plane cannot reach the operator workspace).
   */
  async addMember(
    workspaceId: string,
    subject: string,
    eventAt: Date,
    role: WorkspaceRole = WorkspaceRole.OWNER,
  ): Promise<void> {
    const workspace = await this.getById(workspaceId);
    const userKey = subject?.trim();
    if (!userKey) return;
    await this.assertEventNotAhead(this.prisma, eventAt);
    await this.applyMembership(workspace.id, userKey, role, true, eventAt);
  }

  /**
   * POREM-R5-1 / R5-4: an event may be at most 5 seconds ahead, measured
   * against the DATABASE clock and never this node's. revokedAt is the
   * database clock and Ops-Center stamps eventAt from its database clock; an
   * app node running a minute fast would otherwise admit an event 30 seconds
   * ahead, and an eventAt ahead of the clock outranks a removal stamped with
   * the clock. Both sides of the comparison are timestamptz, so the session
   * time zone does not enter into it. Refuses with 400. Used by ADD and by
   * DELETE (there inside the removal's transaction, before any write).
   */
  private async assertEventNotAhead(
    db: Pick<Prisma.TransactionClient, '$queryRaw'>,
    eventAt: Date | undefined,
  ): Promise<void> {
    if (!eventAt) return;
    const rows = await db.$queryRaw<Array<{ ahead: boolean }>>`
      SELECT (${eventAt}::timestamptz > clock_timestamp() + interval '5 seconds') AS ahead`;
    if (rows[0]?.ahead !== false) {
      throw new BadRequestException('eventAt must not be more than 5 seconds in the future.');
    }
  }

  /**
   * Shared write behind `setOwner` (reactivateRevoked = false, role OWNER)
   * and `addMember` (reactivateRevoked = true, the role the caller sent):
   * create the `role` row when none exists, and — only when
   * `reactivateRevoked` — flip a REVOKED tombstone back to ACTIVE at
   * `role`. Any other existing row is left untouched. Returns the outcome for
   * logging.
   */
  private async applyMembership(
    workspaceId: string,
    userKey: string,
    role: WorkspaceRole,
    reactivateRevoked: boolean,
    eventAt?: Date,
  ): Promise<void> {
    const outcome = await this.writeMembership(
      workspaceId,
      userKey,
      role,
      reactivateRevoked,
      eventAt,
    );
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
        to: role,
      },
    });
    this.logger.log(
      outcome === 'reactivated'
        ? `Provisioning reactivated the removed ${role} membership on workspace ${workspaceId}`
        : `Provisioning created the ${role} membership on workspace ${workspaceId}`,
    );
  }

  /**
   * Insert the `role` row when none exists; flip a REVOKED row back to ACTIVE
   * at `role` only when `reactivateRevoked` (the explicit add-member route) AND
   * the add's `eventAt` is strictly later than the row's `revokedAt` — a check
   * that lives inside the conditional UPDATE, never as a read-then-write
   * (POREM-R3-2). The existence check and the write are not one statement, so
   * a sign-in or a concurrent provisioning call can create the row in between;
   * the unique violation that follows is treated the same as a pre-existing
   * row (nothing changed). Returns what the write did, or null for no write.
   * Throws 409 `stale_membership_event` when the row is still REVOKED and the
   * event does not postdate the removal (including a tombstone whose
   * revokedAt is null: nothing can be later than nothing).
   */
  private async writeMembership(
    workspaceId: string,
    userKey: string,
    role: WorkspaceRole,
    reactivateRevoked: boolean,
    eventAt?: Date,
    retried = false,
  ): Promise<'created' | 'reactivated' | null> {
    const current = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey, workspaceId } },
    });
    if (current?.status === MembershipStatus.REVOKED) {
      // The workspace upsert never undoes a removal (HIGH-1); only the explicit
      // add-member route may, and even then conditionally on REVOKED AND on
      // the event postdating the removal, so a concurrent explicit add that
      // already reinstated the row wins and a stale command never lands.
      if (!reactivateRevoked) return null;
      if (!eventAt) {
        // Defensive: an explicit add without an ordering instant cannot be
        // proven newer than the removal, so it is refused like a stale one.
        throw new ProblemDocumentException({
          type: 'https://example.com/problems/stale-membership-event',
          title: 'Conflict',
          status: 409,
          detail: 'The add event must carry the instant it was decided.',
          code: 'stale_membership_event',
        });
      }
      const { count } = await this.prisma.membership.updateMany({
        where: {
          userKey,
          workspaceId,
          status: MembershipStatus.REVOKED,
          revokedAt: { lt: eventAt },
        },
        data: { role, status: MembershipStatus.ACTIVE, revokedAt: null },
      });
      if (count === 1) return 'reactivated';
      const after = await this.prisma.membership.findUnique({
        where: { userKey_workspaceId: { userKey, workspaceId } },
      });
      if (after?.status === MembershipStatus.REVOKED) {
        throw new ProblemDocumentException({
          type: 'https://example.com/problems/stale-membership-event',
          title: 'Conflict',
          status: 409,
          detail:
            'The add event does not postdate the removal of this member; ' +
            'send an add decided after the removal to reinstate them.',
          code: 'stale_membership_event',
        });
      }
      return null;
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
          role,
          status: MembershipStatus.ACTIVE,
          isDefault: !hasAny,
        },
      });
      return 'created';
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // POREM-R5-7: a row appeared between the read and the create. It may be
      // a tombstone (a DELETE of a subject with no row), which the read above
      // could not see: decide again on the row as it now stands, once, so a
      // REVOKED row answers by the ordered rule (409 when stale) and is never
      // reported as an add that worked.
      if (retried) return null;
      return this.writeMembership(workspaceId, userKey, role, reactivateRevoked, eventAt, true);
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
   * access tokens that could reach it, in one transaction. A repeat call moves
   * the fence forward (POREM-R4-1); an unknown subject now still leaves a
   * tombstone (POREM-R4-6). Throws 404 for an unknown workspace. `eventAt`
   * (POREM-R3-2, optional): when Ops-Center names the instant it decided the
   * removal, the tombstone stamps revokedAt with the LATER of the event and the
   * database clock — the fence only moves forward, so an event earlier than the
   * clock cannot lower it. PO-HOOK-LAST-OWNER-1 (C11): removing the
   * workspace's last usable ACTIVE OWNER answers 409 `LAST_ADMIN` with nothing
   * written — admins are staff, not relief; that is the repo-wide invariant
   * `last-owner.ts` already enforces on the settings surfaces.
   */
  async removeMember(workspaceId: string, subject: string, eventAt?: Date): Promise<void> {
    const workspace = await this.getById(workspaceId);
    const userKey = subject?.trim();
    if (!userKey) return;
    await this.prisma.$transaction(async (tx) => {
      await this.assertEventNotAhead(tx, eventAt);
      // PO-HOOK-LAST-OWNER-1 (C11): this hook can never take the workspace's
      // last usable OWNER out of play — the same invariant the settings
      // surfaces enforce. Only an ACTIVE OWNER target row can change the owner
      // count, so only that path takes the row lock and counts; every other
      // target (admin, member, tombstone, unknown subject) runs exactly as
      // before. The guard fires ONLY when the target is itself usable (an
      // active User row sits behind the key — a never-signed-in or deactivated
      // target never held the workspace up) and no OTHER usable OWNER remains.
      // ACTIVE ADMINs are staff, not relief. The throw lands before any write,
      // so a 409 leaves the membership row untouched.
      const guardTarget = await tx.membership.findUnique({
        where: { userKey_workspaceId: { userKey, workspaceId: workspace.id } },
      });
      if (
        guardTarget &&
        guardTarget.status === MembershipStatus.ACTIVE &&
        guardTarget.role === WorkspaceRole.OWNER
      ) {
        await lockActiveOwners(tx, workspace.id);
        const locked = await tx.membership.findUnique({
          where: { userKey_workspaceId: { userKey, workspaceId: workspace.id } },
        });
        if (
          locked &&
          locked.status === MembershipStatus.ACTIVE &&
          locked.role === WorkspaceRole.OWNER &&
          (await hasActiveUser(tx, userKey)) &&
          (await countUsableOwners(tx, workspace.id, userKey)) === 0
        ) {
          throw new ProblemDocumentException({
            type: 'https://example.com/problems/last-admin',
            title: 'Conflict',
            status: 409,
            detail: `Cannot remove ${userKey}: the last active owner of workspace ${workspace.id}. Promote another member to OWNER first.`,
            code: 'LAST_ADMIN',
          });
        }
      }
      // POREM-R4-6: a removal of a subject with NO membership row still leaves
      // a REVOKED tombstone (lowest role, not default, stamped), so a later
      // replay of an OLDER ADD — which would otherwise find no row and create
      // ACTIVE OWNER — is refused with 409. ON CONFLICT falls through to the
      // normal removal below, which moves revokedAt forward (POREM-R4-1).
      if (eventAt) {
        await tx.$executeRaw`INSERT INTO memberships
            ("userKey", "workspaceId", role, status, "isDefault", "revokedAt", "createdAt")
          VALUES (${userKey}, ${workspace.id}, 'GUEST'::"WorkspaceRole",
            'REVOKED'::"MembershipStatus", false,
            GREATEST((clock_timestamp() AT TIME ZONE 'UTC'),
              (${eventAt}::timestamptz AT TIME ZONE 'UTC')),
            (clock_timestamp() AT TIME ZONE 'UTC'))
          ON CONFLICT ("userKey", "workspaceId") DO NOTHING`;
      } else {
        await tx.$executeRaw`INSERT INTO memberships
            ("userKey", "workspaceId", role, status, "isDefault", "revokedAt", "createdAt")
          VALUES (${userKey}, ${workspace.id}, 'GUEST'::"WorkspaceRole",
            'REVOKED'::"MembershipStatus", false,
            (clock_timestamp() AT TIME ZONE 'UTC'),
            (clock_timestamp() AT TIME ZONE 'UTC'))
          ON CONFLICT ("userKey", "workspaceId") DO NOTHING`;
      }
      await endWorkspaceMembership(tx, userKey, workspace.id, eventAt);
    });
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
