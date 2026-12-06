import { assertWebAppChange } from '../auth/web-app-session';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Membership,
  MembershipStatus,
  Prisma,
  User,
  Workspace,
  WorkspaceRole,
} from '@prisma/client';
import { randomBytes } from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { PrismaService } from '../prisma/prisma.service';
import { MembershipService, workspaceNeedsName } from '../common/workspace/membership.service';
import { tenancyEnabled } from '../common/workspace/feature-flags';
import { UcRegistryService } from '../common/registry/uc-registry.service';
import { AuditService } from '../audit/audit.service';
import { endWorkspaceMembership } from '../auth/pat/pat.service';
import { AddMemberDto } from './dto/add-member.dto';
import { guardLastOwner } from './last-owner';

/** Uniform addMember answer (HTTP 202): never reveals whether an account exists. */
const PENDING_ADD_RESULT = { kind: 'pending' as const, status: 'pending' as const };

/**
 * PO-TWICE-F4: a retried or double-clicked create by the same person, with the
 * same name, within this window, returns the workspace they just made instead
 * of minting a second tenant. Outside the window (or a different name/user) a
 * new workspace is still created — a person may legitimately own two
 * same-named workspaces.
 */
export const WORKSPACE_CREATE_DEDUPE_SECONDS = 60;

/**
 * Workspace & member management — the "easy sharing" control plane.
 *
 * WHY this lives off the RLS chokepoint: `workspaces` and `memberships` are the
 * two tenancy CONTROL tables, deliberately NOT under Row Level Security (see
 * 20260603051046_suite_tenancy_rls_roles §6a/§7 — they are granted to
 * project_ops_app but excluded from the FORCE-RLS `scoped_tables` set, and the
 * runtime app reads `invite:<token>` rows with no GUC in AuthService.clientSignup).
 * That is exactly right here: an OWNER manages members of a workspace that is
 * NOT necessarily their *active* GUC workspace, so we must read/write these rows
 * directly via `this.prisma` rather than forcing them through `withWorkspace`
 * (which would scope to the wrong workspace and is moot for non-RLS tables).
 *
 * AUTHORIZATION model. The global WorkspaceMembershipGuard, when tenancy is ON,
 * already 403s a non-member of `:workspaceId` (the path-param feeds D4
 * addressing precedence). But the guard only proves MEMBERSHIP, not the suite
 * RANK (viewer < member < manager < admin < owner, SUITE-IDENTITY §7), and the
 * `RolesGuard` only checks the local app UserRole. So every MANAGE operation
 * re-resolves the caller's ACTIVE membership in the TARGET workspace and gates
 * on its WorkspaceRole here, independent of the flag — making manage-authz
 * correct even while tenancy is OFF (when the guard is inert).
 */
@Injectable()
export class WorkspacesService {
  private readonly logger = new Logger(WorkspacesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly membership: MembershipService,
    private readonly registry: UcRegistryService,
    private readonly audit: AuditService,
  ) {}

  // Suite role ranking (SUITE-IDENTITY §7). Higher = more privilege.
  private static readonly ROLE_RANK: Record<WorkspaceRole, number> = {
    // Below VIEWER: a guest reads only the projects they were added to.
    [WorkspaceRole.GUEST]: -1,
    [WorkspaceRole.VIEWER]: 0,
    [WorkspaceRole.MEMBER]: 1,
    [WorkspaceRole.MANAGER]: 2,
    [WorkspaceRole.ADMIN]: 3,
    [WorkspaceRole.OWNER]: 4,
  };

