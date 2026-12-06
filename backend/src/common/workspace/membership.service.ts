import { ForbiddenException, HttpException, Injectable, Logger } from '@nestjs/common';
import { workspaceUnavailableProblem } from '../http/problem-document';
import { ConfigService } from '@nestjs/config';
import { Membership, MembershipStatus, Prisma, User, WorkspaceRole } from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { PrismaService } from '../../prisma/prisma.service';
import { resolveUserAccess } from '../../auth/access-list';
import { tenancyEnabled } from './feature-flags';
import { DEFAULT_WORKSPACE_FALLBACK } from './workspace.util';
import { ProjectCaller, projectCallerFrom } from './project-visibility';
import { OwnershipReconcileException } from './ownership-reconcile.exception';

/** Workspace lifecycle states that refuse every workspace-scoped request. */
const LOCKED_WORKSPACE_STATUSES: readonly string[] = ['suspended', 'archived', 'deleting'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type EffectiveWorkspaceMembership = Pick<
  Membership,
  'workspaceId' | 'status' | 'isDefault' | 'createdAt'
>;

/**
 * Select the workspace used when a request or session has no explicit target.
 * Keep this pure so provisioning can predict the result after its own writes.
 */
export function selectEffectiveWorkspace(
  memberships: readonly EffectiveWorkspaceMembership[],
  tenancyIsEnabled: boolean,
  bootstrapWorkspaceId: string,
  entitlementWorkspaceId?: string | null,
): string {
  if (!tenancyIsEnabled) return bootstrapWorkspaceId;

  const rows = memberships.filter((membership) => membership.status === MembershipStatus.ACTIVE);
  if (
    entitlementWorkspaceId &&
    !memberships.some((membership) => membership.workspaceId === entitlementWorkspaceId)
  ) {
    const hasNonRevokedMembership = memberships.some(
      (membership) => membership.status !== MembershipStatus.REVOKED,
    );
    rows.push({
      workspaceId: entitlementWorkspaceId,
      status: MembershipStatus.ACTIVE,
      isDefault: !hasNonRevokedMembership,
      // The upsert's createdAt is assigned at commit time. Existing rows are
      // older than a new membership, so use the current instant for the
      // pre-write prediction rather than elevating the synthetic row.
      createdAt: new Date(),
    });
  }

  const selected = [...rows].sort((a, b) => {
    const defaultOrder = Number(b.isDefault) - Number(a.isDefault);
    if (defaultOrder !== 0) return defaultOrder;
    const aCreatedAt = a.createdAt instanceof Date ? a.createdAt.getTime() : 0;
    const bCreatedAt = b.createdAt instanceof Date ? b.createdAt.getTime() : 0;
    return aCreatedAt - bCreatedAt;
  })[0];
  return selected?.workspaceId ?? bootstrapWorkspaceId;
}

/**
 * Name given to an entitled workspace when neither Ops-Center nor the sign-in
 * token carries an org name. The owner is prompted to rename it (needsName).
 */
export const UNNAMED_WORKSPACE_DISPLAY_NAME = 'New workspace';

/**
 * True when the workspace still has a placeholder name the owner should
 * replace: the current fallback, or the ID-like `Organization <first 8 of the
 * org id>` that sign-in used to write. The org id of a legacy workspace may be
 * its own id (orgless provisioning), so both ids are probed.
 */
export function workspaceNeedsName(ws: {
  id: string;
  orgId?: string | null;
  displayName: string;
}): boolean {
  const name = ws.displayName.trim();
  if (!name || name === UNNAMED_WORKSPACE_DISPLAY_NAME) return true;
  // The legacy writer used the first 8 chars of the org id, hyphens and case
  // intact. A legacy workspace's org id is its own id (orgless provisioning),
  // so probe ws.id too when orgId is absent: `Organization 1a2b3c4d` must be
  // recognized as a placeholder, not a chosen name.
  return [ws.id, ws.orgId].some(
    (id): id is string => !!id && name === `Organization ${id.slice(0, 8)}`,
  );
}

/**
 * A single switcher-ready entry describing one workspace the caller actively
 * belongs to. This is the canonical shape the frontend workspace switcher
 * (Phase C3, mirroring Meeting-Ops' OrgContext) consumes: it joins the
 * membership (role / isDefault) with the workspace identity (slug /
 * displayName). It is returned ONLY in JSON response bodies (login / profile)
 * — never embedded in the JWT.
 */
/** Sign-in hooks for `ensureEntitledWorkspace`. */
export interface EntitledSignInOptions {
  /**
   * An UNCACHED Ops-Center answer for the org's workspace role, fetched before
   * the lifecycle transaction and reconciled only when an existing OWNER
   * membership is about to be demoted. The function form remains for direct
   * service callers that predate the SSO transaction wrapper.
   */
  freshRole?: WorkspaceRole | (() => Promise<WorkspaceRole>);
  /** Workspace lifecycle rows already locked by the outer identity fence. */
  lockedWorkspaceIds?: readonly string[];
  /** Candidate id reserved by the outer fence for a new slug workspace. */
  workspaceIdHint?: string;
}

export interface ActiveWorkspaceMembership {
  workspaceId: string;
  slug: string;
  displayName: string;
  role: WorkspaceRole;
  isDefault: boolean;
  /**
   * True when the workspace still carries a placeholder name (no org name was
   * known when it was created). The dashboard prompts an owner to rename it.
   */
  needsName: boolean;
  /**
   * True when this is the INSTANCE-OPERATOR workspace (DEFAULT_WORKSPACE_ID),
   * the only workspace from which the `/operator/*` routes behind
   * InstanceOperatorGuard answer. The frontend uses it to decide whether an
   * admin form may offer global fields (role, active flag) at all.
   */
  isOperator: boolean;
}

/**
 * Workspace membership resolution + gating (SUITE-IDENTITY §3, §D5).
 *
 * The cross-app contract: a valid uchub token JIT-provisions the User row, but
 * grants ZERO workspace access until an explicit Membership row exists. The
 * allow-list (PROJECT_OPS_ACCESS_LIST) is a membership-SEEDING convenience —
 * NOT "the tenant". Membership is what gates.
 *
 * Rollout-safety: every gate here is a no-op while PROJECT_OPS_TENANCY_ENABLED
 * is off (its default). With the flag off, callers fall back to
 * DEFAULT_WORKSPACE_ID exactly as before this change. With the flag on,
 * workspace routes 403 without an active membership and the membership-derived
 * workspace drives the RLS GUC.
 */
@Injectable()
export class MembershipService {
  private readonly logger = new Logger(MembershipService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  private get enabled(): boolean {
    return tenancyEnabled((k) => this.config.get<string>(k));
  }

  /**
   * Expose the feature flag to workspace-aware services that need to preserve
   * the legacy app-role behavior while tenancy is disabled. Once tenancy is
   * enabled, callers must use the active membership role instead.
   */
  isTenancyEnabled(): boolean {
    return this.enabled;
  }

  /** The single bootstrap/dogfood workspace id seeded by the RLS migration. */
  get bootstrapWorkspaceId(): string {
    return this.config.get<string>('DEFAULT_WORKSPACE_ID', DEFAULT_WORKSPACE_FALLBACK);
  }

  /**
   * The membership key for a user == uchub `sub` == User.keycloakId. Local
   * (non-SSO) users have no keycloakId; their membership key falls back to the
   * local user id so the dogfood seed still resolves.
   */
  static membershipKey(user: Pick<User, 'id' | 'keycloakId'>): string {
    return user.keycloakId ?? user.id;
  }

  /** All ACTIVE memberships for a user (keyed by sub/keycloakId or local id). */
  async listActiveMemberships(user: Pick<User, 'id' | 'keycloakId'>): Promise<Membership[]> {
    const userKey = MembershipService.membershipKey(user);
    return this.prisma.membership.findMany({
      where: { userKey, status: MembershipStatus.ACTIVE },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    });
  }

  /**
   * The caller's ACTIVE memberships, enriched with workspace identity for the
   * frontend switcher: `{ workspaceId, slug, displayName, role, isDefault }`.
   *
   * Built on top of `listActiveMemberships` (which already applies the
   * default-first ordering), then joined to the local Workspace rows in a
   * single batch query (no N+1). A membership whose Workspace row is not
   * present locally is dropped — without a slug/displayName it cannot be
   * rendered as a switcher entry, and surfacing a half-populated entry would
   * break the switcher's slug-keyed lookup. The default-first ordering from
   * `listActiveMemberships` is preserved.
   */
  async listActiveWorkspaces(
    user: Pick<User, 'id' | 'keycloakId'>,
  ): Promise<ActiveWorkspaceMembership[]> {
    const memberships = await this.listActiveMemberships(user);
    if (memberships.length === 0) return [];

    const workspaces = await this.prisma.workspace.findMany({
      where: { id: { in: memberships.map((m) => m.workspaceId) } },
      select: { id: true, orgId: true, slug: true, displayName: true, status: true },
    });
    const byId = new Map(workspaces.map((w) => [w.id, w]));

    const result: ActiveWorkspaceMembership[] = [];
    for (const m of memberships) {
      const ws = byId.get(m.workspaceId);
      if (!ws) {
        this.logger.warn(
          `Skipping switcher entry for ${MembershipService.membershipKey(user)}: workspace ${m.workspaceId} not present locally`,
        );
        continue;
      }
      // A suspended, archived, or deleting workspace refuses every request, so
      // offering it as a switch target would only land the user on the notice
      // again. This includes the bootstrap/operator workspace.
      const isOperator = m.workspaceId === this.bootstrapWorkspaceId;
      if (LOCKED_WORKSPACE_STATUSES.includes(ws.status)) continue;
      result.push({
        workspaceId: m.workspaceId,
        slug: ws.slug,
        displayName: ws.displayName,
        role: m.role,
        isDefault: m.isDefault,
        needsName: workspaceNeedsName(ws),
        isOperator,
      });
    }
    return result;
  }

  /**
   * Lifecycle of a workspace row, or null when the row is not local.
   * Provisioning writes `active`, `suspended`, `archived`, or `deleting`.
   */
  async getWorkspaceStatus(workspaceId: string): Promise<string | null> {
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { status: true },
    });
    return workspace?.status ?? null;
  }

  /**
   * A suspended, archived, or deleting workspace is closed to every
   * workspace-scoped request, reads included: 403 `workspace_suspended` or
   * `workspace_archived`. PO-STATE-1 R2-1: the bootstrap workspace is NOT
   * exempt. A locked row is a locked workspace whatever id it carries, so the
   * real status is checked for every workspace id; a missing row stays open,
   * exactly as before.
   */
  async assertWorkspaceOpen(workspaceId: string): Promise<void> {
    const status = await this.getWorkspaceStatus(workspaceId);
    if (status !== null && LOCKED_WORKSPACE_STATUSES.includes(status)) {
      throw workspaceUnavailableProblem(workspaceId, status);
    }
  }

  /**
   * The FOR SHARE-locked form of `assertWorkspaceOpen` (PO-STATE-1 R2-2), for
   * a transaction that is about to WRITE to `workspaceId`: the workspace row
   * is locked FOR SHARE on the caller's own transaction client first (same
   * pattern as the invitation accept in workspace-invitations.service), so a
   * suspend / archive / delete that commits BEFORE the lock is taken is seen
   * by the read below, and one that wants the row WAITS for this transaction.
   * Same statuses, same problem documents, same missing-row-is-open rule as
   * the unlocked check.
   */
  async assertWorkspaceOpenInTx(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    lock: 'share' | 'update' = 'share',
  ): Promise<void> {
    // Production transaction clients always expose $queryRaw. The guard keeps
    // the service's small model-only unit-test doubles usable as well. A
    // caller that may rename or otherwise update the row must take FOR UPDATE
    // up front; SHARE-to-UPDATE upgrades are a deadlock cycle under concurrent
    // first logins.
    if (typeof tx.$queryRaw === 'function') {
      if (lock === 'update') {
        await tx.$queryRaw`SELECT id FROM workspaces WHERE id=${workspaceId} FOR UPDATE`;
      } else {
        await tx.$queryRaw`SELECT id FROM workspaces WHERE id=${workspaceId} FOR SHARE`;
      }
    }
    const workspace = await tx.workspace.findUnique({
      where: { id: workspaceId },
      select: { status: true },
    });
    const status = workspace?.status ?? null;
    if (status !== null && LOCKED_WORKSPACE_STATUSES.includes(status)) {
      throw workspaceUnavailableProblem(workspaceId, status);
    }
  }

  /**
   * Check a workspace before an SSO identity can be linked or created. The
   * transaction is deliberately short: it takes the same row lock as the
   * later entitlement-provisioning transaction, and returns the stable
   * lifecycle problem before any identity mutation is attempted.
   */
  async assertWorkspaceOpenForSignIn(workspaceId: string): Promise<void> {
    await this.runWorkspaceTransaction((tx) => this.assertWorkspaceOpenInTx(tx, workspaceId));
  }

  /** Refuse a locally-issued session whose effective workspace is locked. */
  async assertSessionWorkspaceOpen(user: Pick<User, 'id' | 'keycloakId'>): Promise<string> {
    const memberships = this.enabled ? await this.listActiveMemberships(user) : [];
    const workspaceId = selectEffectiveWorkspace(
      memberships,
      this.enabled,
      this.bootstrapWorkspaceId,
    );
    await this.assertWorkspaceOpenForSignIn(workspaceId);
    return workspaceId;
  }

  /** Run session issuance while the effective workspace row is locked. */
  async withSessionFence<T>(
    user: Pick<User, 'id' | 'keycloakId'>,
    fn: (workspaceId: string) => Promise<T>,
    requestedWorkspaceId?: string,
  ): Promise<T> {
    return this.runWorkspaceTransaction(async (tx) => {
      const memberships = this.enabled
        ? await tx.membership.findMany({
            where: {
              userKey: MembershipService.membershipKey(user),
              status: MembershipStatus.ACTIVE,
            },
          })
        : [];
      const workspaceId =
        requestedWorkspaceId?.trim() ||
        selectEffectiveWorkspace(memberships, this.enabled, this.bootstrapWorkspaceId);
      await this.assertWorkspaceOpenInTx(tx, workspaceId, 'share');
      return fn(workspaceId);
    });
  }

  /** Lock several lifecycle rows in one deterministic order before identity writes. */
  async assertWorkspacesOpenInTx(
    tx: Prisma.TransactionClient,
    workspaceIds: readonly string[],
    lock: 'share' | 'update' = 'share',
    options: { skipLocked?: boolean } = {},
  ): Promise<readonly string[]> {
    const open: string[] = [];
    for (const workspaceId of [...new Set(workspaceIds)].sort()) {
      try {
        await this.assertWorkspaceOpenInTx(tx, workspaceId, lock);
        open.push(workspaceId);
      } catch (err) {
        if (!options.skipLocked || !(err instanceof HttpException)) throw err;
      }
    }
    return open;
  }

  /** Use the real interactive transaction in production; test doubles may expose model methods only. */
  private async runWorkspaceTransaction<T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    if (typeof this.prisma.$transaction === 'function') {
      return this.prisma.$transaction(fn);
    }
    return fn(this.prisma as unknown as Prisma.TransactionClient);
  }

  /** Resolve an Ops-Center org to its local workspace without locking it. */
  async entitledWorkspaceIdInTx(
    tx: Prisma.TransactionClient,
    orgId: string,
  ): Promise<string | null> {
    const org = orgId.trim();
    if (!org) return null;
    if (org === this.bootstrapWorkspaceId) return org;
    if (UUID_RE.test(org)) {
      const row = await tx.workspace.findUnique({ where: { id: org }, select: { id: true } });
      return row?.id ?? null;
    }
    const slug = `org-${
      org
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || 'tenant'
    }`;
    const row = await tx.workspace.findUnique({ where: { slug }, select: { id: true } });
    return row?.id ?? null;
  }

  /** True iff the user has an ACTIVE membership in `workspaceId`. */
  async isActiveMember(
    user: Pick<User, 'id' | 'keycloakId'>,
    workspaceId: string,
  ): Promise<boolean> {
    const userKey = MembershipService.membershipKey(user);
    const m = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey, workspaceId } },
    });
    return !!m && m.status === MembershipStatus.ACTIVE;
  }

  /** Return the active workspace role for a user, or null when membership is absent/inactive. */
  async getActiveMembershipRole(
    user: Pick<User, 'id' | 'keycloakId'>,
    workspaceId: string,
  ): Promise<WorkspaceRole | null> {
    const userKey = MembershipService.membershipKey(user);
    const membership = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey, workspaceId } },
      select: { role: true, status: true },
    });
    return membership?.status === MembershipStatus.ACTIVE ? membership.role : null;
  }

  /**
   * Resolve the workspace a request should run in for `user`, and ensure the
   * user is an active member of it.
   *
   *  - Flag OFF (default): returns the requested/default workspace WITHOUT a
   *    membership check (today's single-tenant behavior, never throws).
   *  - Flag ON: the user must have an active membership; an allow-listed user
   *    with no membership is seeded JIT into the bootstrap workspace; anyone
   *    else gets a 403. The requested workspace (path/header/claim) must be one
   *    the user actually belongs to, else 403.
   *
   * @param requestedWorkspaceId optional explicit target (from path/header/claim).
   */
  async resolveAndAuthorize(user: User, requestedWorkspaceId?: string | null): Promise<string> {
    const fallback = this.bootstrapWorkspaceId;

    if (!this.enabled) {
      // Inert: behave exactly as before — claim/requested wins, else default.
      return requestedWorkspaceId?.trim() || fallback;
    }

    // Tenancy live: membership gates. Seed allow-listed users JIT.
    await this.ensureSeededMembership(user);

    const memberships = await this.listActiveMemberships(user);
    if (memberships.length === 0) {
      this.logger.warn(
        `403 workspace access for ${user.email} (${MembershipService.membershipKey(user)}): no active membership`,
      );
      throw new ForbiddenException('No workspace access for this user.');
    }

    if (requestedWorkspaceId?.trim()) {
      const target = requestedWorkspaceId.trim();
      if (!memberships.some((m) => m.workspaceId === target)) {
        this.logger.warn(`403 workspace access for ${user.email}: not a member of ${target}`);
        throw new ForbiddenException('Not a member of the requested workspace.');
      }
      return target;
    }

    return selectEffectiveWorkspace(memberships, this.enabled, fallback);
  }

  /** Fresh workspace management authority; never promotes the app-wide user role. */
  async hasManagementRole(user: User, workspaceId: string): Promise<boolean> {
    if (!this.enabled) return false;
    const member = await this.prisma.membership.findUnique({
      where: {
        userKey_workspaceId: { userKey: MembershipService.membershipKey(user), workspaceId },
      },
      include: { workspace: { select: { status: true } } },
    });
    return (
      member?.status === MembershipStatus.ACTIVE &&
      member.workspace.status === 'active' &&
      (
        [WorkspaceRole.OWNER, WorkspaceRole.ADMIN, WorkspaceRole.MANAGER] as WorkspaceRole[]
      ).includes(member.role)
    );
  }

  /**
   * Who is asking, for the project visibility rule (project-visibility.ts):
   * the caller's global role plus their membership role in `workspaceId`.
   * One primary-key read, never cached, so a role change applies to the very
   * next call.
   *
   * A GUEST row is reported as GUEST even while tenancy is off or the row is
   * not active, so nothing downstream can mistake a guest for a member. Every
   * other role is reported only for an ACTIVE membership with tenancy on,
   * which is exactly when `hasManagementRole` honours it.
   */
  async projectCaller(
    user: Pick<User, 'id' | 'role' | 'keycloakId'>,
    workspaceId: string,
  ): Promise<ProjectCaller> {
    const member = await this.prisma.membership.findUnique({
      where: {
        userKey_workspaceId: { userKey: MembershipService.membershipKey(user), workspaceId },
      },
      select: { role: true, status: true, workspace: { select: { status: true } } },
    });
    return projectCallerFrom(user, member, this.enabled);
  }

  /**
   * The write floor for routes a project GUEST may use (task and comment
   * writes). Identical to `assertCanWrite` for every existing role: VIEWER is
   * still refused. The one addition is that an ACTIVE GUEST passes HERE; the
   * guest access guard then checks the caller's role on the target project
   * before the handler runs, so passing this floor grants nothing by itself.
   */
  async assertCanWriteProjectScoped(user: User, workspaceId: string): Promise<void> {
    if (!this.enabled) return;
    const member = await this.prisma.membership.findUnique({
      where: {
        userKey_workspaceId: { userKey: MembershipService.membershipKey(user), workspaceId },
      },
      include: { workspace: { select: { status: true } } },
    });
    if (
      member?.status === MembershipStatus.ACTIVE &&
      member.workspace.status === 'active' &&
      member.role === WorkspaceRole.GUEST
    ) {
      return;
    }
    return this.assertCanWrite(user, workspaceId);
  }

  /** Re-read authority for every write, including calls on an existing MCP server. */
  async assertCanWrite(user: User, workspaceId: string): Promise<void> {
    if (!this.enabled) return;
    const member = await this.prisma.membership.findUnique({
      where: {
        userKey_workspaceId: { userKey: MembershipService.membershipKey(user), workspaceId },
      },
      include: { workspace: { select: { status: true } } },
    });
    if (
      !member ||
      member.status !== MembershipStatus.ACTIVE ||
      member.workspace.status !== 'active' ||
      ![
        WorkspaceRole.MEMBER,
        WorkspaceRole.MANAGER,
        WorkspaceRole.ADMIN,
        WorkspaceRole.OWNER,
      ].includes(member.role as any)
    ) {
      throw new ForbiddenException(
        'An active MEMBER or higher workspace role is required for this operation.',
      );
    }
  }

  /**
   * If `user` is on the SSO allow-list but has no membership yet, seed one into
   * the bootstrap workspace at the role mapped from their access-list role.
   * Idempotent. Only runs when tenancy is enabled.
   *
   * PO-REMOVE-3: a user with a REVOKED row in the bootstrap workspace was
   * REMOVED from it — the allow-list must not silently re-seed them on the
   * next request. Only an explicit add (PO-REMOVE-4) brings them back.
   */
  async ensureSeededMembership(user: User): Promise<void> {
    if (!this.enabled) return;
    const userKey = MembershipService.membershipKey(user);

    // A removal tombstone in the bootstrap workspace outranks the allow-list:
    // no re-seed, whatever else the user's rows look like.
    const revokedHere = await this.prisma.membership.findFirst({
      where: { userKey, workspaceId: this.bootstrapWorkspaceId, status: MembershipStatus.REVOKED },
    });
    if (revokedHere) return;

    // POREM-FU-G: a REVOKED row in ANOTHER workspace no longer blocks the
    // allow-list seed here. The PO-REMOVE-3 guard above (revoked in the
    // bootstrap workspace) still stops re-seeding into the bootstrap
    // workspace where the user was removed, and an ACTIVE row anywhere still
    // suppresses the seed (the user already belongs somewhere; the
    // entitlements path manages that workspace).
    const existing = await this.prisma.membership.findFirst({
      where: { userKey, status: { not: MembershipStatus.REVOKED } },
    });
    if (existing) return;

    const access = resolveUserAccess(user.email);
    if (!access.allowed) return; // not allow-listed -> no seed; gate will 403.

    const workspaceId = this.bootstrapWorkspaceId;
    const role = MembershipService.suiteRoleForAccess(access.role);
    await this.runWorkspaceTransaction((tx) =>
      this.ensureSeededMembershipInTx(tx, user, userKey, workspaceId, role),
    );
    this.logger.log(
      `Seeded ${role} membership for ${user.email} in workspace ${workspaceId} (allow-list)`,
    );
  }

  /** Transaction-scoped bootstrap seed used by the fenced SSO path. */
  async ensureSeededMembershipInTx(
    tx: Prisma.TransactionClient,
    user: User,
    userKey = MembershipService.membershipKey(user),
    workspaceId = this.bootstrapWorkspaceId,
    role = MembershipService.suiteRoleForAccess(resolveUserAccess(user.email).role),
  ): Promise<void> {
    // The status read and the ACTIVE membership insert are one fenced
    // operation. In particular, a locked bootstrap row must not be seeded
    // and then rejected only by the later workspace guard.
    const ws = await tx.workspace.findUnique({ where: { id: workspaceId } });
    if (!ws) {
      this.logger.warn(
        `Cannot seed membership for ${user.email}: bootstrap workspace ${workspaceId} not present`,
      );
      return;
    }
    await this.assertWorkspaceOpenInTx(tx, workspaceId);
    await tx.membership.upsert({
      where: { userKey_workspaceId: { userKey, workspaceId } },
      update: {},
      create: {
        userKey,
        workspaceId,
        role,
        status: MembershipStatus.ACTIVE,
        isDefault: true,
      },
    });
  }

  /**
   * Provision (idempotently) the workspace that belongs to an ENTITLED customer
   * org, and make `user` an active member of it.
   *
   * This is the self-serve onboarding path. Previously the ONLY way to get a
   * membership was `ensureSeededMembership`, which seeds from the static
   * PROJECT_OPS_ACCESS_LIST into the BOOTSTRAP workspace. That meant a paying
   * Suite customer — Project-Ops is advertised in both paid tiers — could pass
   * the entitlements gate, authenticate, and then be 403'd on every workspace
   * route because no membership existed. Onboarding required a human editing
   * the container env and restarting.
   *
   * It also means the bootstrap workspace is the WRONG destination for a new
   * customer: seeding them there would drop them into Magic Unicorn's own
   * tenant. Each org gets its own workspace instead.
   *
   * Idempotency is keyed on the Ops-Center `org_id`, so every user from the
   * same org lands in the SAME workspace:
   *   - org_id that is already a UUID  -> used directly as the workspace id,
   *     matching the "Workspace.id == uc-registry workspace_id" contract.
   *   - anything else -> a stable `org-<sanitized>` slug is the lookup key and
   *     the id is minted locally.
   *
   * `role` is the WorkspaceRole the entitlement maps to (org `owner` -> OWNER,
   * everything else -> MEMBER; this is where a customer org owner's authority
   * lives now that they are STAFF globally). A NEW membership is created with
   * it: that is the only time sign-in grants OWNER. An EXISTING membership is
   * only ever DEMOTED here (OWNER -> `role` when the entitlement no longer
   * says owner), never promoted: the sign-in decision may be a cached one up
   * to 900 s old, so a replayed bearer from before an in-app or Ops-Center
   * demotion must not hand OWNER back. Promotion to OWNER of an existing
   * membership happens in-app by an owner or through the Ops-Center
   * provisioning path. The demotion itself is decided on a FRESH answer:
   * `opts.freshRole` (the auth service's uncached lookup) is consulted only
   * when a demotion is pending, and OWNER from it keeps the membership. If
   * the fresh lookup cannot decide or the role write fails, this throws
   * `OwnershipReconcileException` (403) and the caller refuses the login
   * rather than continuing as OWNER. The entitlement knows nothing finer
   * than owner / member, so an in-app MANAGER, ADMIN, VIEWER or GUEST grant
   * is left alone. Status is never written here: a SUSPENDED or REVOKED
   * membership stays so, only an explicit owner resume reactivates it.
   *
   * Returns the workspace id, or null when it cannot provision (no org id, or
   * tenancy disabled) so the caller can fall back to existing behavior.
   */
  async ensureEntitledWorkspace(
    user: User,
    orgId: string | null | undefined,
    role: WorkspaceRole,
    displayNameHint?: string | null,
    opts?: EntitledSignInOptions,
  ): Promise<string | null> {
    if (!this.enabled) return null;
    const org = orgId?.trim();
    if (!org) return null;

    return this.runWorkspaceTransaction((tx) =>
      this.ensureEntitledWorkspaceInTx(tx, user, org, role, displayNameHint, opts),
    );
  }

  /** Same entitlement operation for an outer SSO identity transaction. */
  async ensureEntitledWorkspaceInTx(
    tx: Prisma.TransactionClient,
    user: User,
    orgId: string,
    role: WorkspaceRole,
    displayNameHint?: string | null,
    opts?: EntitledSignInOptions,
  ): Promise<string | null> {
    const org = orgId.trim();
    if (!org) return null;

    // NEVER route an entitled customer into the operator's bootstrap tenant.
    if (org === this.bootstrapWorkspaceId) {
      if (!opts?.lockedWorkspaceIds?.includes(org)) {
        await this.assertWorkspaceOpenInTx(tx, org, 'update');
      }
      return this.bootstrapWorkspaceId;
    }

    const userKey = MembershipService.membershipKey(user);
    const isUuid = UUID_RE.test(org);
    const slug = isUuid
      ? `org-${org.slice(0, 8)}`
      : `org-${
          org
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 40) || 'tenant'
        }`;
    const orgName = displayNameHint?.trim().slice(0, 120) || null;
    const displayName = orgName ?? UNNAMED_WORKSPACE_DISPLAY_NAME;

    // Find an existing workspace for this org: by id when the org id IS the
    // workspace id, else by the deterministic slug. The lookup, lifecycle
    // lock, rename, and membership writes all use this same transaction.
    let workspace = isUuid
      ? await tx.workspace.findUnique({ where: { id: org } })
      : await tx.workspace.findUnique({ where: { slug } });
    let workspaceLocked = false;

    if (!workspace) {
      const id = isUuid ? org : (opts?.workspaceIdHint ?? uuidv4());
      let savepoint = false;
      try {
        // A savepoint keeps a concurrent unique-create conflict recoverable
        // without leaving this transaction before the winner is locked.
        if (typeof tx.$executeRaw === 'function') {
          await tx.$executeRaw`SAVEPOINT entitled_workspace_create`;
          savepoint = true;
        }
        workspace = await tx.workspace.create({
          data: { id, slug, displayName },
        });
        this.logger.log(`Provisioned workspace ${workspace.id} (${slug}) for entitled org ${org}`);
      } catch (err) {
        if (savepoint) {
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT entitled_workspace_create`;
        }
        // Concurrent first-login from two users of the same org: one create
        // wins, the other re-reads rather than failing the login. This
        // recovery remains in the transaction and is locked below.
        workspace = isUuid
          ? await tx.workspace.findUnique({ where: { id: org } })
          : await tx.workspace.findUnique({ where: { slug } });
        if (!workspace) {
          this.logger.error(
            `Failed to provision workspace for org ${org}: ${(err as Error).message}`,
          );
          return null;
        }
        // The winner is checked before leaving the recovery branch, so a
        // locked row can never reach the rename or membership writes below.
        await this.assertWorkspaceOpenInTx(tx, workspace.id, 'update');
        workspaceLocked = true;
      }
    }

    // Every existing or recovered workspace is locked before any rename or
    // membership write. FOR UPDATE is taken up front to avoid a concurrent
    // SHARE-to-UPDATE upgrade deadlock.
    if (!workspaceLocked && !opts?.lockedWorkspaceIds?.includes(workspace.id)) {
      await this.assertWorkspaceOpenInTx(tx, workspace.id, 'update');
    }

    // A workspace created before the org name was known adopts it on the
    // first sign-in that carries one. A name anyone has chosen is kept.
    // Conditional on the placeholder still being there, so a rename that
    // lands between the read and this write is never overwritten.
    if (orgName && workspaceNeedsName(workspace)) {
      await tx.workspace.updateMany({
        where: { id: workspace.id, displayName: workspace.displayName },
        data: { displayName: orgName },
      });
    }

    // The user's FIRST workspace becomes their default; a user who already
    // belongs somewhere keeps their existing default. PO-REMOVE-5: a REVOKED
    // tombstone is not "somewhere they belong" — it must not suppress the
    // default flag of a genuinely new membership elsewhere.
    const hasAny = await tx.membership.findFirst({
      where: { userKey, status: { not: MembershipStatus.REVOKED } },
    });
    // PO-REMOVE-2: a REVOKED tombstone (a removal) is never created over or
    // reactivated here. `update` writes nothing, so an existing REVOKED (or
    // SUSPENDED) row keeps its status whatever the entitlement says; `create`
    // only fires when NO row exists, which removal guarantees is not the case
    // for a removed member. The entitled org therefore can never undo a
    // removal at web or MCP sign-in; only an explicit add can (PO-REMOVE-4).
    const current = await tx.membership.upsert({
      where: { userKey_workspaceId: { userKey, workspaceId: workspace.id } },
      // Authentication may create a missing membership, but only an explicit
      // owner resume may reactivate a suspended one, and sign-in never
      // promotes an existing membership (see the doc comment).
      update: {},
      create: {
        userKey,
        workspaceId: workspace.id,
        role,
        status: MembershipStatus.ACTIVE,
        isDefault: !hasAny,
      },
    });

    if (current.role === WorkspaceRole.OWNER && role !== WorkspaceRole.OWNER) {
      await this.demoteOwnerAtSignIn(tx, user, workspace.id, userKey, role, opts?.freshRole);
    }

    this.logger.log(
      `Entitled membership ensured: ${user.email} -> workspace ${workspace.id} as ${current.role}`,
    );
    return workspace.id;
  }

  /**
   * The one write sign-in may make to an existing membership: OWNER -> the
   * non-owner role a FRESH entitlement reports. `cachedRole` is what the
   * (possibly 900 s old) sign-in decision said; `freshRole` re-asks
   * Ops-Center and wins. Fails closed: a lookup that cannot decide, or a
   * role write that fails, refuses the login (403) with the row unchanged.
   */
  private async demoteOwnerAtSignIn(
    tx: Prisma.TransactionClient,
    user: User,
    workspaceId: string,
    userKey: string,
    cachedRole: WorkspaceRole,
    freshRole: EntitledSignInOptions['freshRole'],
  ): Promise<void> {
    let fresh: WorkspaceRole;
    try {
      fresh = typeof freshRole === 'function' ? await freshRole() : (freshRole ?? cachedRole);
    } catch (err) {
      if (err instanceof HttpException) throw err;
      this.logger.error(
        `Fresh entitlement lookup failed for ${user.email} (workspace ${workspaceId}): ` +
          `${(err as Error).message}; refusing the sign-in, OWNER unchanged`,
      );
      throw new OwnershipReconcileException();
    }
    if (fresh === WorkspaceRole.OWNER) {
      this.logger.log(
        `Entitled membership kept OWNER on a fresh Ops-Center answer: ${user.email} -> ` +
          `workspace ${workspaceId} (cached decision said ${cachedRole})`,
      );
      return;
    }
    let count: number;
    try {
      // Conditional on role: writes `role` only, so it can never reactivate
      // a SUSPENDED or REVOKED row, and is a no-op when a concurrent sign-in
      // already demoted.
      ({ count } = await tx.membership.updateMany({
        where: { userKey, workspaceId, role: WorkspaceRole.OWNER },
        data: { role: fresh },
      }));
    } catch (err) {
      this.logger.error(
        `Entitled membership demotion failed for ${user.email} (workspace ${workspaceId}): ` +
          `${(err as Error).message}; refusing the sign-in, OWNER unchanged`,
      );
      throw new OwnershipReconcileException();
    }
    if (count > 0) {
      this.logger.warn(
        `Entitled membership demoted from the Ops-Center role: ${user.email} -> workspace ` +
          `${workspaceId} is now ${fresh}`,
      );
    }
  }

  /**
   * Map a PO app UserRole-string (from the access list) to the canonical suite
   * WorkspaceRole (SUITE-IDENTITY §7). ADMIN/owner-ish operators become OWNER
   * of their bootstrap workspace; everyone else maps conservatively.
   */
  static suiteRoleForAccess(appRole: string): WorkspaceRole {
    switch (appRole) {
      case 'ADMIN':
        return WorkspaceRole.OWNER;
      case 'MANAGER':
        return WorkspaceRole.MANAGER;
      case 'STAFF':
        return WorkspaceRole.MEMBER;
      case 'CLIENT':
      default:
        return WorkspaceRole.VIEWER;
    }
  }
}