  static rank(role: WorkspaceRole): number {
    return WorkspacesService.ROLE_RANK[role];
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Authorization helpers
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * The caller's ACTIVE membership in `workspaceId`, or null. Keyed by the same
   * userKey contract as the rest of the suite (keycloakId ?? local id).
   */
  private async activeMembershipOf(
    user: Pick<User, 'id' | 'keycloakId'>,
    workspaceId: string,
  ): Promise<Membership | null> {
    const userKey = MembershipService.membershipKey(user);
    const m = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey, workspaceId } },
    });
    return m && m.status === MembershipStatus.ACTIVE ? m : null;
  }

  /**
   * Resolve the workspace (404 if absent) and the caller's ACTIVE membership in
   * it (403 if not a member), then require at least `minRole` rank (403 if too
   * low). Returns both so callers don't re-query. This is the single manage
   * gate — view uses the membership-only variant below.
   */
  private async requireRole(
    user: User,
    workspaceId: string,
    minRole: WorkspaceRole,
  ): Promise<{ workspace: Workspace; membership: Membership }> {
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
    });
    if (!workspace) {
      throw new NotFoundException('Workspace not found');
    }
    const membership = await this.activeMembershipOf(user, workspaceId);
    if (!membership) {
      throw new ForbiddenException('You are not a member of this workspace');
    }
    if (WorkspacesService.rank(membership.role) < WorkspacesService.rank(minRole)) {
      throw new ForbiddenException(`This action requires ${minRole} or higher in this workspace`);
    }
    return { workspace, membership };
  }

  /** View gate: workspace must exist + caller must be an ACTIVE member. */
  private async requireMember(user: User, workspaceId: string): Promise<Membership> {
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
    });
    if (!workspace) {
      throw new NotFoundException('Workspace not found');
    }
    const membership = await this.activeMembershipOf(user, workspaceId);
    if (!membership) {
      throw new ForbiddenException('You are not a member of this workspace');
    }
    return membership;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Create
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Create a workspace from a display name. Any authenticated user may create
   * one; they become its OWNER. The id is self-minted locally (uuid) — mirroring
   * the dogfood seed — and registered with uc-registry (a pure no-op unless
   * UC_REGISTRY_URL is set), so the registry and PO's local mirror agree on the
   * same id ("supplied = local"). Returns the new workspace in the switcher
   * shape so the frontend can add it without a round-trip.
   */
  async create(user: User, displayName: string) {
    const name = displayName.trim();
    if (!name) {
      throw new BadRequestException('Workspace name is required');
    }

    const id = uuidv4();
    const slug = await this.deriveUniqueSlug(name);
    const userKey = MembershipService.membershipKey(user);

    // workspaces + memberships are control-plane (no RLS); create both in one
    // local transaction so a half-created workspace (no owner membership) is
    // impossible. uc-registry registration is best-effort AFTER commit.
    //
    // PO-TWICE-F4: a retried/double-clicked create must not make two tenants.
    // Inside the SAME transaction, a per-creator pg advisory xact lock
    // serializes concurrent creates by one person, then a dedupe lookup returns
    // a just-created (WORKSPACE_CREATE_DEDUPE_SECONDS window, workspaces
    // "createdAt" column) ACTIVE-OWNER workspace with the same trimmed name
    // instead of creating again. The lock is held to commit, so the second
    // caller's lookup sees the first one's row.
    let deduplicated = false;
    const workspace = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`po-ws-create:${userKey}`}))`;

      const since = new Date(Date.now() - WORKSPACE_CREATE_DEDUPE_SECONDS * 1000);
      const existing = await tx.workspace.findFirst({
        where: {
          displayName: name,
          createdAt: { gte: since },
          memberships: {
            some: { userKey, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
          },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (existing) {
        deduplicated = true;
        return existing;
      }

      const ws = await tx.workspace.create({
        data: {
          id,
          slug,
          displayName: name,
          // Defaults (isolationMode/Tier/status) come from the schema.
        },
      });
      await tx.membership.create({
        data: {
          userKey,
          workspaceId: ws.id,
          role: WorkspaceRole.OWNER,
          status: MembershipStatus.ACTIVE,
          // Not isDefault: creating a workspace shouldn't silently move the
          // user's default tenant out from under them. They can switch to it.
          isDefault: false,
        },
      });
      return ws;
    });

    if (deduplicated) {
      // Same switcher shape as a fresh create; no second tenant, no registry
      // call, no audit CREATE (nothing was created). Workspace id only.
      this.logger.log(`workspace create deduplicated: ${workspace.id}`);
      return {
        workspaceId: workspace.id,
        slug: workspace.slug,
        displayName: workspace.displayName,
        role: WorkspaceRole.OWNER,
        isDefault: false,
        needsName: false,
        isOperator: false,
      };
    }

    // Phase E: register the canonical id with the suite SoR. No-op unless
    // UC_REGISTRY_URL is set; never throws (best-effort + loud) so a registry
    // outage can't roll back a local creation.
    const outcome = await this.registry.registerWorkspace({
      id: workspace.id,
      slug: workspace.slug,
      displayName: workspace.displayName,
      isolationMode: workspace.isolationMode,
      isolationTier: workspace.isolationTier,
    });
    if (!outcome.ok) {
      this.logger.warn(
        `uc-registry: ${outcome.message} (workspace ${workspace.id} created locally; SoR reconcile pending)`,
      );
    }

    await this.audit.log({
      workspaceId: workspace.id,
      userId: user.id,
      action: 'CREATE',
      resource: 'Workspace',
      resourceId: workspace.id,
      details: { displayName: workspace.displayName, slug: workspace.slug },
    });

    this.logger.log(
      `Workspace created: ${workspace.displayName} (${workspace.slug}) ${workspace.id} by ${user.email} as OWNER`,
    );

    // Switcher shape (matches ActiveWorkspaceMembership) so the FE can append it.
    return {
      workspaceId: workspace.id,
      slug: workspace.slug,
      displayName: workspace.displayName,
      role: WorkspaceRole.OWNER,
      isDefault: false,
      // The creator typed this name, so there is nothing to prompt for.
      needsName: false,
      // A freshly created tenant workspace is never the operator workspace.
      isOperator: false,
    };
  }

  /**
   * Rename a workspace (OWNER or ADMIN). This is how an owner replaces the
   * placeholder name a workspace gets when no org name was known at creation.
   * Only the display name changes; the slug and id stay as they are.
   *
   * Creation registers the workspace with uc-registry, so a rename must
   * re-assert it: the registry POST is idempotent on the supplied uuid and the
   * stable Idempotency-Key, so this only syncs the new display name to the SoR
   * (best-effort + loud, like creation — a registry outage never breaks a
   * local rename).
   */
  async rename(user: User, workspaceId: string, displayName: string) {
    const name = displayName.trim();
    if (!name) {
      throw new BadRequestException('Workspace name is required');
    }
    const { workspace, membership } = await this.requireRole(
      user,
      workspaceId,
      WorkspaceRole.ADMIN,
    );
    const updated = await this.prisma.workspace.update({
      where: { id: workspaceId },
      data: { displayName: name },
    });

    const outcome = await this.registry.registerWorkspace({
      id: updated.id,
      slug: updated.slug,
      displayName: updated.displayName,
      isolationMode: updated.isolationMode,
      isolationTier: updated.isolationTier,
    });
    if (!outcome.ok) {
      this.logger.warn(
        `uc-registry: ${outcome.message} (workspace ${updated.id} renamed locally; SoR reconcile pending)`,
      );
    }

    await this.audit.log({
      workspaceId,
      userId: user.id,
      action: 'UPDATE',
      resource: 'Workspace',
      resourceId: workspaceId,
      details: { displayName: { from: workspace.displayName, to: updated.displayName } },
    });
    return {
      workspaceId: updated.id,
      slug: updated.slug,
      displayName: updated.displayName,
      role: membership.role,
      isDefault: membership.isDefault,
      needsName: workspaceNeedsName(updated),
      isOperator: updated.id === this.membership.bootstrapWorkspaceId,
    };
  }

  /**
   * Slugify a display name and ensure global uniqueness (the slug column is
   * UNIQUE). Falls back to numeric suffixes, then a short random suffix, so a
   * pathological name (all punctuation) still yields a valid unique slug.
   */
  private async deriveUniqueSlug(displayName: string): Promise<string> {
    const base =
      displayName
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'workspace';

    // Pull existing slugs that could collide in one query, then pick the first
    // free candidate locally (avoids a findUnique-per-attempt loop).
    const taken = new Set(
      (
        await this.prisma.workspace.findMany({
          where: { slug: { startsWith: base } },
          select: { slug: true },
        })
      ).map((w) => w.slug),
    );

    if (!taken.has(base)) return base;
    for (let i = 2; i < 1000; i++) {
      const candidate = `${base}-${i}`;
      if (!taken.has(candidate)) return candidate;
    }
    // Extremely unlikely; guarantee termination with a random suffix.
    return `${base}-${randomBytes(3).toString('hex')}`;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Members — list
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * List members of a workspace (any active member may view). Each entry joins
   * the membership (role/status/isDefault) with the resolved user identity when
   * the userKey matches a User.keycloakId OR a local user id, and surfaces
   * pending `invite:<token>` rows as invites (no user yet).
   */
  async listMembers(user: User, workspaceId: string) {
    const callerMembership = await this.requireMember(user, workspaceId);
    const showTokenCounts = callerMembership.role === WorkspaceRole.OWNER;

    // PO-REMOVE-5: a REVOKED tombstone is NOT a member — the list answers
    // "who are the members", so it excludes revoked rows (pending invites and
    // SUSPENDED members stay: they are still managed from here).
    const memberships = await this.prisma.membership.findMany({
      where: { workspaceId, status: { not: MembershipStatus.REVOKED } },
      orderBy: { createdAt: 'asc' },
    });

    // Resolve identities in one batch. The userKey is uchub sub == keycloakId
    // for SSO users, but local/portal users have no keycloakId and are keyed by
    // local id — so match on EITHER.
    const realKeys = memberships.map((m) => m.userKey).filter((k) => !k.startsWith('invite:'));
    const users = realKeys.length
      ? await this.prisma.user.findMany({
          where: {
            OR: [{ keycloakId: { in: realKeys } }, { id: { in: realKeys } }],
          },
          select: {
            id: true,
            keycloakId: true,
            email: true,
            firstName: true,
            lastName: true,
          },
        })
      : [];
    const byKey = new Map<string, (typeof users)[number]>();
    for (const u of users) {
      if (u.keycloakId) byKey.set(u.keycloakId, u);
      byKey.set(u.id, u);
    }
    const userIds = users.map((u) => u.id);
    const removalTokens =
      showTokenCounts && userIds.length
        ? await this.prisma.personalAccessToken.groupBy({
            by: ['userId', 'workspaceId'],
            where: {
              userId: { in: userIds },
              revokedAt: null,
              OR: [{ workspaceId }, { workspaceId: null }],
            },
            _count: { _all: true },
          })
        : [];
    const liveTokens =
      showTokenCounts && userIds.length
        ? await this.prisma.personalAccessToken.groupBy({
            by: ['userId', 'workspaceId'],
            where: {
              userId: { in: userIds },
              workspaceId,
              revokedAt: null,
              OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
            },
            _count: { _all: true },
          })
        : [];
    const tokenCounts = new Map(
      liveTokens
        .filter((row) => row.workspaceId === workspaceId)
        .map((row) => [row.userId, row._count._all]),
    );
    const removalCounts = new Map(
      removalTokens
        .filter((row) => row.workspaceId === workspaceId)
        .map((row) => [row.userId, row._count._all]),
    );
    const legacyCounts = new Map(
      removalTokens
        .filter((row) => row.workspaceId === null)
        .map((row) => [row.userId, row._count._all]),
    );
    const otherActive =
      showTokenCounts && tenancyEnabled() && realKeys.length
        ? await this.prisma.membership.findMany({
            where: {
              userKey: { in: realKeys },
              status: MembershipStatus.ACTIVE,
              workspaceId: { not: workspaceId },
            },
            select: { userKey: true },
          })
        : [];
    const hasOtherActive = new Set(otherActive.map((row) => row.userKey));

    return memberships.map((m) => {
      const pending = m.userKey.startsWith('invite:');
      const u = pending ? undefined : byKey.get(m.userKey);
      return {
        userKey: m.userKey,
        role: m.role,
        status: m.status,
        isDefault: m.isDefault,
        pending,
        ...(showTokenCounts
          ? {
              liveTokenCount: u ? (tokenCounts.get(u.id) ?? 0) : 0,
              boundTokenCount: u ? (removalCounts.get(u.id) ?? 0) : 0,
              removalTokenCount: u
                ? (removalCounts.get(u.id) ?? 0) +
                  (hasOtherActive.has(m.userKey) ? 0 : (legacyCounts.get(u.id) ?? 0))
                : 0,
            }
          : {}),
        createdAt: m.createdAt,
        user: u
          ? {
              id: u.id,
              email: u.email,
              firstName: u.firstName,
              lastName: u.lastName,
              name: `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() || u.email,
            }
          : null,
      };
    });
  }

  /** Pause or resume a member without changing or revoking their tokens. */
  async setMemberPaused(user: User, workspaceId: string, targetUserKey: string, paused: boolean) {
    assertWebAppChange();
    await this.requireRole(user, workspaceId, WorkspaceRole.OWNER);
    if (targetUserKey.startsWith('invite:')) {
      throw new BadRequestException('A pending invite cannot be paused or resumed');
    }
    const target = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey: targetUserKey, workspaceId } },
    });
    if (!target || target.status === MembershipStatus.REVOKED) {
      throw new NotFoundException('Member not found in this workspace');
    }
    const status = paused ? MembershipStatus.SUSPENDED : MembershipStatus.ACTIVE;
    if (target.status !== status) {
      if (paused) {
        const write = (tx: Prisma.TransactionClient) =>
          tx.membership.update({
            where: { userKey_workspaceId: { userKey: targetUserKey, workspaceId } },
            data: { status },
          });
        // Pausing can take the last usable owner out of play: lock, count and
        // write in one transaction.
        await guardLastOwner(this.prisma, workspaceId, targetUserKey, 'pause', write);
      } else {
        // PO-REMOVE-2D: resume is conditional on the row STILL being SUSPENDED.
        // A removal that committed REVOKED after the read above must not be
        // resurrected to ACTIVE by a stale resume — that is neither an add nor
        // an invitation. If the conditional write matches nothing, the row
        // changed under us (a removal won); refuse with a conflict.
        const { count } = await this.prisma.membership.updateMany({
          where: { userKey: targetUserKey, workspaceId, status: MembershipStatus.SUSPENDED },
          data: { status: MembershipStatus.ACTIVE },
        });
        if (count !== 1) {
          throw new ConflictException(
            'This member changed while being resumed; reload and try again.',
          );
        }
      }
      await this.audit.log({
        workspaceId,
        userId: user.id,
        action: 'UPDATE',
        resource: 'Membership',
        resourceId: targetUserKey,
        details: { from: target.status, to: status },
      });
    }
    return { userKey: targetUserKey, role: target.role, status };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Members — add / share
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Add (or re-share with) a member by email. OWNER or ADMIN only.
   *
   *  - If the email matches an existing User → create an ACTIVE Membership on
   *    their userKey (keycloakId ?? id), or re-activate a REVOKED one with the
   *    requested role. Immediate access.
   *  - An existing ACTIVE member is never changed here: 409, use the
   *    role-change endpoint. A paused member: 400, resume them.
   *  - If no user exists yet → create a provisional `invite:<token>` membership
   *    (the same control-plane binding inviteToPortal/clientSignup use) and
   *    return a shareable invite link. When that person signs up via the link,
   *    clientSignup reconciles the token onto their real userKey.
   *
   */
  async addMember(user: User, workspaceId: string, dto: AddMemberDto) {
    assertWebAppChange();
    await this.requireRole(user, workspaceId, WorkspaceRole.ADMIN);

    const email = dto.email.trim();
    const role = dto.role ?? WorkspaceRole.MEMBER;

    // Guard: an ADMIN cannot grant OWNER via the share path (DTO already omits
    // OWNER, but enforce in case of a hand-rolled request). Co-owners are added
    // via the role-change endpoint by an existing OWNER.
    if (role === WorkspaceRole.OWNER) {
      throw new BadRequestException(
        'Cannot grant OWNER by invite; use the role-change endpoint as an OWNER',
      );
    }

    // Match an existing user CASE-INSENSITIVELY: the codebase stores emails with
    // their original case (login/findByEmail compare exact), so a strict
    // lowercase lookup could miss a stored mixed-case email and wrongly issue an
    // invite to someone who already has an account. A case-insensitive match is
    // strictly safer here.
    const existing = await this.prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
    });

    if (existing) {
      const userKey = MembershipService.membershipKey(existing);
      const current = await this.prisma.membership.findUnique({
        where: { userKey_workspaceId: { userKey, workspaceId } },
      });
      if (current?.status === MembershipStatus.ACTIVE) {
        // Never a silent role change: that is updateMemberRole's job, with its
        // OWNER-only check and its last-owner guard.
        throw new ConflictException(
          'This person is already a member of this workspace; use change role instead.',
        );
      }
      if (current?.status === MembershipStatus.SUSPENDED) {
        throw new BadRequestException('Member is paused. Resume them instead.');
      }
      // A REVOKED row is never a usable owner, so reactivating it with the
      // requested role cannot take one out of play; the last-owner rule
      // (`guardLastOwner`) belongs to the paths that can.
      if (current) await this.reactivateRevoked(userKey, workspaceId, role);
      else await this.createActiveMember(userKey, workspaceId, role);

      await this.audit.log({
        workspaceId,
        userId: user.id,
        action: 'CREATE',
        resource: 'Membership',
        resourceId: userKey,
        details: {
          email,
          role,
          mode: current ? 'reactivated-user' : 'existing-user',
        },
      });
      this.logger.log(
        `Member added: ${email} -> ${role}@${workspaceId} by ${user.email} (existing user)`,
      );

      return PENDING_ADD_RESULT;
    }

    // PO-1: an unknown email answers exactly like a known one, so an ADMIN
    // cannot probe which emails have an account. Nothing is written and no
    // link is minted here; a new person joins through a manual invitation
    // token created by the workspace owner in settings. Members already in
    // this workspace (409 active, 400 paused) still get a specific answer:
    // they are visible in the admin's own member list, so nothing leaks.
    return PENDING_ADD_RESULT;
  }

  /**
   * Turn a REVOKED membership back on. The write is conditional on the row
   * still being REVOKED, so a concurrent change can never be overwritten.
   */
  private async reactivateRevoked(userKey: string, workspaceId: string, role: WorkspaceRole) {
    // POREM-R3-1: an explicit add clears `revokedAt` in the same statement —
    // the row is no longer a tombstone, so a later removal starts fresh.
    const { count } = await this.prisma.membership.updateMany({
      where: { userKey, workspaceId, status: MembershipStatus.REVOKED },
      data: { role, status: MembershipStatus.ACTIVE, revokedAt: null },
    });
    if (count !== 1) {
      throw new ConflictException(
        'This membership changed while it was being added; reload and try again.',
      );
    }
    return this.prisma.membership.findUniqueOrThrow({
      where: { userKey_workspaceId: { userKey, workspaceId } },
    });
  }

  /** Create a new ACTIVE membership; a row created meanwhile answers 409. */
  private async createActiveMember(userKey: string, workspaceId: string, role: WorkspaceRole) {
    try {
      return await this.prisma.membership.create({
        data: {
          userKey,
          workspaceId,
          role,
          status: MembershipStatus.ACTIVE,
          isDefault: false,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException(
          'This person is already a member of this workspace; use change role instead.',
        );
      }
      throw err;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Members — change role
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Change a member's role. OWNER only. Never demote the LAST active OWNER
   * (that would orphan the workspace). Promoting another member to OWNER is
   * allowed (co-owner). A no-op same-role change is allowed (idempotent).
   */
  async updateMemberRole(
    user: User,
    workspaceId: string,
    targetUserKey: string,
    newRole: WorkspaceRole,
  ) {
    assertWebAppChange();
    await this.requireRole(user, workspaceId, WorkspaceRole.OWNER);

    const target = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey: targetUserKey, workspaceId } },
    });
    if (!target || target.status !== MembershipStatus.ACTIVE) {
      throw new NotFoundException('Member not found in this workspace');
    }

    // Last-owner protection: moving the SOLE usable OWNER off OWNER is refused
    // inside the same transaction as the write, behind the owner-row lock.
    // Promotion to OWNER can never remove an owner, so it writes directly.
    const write = (tx: Prisma.TransactionClient) =>
      tx.membership.update({
        where: { userKey_workspaceId: { userKey: targetUserKey, workspaceId } },
        data: { role: newRole },
      });
    const updated =
      newRole === WorkspaceRole.OWNER
        ? await write(this.prisma)
        : await guardLastOwner(this.prisma, workspaceId, targetUserKey, 'demote', write);

    await this.audit.log({
      workspaceId,
      userId: user.id,
      action: 'UPDATE',
      resource: 'Membership',
      resourceId: targetUserKey,
      details: { from: target.role, to: newRole },
    });
    this.logger.log(
      `Member role changed: ${targetUserKey} ${target.role}->${newRole} @${workspaceId} by ${user.email}`,
    );

    return {
      userKey: updated.userKey,
      role: updated.role,
      status: updated.status,
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Members — remove
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Remove a member (tombstone the membership row as REVOKED; the row stays so
   * no sign-in path can silently re-grant access). OWNER only. Blocks removing
   * the last active OWNER. Pending `invite:<token>` rows can always be removed
   * (revoking an outstanding invite). Workspace-bound tokens are revoked;
   * legacy unbound tokens follow the shared tenancy-aware rule. A row already
   * REVOKED answers 404, exactly as a deleted row did before the tombstone.
   */
  async removeMember(user: User, workspaceId: string, targetUserKey: string) {
    assertWebAppChange();
    await this.requireRole(user, workspaceId, WorkspaceRole.OWNER);

    const target = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey: targetUserKey, workspaceId } },
    });
    if (!target || target.status === MembershipStatus.REVOKED) {
      throw new NotFoundException('Member not found in this workspace');
    }

    // Last-owner check and the Ops-Center route's transactional revocation
    // rule in ONE transaction behind the owner-row lock.
    const ended = await guardLastOwner(this.prisma, workspaceId, targetUserKey, 'remove', (tx) =>
      endWorkspaceMembership(tx, targetUserKey, workspaceId),
    );

    await this.audit.log({
      workspaceId,
      userId: user.id,
      action: 'DELETE',
      resource: 'Membership',
      resourceId: targetUserKey,
      details: {
        role: target.role,
        pending: targetUserKey.startsWith('invite:'),
        tokensRevoked: ended.tokensRevoked,
      },
    });
    this.logger.log(
      `Member removed: ${targetUserKey} (${target.role}) @${workspaceId} by ${user.email}`,
    );

    return { removed: true, userKey: targetUserKey, tokensRevoked: ended.tokensRevoked };
  }

  private frontendUrl(): string {
    return this.config.get<string>('FRONTEND_URL') || 'https://projectops.unicorncommander.ai';
  }
}
