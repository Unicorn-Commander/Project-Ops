import { tenancyEnabled } from '../common/workspace/feature-flags';
import {
  Injectable,
  UnauthorizedException,
  Logger,
  NotFoundException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { UsersService } from '../users/users.service';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { LoginDto } from './dto/login.dto';
import { ClientSignupDto } from './dto/client-signup.dto';
import { Prisma, User, UserRole, WorkspaceRole, MembershipStatus } from '@prisma/client';
import { isEffectiveAdmin } from '../common/workspace/effective-role';
import * as bcrypt from 'bcrypt';
import { createHash } from 'crypto';
import { resolveUserAccess, describeAccessList } from './access-list';
import {
  resolveEntitlement,
  entitlementsEnabled,
  entitlementsFailOpen,
  entitlementsAllowlistFallback,
} from './entitlements.client';
import {
  MembershipService,
  ActiveWorkspaceMembership,
  selectEffectiveWorkspace,
} from '../common/workspace/membership.service';
import { NoWorkspaceAccessException } from './no-workspace-access.exception';
import { OwnershipReconcileException } from '../common/workspace/ownership-reconcile.exception';
import {
  LEGACY_RAW_TOKEN_RE,
  assertClientInviteCurrent,
  sha256Hex,
} from '../contacts/client-invite';
import { RekeyOptions, rekeyIdentity } from './identity-rekey';
import { LoginAttemptLimiter } from './login-attempt-limiter';
import {
  isHumanSessionPayload,
  readActorClientId,
  readTokenScopes,
} from '../common/workspace/federation-token';
import { fetchOidcUserInfo, trustedIssuerSet, OidcUserInfoResult } from './userinfo';

export interface JwtPayload {
  po_session?: true;
  sub: string;
  email: string;
  role: string;
  username: string;
  email_verified?: boolean;
  /**
   * Session generation: `User.tokenVersion` at issue time. Validation refuses
   * a locally signed token whose `ver` is not the row's current value, which
   * is how every session issued BEFORE an SSO link is retired. Absent on
   * tokens minted before this claim existed; read as 0.
   */
  ver?: number;
}

/** The `ver` claim to stamp on a locally signed token for `user`. */
function sessionVersion(user: Pick<User, 'tokenVersion'>): number {
  return user.tokenVersion ?? 0;
}

type SsoAccessResolution = {
  allowed: boolean;
  /** The GLOBAL User.role to seed on first sign-in. */
  role: UserRole;
  /**
   * The WorkspaceRole for the entitled org's own workspace, when the
   * entitlements gate decided (owner -> OWNER, else MEMBER). Null on the
   * allowlist paths, which derive the membership role from `role` as before.
   */
  workspaceRole: WorkspaceRole | null;
  reason: string;
  orgId: string | null;
  displayNameHint: string | null;
  /** Set when Ops-Center could not be asked (outage, timeout): no verdict either way. */
  indeterminate?: true;
};

type CachedSsoAccess = {
  expiresAt: number;
  result: Promise<SsoAccessResolution>;
};

const ENTITLEMENT_CACHE_TTL_MS = 900_000;

/** PO-BF-1: the one refusal text for every failed password sign-in. */
export const INVALID_CREDENTIALS_MESSAGE = 'Invalid credentials';

// PO-BF-2: a bcrypt hash of a random value at the same cost the app stores
// passwords with (10). An attempt with no password hash to check (unknown
// email, inactive row, SSO-only row) is compared against it, so every refused
// attempt pays one bcrypt compare and the response time says nothing about
// whether the email is registered. Built once, on first use.
let dummyPasswordHash: Promise<string> | undefined;
function getDummyPasswordHash(): Promise<string> {
  dummyPasswordHash ??= bcrypt.hash(
    createHash('sha256').update(String(Math.random())).digest('hex'),
    10,
  );
  return dummyPasswordHash;
}
const ENTITLEMENT_CACHE_PRUNE_MS = 60_000;

/** PO-CONN-1: a userinfo result never outlives the bearer it was fetched for. */
export const USERINFO_CACHE_MAX_TTL_MS = 900_000;
/** PO-CONN-1: the per-bearer userinfo map is bounded; drop the oldest on overflow. */
export const USERINFO_CACHE_MAX_ENTRIES = 5_000;

/** Cache key for a bearer: the map holds digests, never raw tokens. */
function bearerCacheKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * The keycloakId a row is stored under for a subject from an ADDITIONAL
 * trusted issuer (OIDC_TRUSTED_ISSUERS other than the primary realm):
 * `oidc:<b64url(iss)>:<b64url(sub)>`. Primary-issuer and unconfigured
 * (no OIDC_TRUSTED_ISSUERS) subjects keep the raw sub. This is the ONE
 * namespacing rule for the identity column: `validateKeycloakUser` (which
 * writes the row) and the PO-CONN-1 already-linked check (which must hit the
 * SAME row) both go through it, so a token from a secondary issuer resolves
 * to exactly the key its row was created with.
 */
export function keycloakIdForIssuer(
  keycloakId: string,
  issuer: string | undefined,
  primaryIssuer: string | null,
  configuredIssuers: string | undefined,
): string {
  const additionalOidcIssuer =
    !!issuer &&
    issuer !== primaryIssuer &&
    configuredIssuers?.split(',').some((trusted) => trusted.trim() === issuer);
  if (!additionalOidcIssuer) return keycloakId;
  // An ADDITIONAL trusted issuer ALWAYS namespaces, exactly as main did: even
  // a sub that itself starts with `oidc:` (a raw sub from the IdP is the only
  // input here — the stored-key shape is minted by this helper, not received)
  // gets wrapped, so `oidc:<b64url(iss)>:<b64url("oidc:...")>` is the stored
  // key and a second token with the same issuer and sub resolves to the SAME
  // row. The `oidc:`-prefixed refusal for the PRIMARY issuer lives in
  // `validateKeycloakUser`, not here: a pre-namespaced sub arriving for the
  // primary realm is a malformed or cross-app subject and is refused.
  return `oidc:${Buffer.from(issuer).toString('base64url')}:${Buffer.from(keycloakId).toString('base64url')}`;
}

/** PO-CONN-1: the per-bearer userinfo cache entries, keyed by token digest. */
type CachedUserInfo = {
  expiresAt: number;
  result: OidcUserInfoResult;
};

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly entitlementCache = new Map<string, CachedSsoAccess>();
  private entitlementCacheNextPruneAt = 0;
  // PO-CONN-1: per-bearer (token digest) userinfo results, including negative
  // (null) ones, until the token's own expiry — a valid token costs one
  // IdP userinfo fetch, not one per request. Bounded by size; oldest evicted.
  private readonly userInfoCache = new Map<string, CachedUserInfo>();

  constructor(
    private usersService: UsersService,
    private jwtService: JwtService,
    private configService: ConfigService,
    private prisma: PrismaService,
    private emailService: EmailService,
    private membershipService: MembershipService,
    // Provided by AuthModule. Optional only so unit specs that build the
    // service by hand keep working; production always injects it.
    @Optional() private loginAttemptLimiter?: LoginAttemptLimiter,
  ) {
    // Boot-time visibility into the active SSO access list — operator
    // can `docker logs project-ops-backend | grep "SSO access list"` to
    // confirm the right env was loaded (vs. silent legacy fallback).
    const meta = describeAccessList();
    this.logger.log(
      `SSO access list: ${meta.ruleCount} rule${meta.ruleCount === 1 ? '' : 's'} (source: ${meta.source})`,
    );
  }

  private signWebSession(payload: JwtPayload): string {
    const secret = this.configService.get<string>('PO_SESSION_JWT_SECRET');
    return secret ? this.jwtService.sign(payload, { secret }) : this.jwtService.sign(payload);
  }

  async validateUser(email: string): Promise<User | null> {
    const user = await this.usersService.findByEmail(email);
    if (!user || !user.isActive) {
      return null;
    }
    return user;
  }

  /**
   * The caller's active workspace memberships for the frontend switcher
   * (Phase C2 / C3). Lives in the JSON response body of login / SSO token
   * issuance / profile — NEVER in the JWT (token claims are unchanged).
   *
   * While `PROJECT_OPS_TENANCY_ENABLED` is OFF, no Membership rows exist for
   * most users, so this returns `[]` and the frontend keeps its single-tenant
   * behavior. Once tenancy is on (and memberships are seeded), each entry is
   * `{ workspaceId, slug, displayName, role, isDefault }`, default-first.
   */
  private async workspacesForUser(user: User): Promise<ActiveWorkspaceMembership[]> {
    return this.membershipService.listActiveWorkspaces(user);
  }

  /**
   * `clientIp` is the caller as resolveClientIp sees it (the same source the
   * per-IP throttler trusts); the per-account limit is keyed on it too.
   */
  async login(loginDto: LoginDto, clientIp = 'unknown') {
    // PO-BF-3: per-account ceiling, claimed before the lookup so a registered
    // and an unknown email are limited (and refused) the same way. Keyed on
    // (email, client IP) and fed by failures only (PO157-R2-B3-2).
    // PO-157-P3s: the claim counts this attempt in the same statement that
    // checks the ceiling, so parallel wrong passwords cannot all pass a
    // separate SELECT; only a success gives the count back (reset below).
    await this.loginAttemptLimiter?.claimAttempt(loginDto.email, clientIp);

    const user = await this.usersService.findByEmail(loginDto.email);

    // PO-BF-1/2: unknown email, inactive row and a row with no password (an
    // SSO-only account) all get the same text, after the same bcrypt work.
    const usable = !!user && user.isActive && !!user.password;
    const isPasswordValid = await bcrypt.compare(
      loginDto.password,
      usable ? user.password! : await getDummyPasswordHash(),
    );
    if (!usable || !isPasswordValid) {
      // PO-157-P3s: the failed attempt was already counted by claimAttempt.
      throw new UnauthorizedException(INVALID_CREDENTIALS_MESSAGE);
    }

    // An SSO-linked row signs in through SSO only. The one exception is an
    // operator-created local account (`localLoginAllowed`, set solely through
    // /operator/users and cleared again by the SSO link). Without this, a
    // password planted on a row BEFORE it was linked (account pre-squatting)
    // would still open the linked account.
    // Checked after the compare so a wrong password learns nothing extra.
    // PO157-R2-B3-2b: the refusal is the same 401 body as a wrong password
    // and counts as a failure, so a right password on a linked row is not
    // confirmed to the caller (no credential-stuffing oracle). The login
    // page already offers the SSO button.
    if (user.keycloakId && !user.localLoginAllowed) {
      this.logger.warn(`Refused password login for SSO-linked account ${user.email}`);
      // PO-157-P3s: the failed attempt was already counted by claimAttempt.
      throw new UnauthorizedException(INVALID_CREDENTIALS_MESSAGE);
    }

    await this.loginAttemptLimiter?.reset(loginDto.email, clientIp);

    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      username: user.username,
      ver: sessionVersion(user),
      po_session: true,
    };
    // PO-231: signed only while the effective workspace row is locked open.
    const fencedToken = await this.membershipService.withSessionFence(user, async () =>
      this.signWebSession(payload),
    );
    await this.usersService.updateLastLogin(user.id);

    return {
      access_token: fencedToken,
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        forcePasswordChange: user.forcePasswordChange || false,
      },
      workspaces: await this.workspacesForUser(user),
    };
  }

  /**
   * Build the `/api/auth/profile` response body, including the caller's active
   * workspace memberships for the switcher (same `workspaces[]` shape as
   * login). On a fresh page load the frontend hydrates from this endpoint
   * (the login response is not persisted), so it must carry `workspaces[]`
   * too or the switcher would be empty after reload.
   */
  async getProfile(user: User) {
    return {
      id: user.id,
      email: user.email,
      username: user.username,
      firstName: user.firstName,
      lastName: user.lastName,
      role: user.role,
      isActive: user.isActive,
      forcePasswordChange: user.forcePasswordChange || false,
      lastLoginAt: user.lastLoginAt,
      createdAt: user.createdAt,
      workspaces: await this.profileWorkspaces(user),
    };
  }

  /**
   * A PAT or federated token is bound to ONE workspace (`__workspaceClaim`);
   * it must not learn the owner's other memberships. Human sessions list all.
   */
  private async profileWorkspaces(user: User): Promise<ActiveWorkspaceMembership[]> {
    const all = await this.workspacesForUser(user);
    const marked = user as User & {
      __invitationSession?: boolean;
      __workspaceClaim?: string | null;
    };
    const bound = marked.__workspaceClaim;
    if (marked.__invitationSession || !bound) return all;
    return all.filter((w) => w.workspaceId === bound);
  }

  async validateKeycloakUser(
    keycloakId: string,
    profile: any,
    accessToken?: string,
    issuer?: string,
  ): Promise<User> {
    // Keep existing realm users' keycloakId values stable. Additional issuers
    // occupy a disjoint, reversible namespace in the same unique column.
    // Email fallback below refuses an account already bound to another key.
    const primaryBase = (this.configService.get<string>('KEYCLOAK_URL') || '').replace(/\/$/, '');
    const primaryRealm = this.configService.get<string>('KEYCLOAK_REALM');
    const primaryIssuer =
      primaryBase && primaryRealm ? `${primaryBase}/realms/${primaryRealm}` : null;
    const configuredIssuers =
      this.configService.get?.<string>('OIDC_TRUSTED_ISSUERS')?.trim() || undefined;
    const additionalOidcIssuer = !!(
      issuer &&
      issuer !== primaryIssuer &&
      configuredIssuers?.split(',').some((trusted) => trusted.trim() === issuer)
    );
    // Main's exact namespacing + refusal structure: an ADDITIONAL trusted
    // issuer ALWAYS namespaces (early return) — even a raw sub that itself
    // starts with `oidc:` (it is stored as `oidc:<b64(iss)>:<b64("oidc:...")>`,
    // and a steady-state token for that row is re-minted to the SAME key, so it
    // hits the same row). Only a NON-additional-issuer subject that arrives
    // already namespaced (oidc:...) is refused when issuers are configured:
    // with issuers configured that shape is the stored key of a secondary-
    // issuer row (a steady-state token for it carries the matching additional
    // issuer and takes the early return above, never this refusal); otherwise
    // it is a malformed or cross-app subject and is refused, exactly as on main.
    if (issuer && additionalOidcIssuer) {
      keycloakId = `oidc:${Buffer.from(issuer).toString('base64url')}:${Buffer.from(keycloakId).toString('base64url')}`;
    } else if (configuredIssuers !== undefined && keycloakId.startsWith('oidc:')) {
      throw new UnauthorizedException('Invalid subject for primary identity');
    }
    const email = profile.email;
    const getEnv = (k: string) => this.configService.get<string>(k);

    // When the Ops-Center entitlements gate is ARMED (flag + URL + a forwarded
    // uchub Bearer), it governs the login and is cached per verified bearer for
    // the token's 900-second lifetime. We evaluate it BEFORE the find/link so
    // it covers existing users too. The legacy allowlist path keeps today's
    // exact semantics when the gate is disabled.
    const armed = entitlementsEnabled(getEnv) && !!accessToken?.trim();
    let resolvedAccess: SsoAccessResolution | null = null;
    if (armed) {
      resolvedAccess = await this.resolveSsoAccess(email, accessToken);
      if (!resolvedAccess.allowed) {
        this.logger.warn(`Rejected SSO for ${email || '(no email)'} — ${resolvedAccess.reason}`);
        throw new NoWorkspaceAccessException();
      }
    }

    // PO-231: the whole SSO identity + workspace operation is ONE transaction
    // behind ONE ordered workspace lock set (MembershipService.
    // withWorkspaceLocks). Every network answer it needs is fetched first: an
    // Ops-Center request never runs while a workspace row is locked.
    // The fresh (uncached) role is needed only when an existing OWNER
    // membership would be demoted by the cached non-owner answer; asking for
    // it on every sign-in would defeat the per-bearer entitlement cache.
    const freshWorkspaceRole =
      resolvedAccess?.allowed &&
      resolvedAccess.orgId &&
      resolvedAccess.workspaceRole &&
      resolvedAccess.workspaceRole !== WorkspaceRole.OWNER &&
      accessToken &&
      (await this.ownerDemotionMayBePending(keycloakId, email, resolvedAccess.orgId))
        ? await this.freshWorkspaceRole(email, accessToken, resolvedAccess.orgId)
        : undefined;
    // Used only when no local User exists yet (first JIT). Unarmed, this is
    // the static allowlist; armed, it is the verdict fetched above.
    const firstLoginAccess = resolvedAccess ?? (await this.resolveSsoAccess(email, accessToken));
    return this.validateKeycloakUserFenced(
      keycloakId,
      profile,
      email,
      resolvedAccess,
      firstLoginAccess,
      additionalOidcIssuer,
      freshWorkspaceRole,
    );
  }

  /**
   * Read-only, outside any transaction: does this subject (or the unlinked
   * local row its verified email would link) hold OWNER in the entitled org's
   * workspace? Only then can the sign-in demote, and only then is the fresh
   * Ops-Center answer fetched (before any lock). If an OWNER grant lands
   * after this read, the demotion refuses inside the transaction instead.
   */
  private async ownerDemotionMayBePending(
    keycloakId: string,
    email: string | undefined,
    orgId: string,
  ): Promise<boolean> {
    if (!this.membershipService.isTenancyEnabled()) return false;
    const reader = this.prisma as unknown as Prisma.TransactionClient;
    const workspaceId = await this.membershipService.entitledWorkspaceIdForPlan(reader, orgId);
    if (!workspaceId) return false;
    const keys = [keycloakId];
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (normalizedEmail) {
      const local = await reader.user.findMany({
        where: { email: { equals: normalizedEmail, mode: 'insensitive' }, keycloakId: null },
        select: { id: true },
        take: 2,
      });
      keys.push(...local.map((u) => u.id));
    }
    const owner = await reader.membership.findFirst({
      where: { userKey: { in: keys }, workspaceId, role: WorkspaceRole.OWNER },
      select: { userKey: true },
    });
    return !!owner;
  }

  /**
   * PO-231: the SSO decision flow under one ordered workspace lock set.
   *
   * plan (no locks): the user (by subject, else by email), every membership
   * row under each key the operation reads or re-keys (REVOKED tombstones
   * included: the re-key writes them, so they are locked, but they never
   * veto), the entitled org's workspace, any pending-invitation workspaces
   * of a legacy first login, and the predicted session workspace.
   *
   * act (all of those rows held FOR UPDATE): re-read everything, decide only
   * from the locked rows, then link / re-key, create the user, provision the
   * entitlement, and check the ACTUAL session workspace. A row the plan did
   * not lock (a membership added meanwhile, a slug created meanwhile)
   * restarts the operation from a new transaction; a locked row refuses. Any
   * refusal rolls back every write. Session signing happens afterwards in
   * generateTokenForUser, under its own fence.
   */
  private async validateKeycloakUserFenced(
    keycloakId: string,
    profile: any,
    email: string | undefined,
    resolvedAccess: SsoAccessResolution | null,
    firstLoginAccess: SsoAccessResolution,
    additionalOidcIssuer: boolean,
    freshWorkspaceRole?: WorkspaceRole,
  ): Promise<User> {
    const getEnv = (k: string) => this.configService.get<string>(k);
    const tenancy = this.membershipService.isTenancyEnabled();
    const bootstrapId = this.membershipService.bootstrapWorkspaceId;
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    // POREM-FU-B / 3254-1: the invitation way in exists only for a legacy
    // (tenancy on, entitlements off) first login with a VERIFIED, non-empty email.
    const invitationsApply =
      tenancyEnabled(getEnv) &&
      !entitlementsEnabled(getEnv) &&
      profile.email_verified === true &&
      normalizedEmail !== '';

    const findUser = async (tx: Prisma.TransactionClient): Promise<User | null> => {
      const bySubject = await tx.user.findUnique({ where: { keycloakId } });
      if (bySubject || !normalizedEmail) return bySubject;
      const matches = await tx.user.findMany({
        where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
        take: 2,
      });
      if (matches.length > 1) throw new UnauthorizedException('Ambiguous email identity.');
      const byEmail = matches[0] ?? null;
      if (byEmail?.keycloakId && byEmail.keycloakId !== keycloakId) {
        throw new UnauthorizedException('This email is linked to a different identity.');
      }
      if (byEmail && !byEmail.keycloakId && profile.email_verified !== true) {
        throw new UnauthorizedException('Verified email required to link an identity.');
      }
      return byEmail;
    };
    // Every membership key the operation reads or moves: an unbound local row
    // is keyed by its id and is re-keyed to the subject; rows provisioned for
    // the subject before any User existed are keyed by the subject.
    const keysFor = (user: User | null): string[] =>
      user?.keycloakId ? [user.keycloakId] : user ? [user.id, keycloakId] : [keycloakId];
    const accessFor = (user: User | null) => (user ? resolvedAccess : firstLoginAccess);
    const entitledOrg = (user: User | null): string | null => {
      const access = accessFor(user);
      return tenancy && access?.allowed && access.orgId ? access.orgId : null;
    };
    const pendingInvitations = (tx: Prisma.TransactionClient) =>
      tx.workspaceInvitation.findMany({
        where: { email: normalizedEmail, status: 'pending', expiresAt: { gt: new Date() } },
        select: { id: true, workspaceId: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
      });
    // Stands for a workspace this operation will create (never a real id).
    const NEW_ENTITLED_WORKSPACE = '(new entitled workspace)';

    return this.membershipService.withWorkspaceLocks<User>(
      // ---- plan: read only, names every row to lock ----------------------
      async (tx) => {
        const user = await findUser(tx);
        const memberships = await tx.membership.findMany({
          where: { userKey: { in: keysFor(user) } },
        });
        const ids = memberships.map((m) => m.workspaceId);
        const org = entitledOrg(user);
        let entitledId: string | null = null;
        if (org) {
          entitledId = await this.membershipService.entitledWorkspaceIdForPlan(tx, org);
          if (entitledId) ids.push(entitledId);
        }
        if (!user && !accessFor(user)?.allowed && invitationsApply) {
          ids.push(...(await pendingInvitations(tx)).map((invite) => invite.workspaceId));
        }
        const provisioned =
          org && org !== bootstrapId ? (entitledId ?? NEW_ENTITLED_WORKSPACE) : null;
        const predicted = selectEffectiveWorkspace(memberships, tenancy, bootstrapId, provisioned);
        if (predicted !== NEW_ENTITLED_WORKSPACE) ids.push(predicted);
        return ids;
      },
      // ---- act: decide from the locked rows, then write -----------------
      async (tx, locks) => {
        let user = await findUser(tx);
        const keys = keysFor(user);
        const memberships = await tx.membership.findMany({ where: { userKey: { in: keys } } });
        locks.requireCovered(memberships.map((m) => m.workspaceId));
        const access = accessFor(user);
        const org = entitledOrg(user);
        const linking = !!user && !user.keycloakId;

        // Invitation eligibility (legacy first login only). A candidate in a
        // locked or absent workspace is skipped, never a veto (3254-11); a
        // tombstone at or after the invitation blocks it (POREM-R4-14).
        let invited = false;
        if (!user && !access?.allowed && invitationsApply) {
          for (const invite of await pendingInvitations(tx)) {
            if (locks.state(invite.workspaceId) !== 'open') continue;
            const blocking = await tx.membership.findFirst({
              where: {
                userKey: keycloakId,
                workspaceId: invite.workspaceId,
                status: MembershipStatus.REVOKED,
                OR: [{ revokedAt: null }, { revokedAt: { gte: invite.createdAt } }],
              },
              select: { userKey: true },
            });
            if (!blocking) {
              invited = true;
              break;
            }
          }
        }
        if (!user && !access?.allowed && !invited) {
          this.logger.warn(`Rejected SSO JIT for ${email || '(no email)'} — ${access?.reason}`);
          throw new NoWorkspaceAccessException();
        }
        if (user && !user.isActive) throw new UnauthorizedException('User account is inactive');

        // Refuse before any write: every workspace where a re-key moves a
        // row that can veto (3271-1; r2: a REVOKED tombstone is moved but
        // never vetoes), the entitlement target unless it is to be created,
        // and the session workspace the result will resolve to. The re-key
        // repeats the membership check on the rows it reads under its own
        // membership lock, which is the read that decides.
        if (linking) locks.requireMembershipsOpen(memberships);
        let entitledTarget: string | null = null;
        if (org) {
          const id = await this.membershipService.entitledWorkspaceIdForPlan(tx, org);
          if (id && locks.state(id) !== 'absent') entitledTarget = locks.requireOpen(id).id;
        }
        const provisioned =
          org && org !== bootstrapId ? (entitledTarget ?? NEW_ENTITLED_WORKSPACE) : null;
        const predicted = selectEffectiveWorkspace(memberships, tenancy, bootstrapId, provisioned);
        if (predicted !== NEW_ENTITLED_WORKSPACE) locks.requireSessionTarget(predicted);

        // ---- writes ------------------------------------------------------
        if (user && linking) {
          await this.linkIdentityInTx(tx, user.id, keycloakId, (rows) =>
            locks.requireMembershipsOpen(rows),
          );
          user = await tx.user.findUniqueOrThrow({ where: { id: user.id } });
          if (user.keycloakId !== keycloakId) {
            throw new UnauthorizedException('This email is linked to a different identity.');
          }
          this.logger.log(`Linked existing user ${email} to Keycloak ID ${keycloakId}`);
        }
        if (!user) {
          user = await tx.user.create({
            data: {
              email: email ?? '',
              username: additionalOidcIssuer
                ? (email ?? '')
                : profile.preferred_username || profile.username || email || '',
              firstName: profile.given_name || profile.firstName || '',
              lastName: profile.family_name || profile.lastName || '',
              keycloakId,
              role: invited ? UserRole.STAFF : access!.role,
            },
          });
          this.logger.log(
            `Created new user from Keycloak SSO: ${email} with role ${user.role} (${access?.reason})`,
          );
        }
        if (org) {
          await this.membershipService.ensureEntitledWorkspaceLocked(
            tx,
            locks,
            user,
            org,
            access!.workspaceRole ?? MembershipService.suiteRoleForAccess(access!.role),
            access!.displayNameHint ??
              profile.organization ??
              profile.org_name ??
              profile.display_name ??
              profile.displayName ??
              null,
            { freshRole: freshWorkspaceRole },
          );
        }

        // The ACTUAL session workspace after this transaction's writes.
        const sessionWorkspaceId = await this.membershipService.sessionWorkspaceIdInTx(tx, user);
        locks.requireSessionTarget(sessionWorkspaceId);

        return Object.assign(user, {
          __verifiedEmail:
            profile.email_verified === true &&
            normalizedEmail !== '' &&
            normalizedEmail === user.email.trim().toLowerCase(),
          __fencedWorkspaceId: sessionWorkspaceId,
        });
      },
      (fn) => this.runIdentityTransaction(fn),
      // r2 MINOR-3: a first login's User INSERT races another first login of
      // the same subject (when nothing else is locked, e.g. a new slug org).
      // PostgreSQL reports whichever unique index it checks first, email or
      // keycloakId; the restart then finds the user by subject or email.
      // A username collision is not this race and surfaces as itself.
      {
        createRaces: [
          { model: Prisma.ModelName.User, fields: ['keycloakId'] },
          { model: Prisma.ModelName.User, fields: ['email'] },
        ],
      },
    );
  }

  /**
   * Bind an unbound local row to an IdP subject and retire everything that
   * was issued for the row before the link.
   *
   * The row may have been created by anyone who could reach POST /users with
   * a then-unused email (account pre-squatting). Linking it to the person who
   * proved that email at the IdP must therefore hand them a CLEAN account:
   * the local password and the force-change flag go, `localLoginAllowed` is
   * cleared (an operator-created local account that is linked here signs in
   * through SSO from now on; the operator can re-enable password login via
   * PATCH /operator/users/:id), the session generation is bumped so every
   * locally signed JWT minted before now is refused, and every personal
   * access token of the row is revoked, and every row keyed by the OLD
   * membership key (the local id: `membershipKey() = keycloakId ?? id`) is
   * moved to the new key so the person keeps every workspace, project and
   * attribution they had (see `identity-rekey.ts`). All in one transaction,
   * so a failure leaves the row unlinked and untouched.
   *
   * `keycloakId: null` in the where keeps the update conditional: a
   * concurrent link to another subject wins and the caller's re-read refuses.
   */
  private async linkIdentityInTx(
    tx: Prisma.TransactionClient,
    userId: string,
    keycloakId: string,
    beforeMembershipWrites: NonNullable<RekeyOptions['beforeMembershipWrites']>,
  ): Promise<void> {
    const linked = await tx.user.updateMany({
      where: { id: userId, keycloakId: null },
      data: {
        keycloakId,
        password: null,
        forcePasswordChange: false,
        localLoginAllowed: false,
        tokenVersion: { increment: 1 },
      },
    });
    if (linked.count === 0) return;
    const revoked = await tx.personalAccessToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (revoked.count > 0) {
      this.logger.warn(
        `Revoked ${revoked.count} personal access token(s) issued before user ${userId} was linked to SSO`,
      );
    }
    // The row had no keycloakId (the where above proved it), so every row of
    // the person is keyed by the local id. Move them to the new key; a
    // failure here throws and rolls the link back with it.
    await rekeyIdentity(tx, { userId, oldKey: userId, newKey: keycloakId }, this.logger, {
      beforeMembershipWrites,
    });
  }

  /** The SSO identity operation always runs in one interactive transaction. */
  private async runIdentityTransaction<T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    if (typeof (this.prisma as any).$transaction !== 'function') {
      throw new Error('SSO sign-in requires an interactive transaction.');
    }
    return (this.prisma as any).$transaction(fn);
  }

  /**
   * Resolve "may this Keycloak identity sign into Project-Ops, and at what JIT
   * role" — the single gate behind the SSO login. Two sources, picked at runtime:
   *
   *  - ARMED entitlements gate (PROJECT_OPS_ENTITLEMENTS_ENABLED + UC_ENTITLEMENTS_URL
   *    + a forwarded uchub Bearer): Ops-Center is the source of truth. Allowed iff
   *    the org carries PROJECT_OPS_FEATURE_KEY; role mapped from the org role.
   *    INDETERMINATE (endpoint outage/timeout) fails CLOSED (deny) unless
   *    PROJECT_OPS_ENTITLEMENTS_FAIL_OPEN degrades it to the allowlist.
   *  - Otherwise the static PROJECT_OPS_ACCESS_LIST (today's behavior, and the
   *    no-token fallback for the realm-token-direct-to-API / Brigade-federated
   *    callers, which adopt entitlements as a documented fast-follow).
   */
  private async resolveSsoAccess(
    email: string | undefined,
    accessToken?: string,
  ): Promise<SsoAccessResolution> {
    const getEnv = (k: string) => this.configService.get<string>(k);

    const token = accessToken?.trim();
    if (!entitlementsEnabled(getEnv) || !token) {
      const a = resolveUserAccess(email);
      return {
        allowed: a.allowed,
        role: a.role,
        workspaceRole: null,
        reason: a.reason,
        orgId: null,
        displayNameHint: null,
      };
    }

    const cacheKey = bearerCacheKey(token);
    const cached = this.entitlementCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.result;
    if (cached) this.entitlementCache.delete(cacheKey);

    const entLogger = {
      log: (m: string) => this.logger.log(m),
      warn: (m: string) => this.logger.warn(m),
      error: (m: string) => this.logger.error(m),
    };

    const result = (async (): Promise<SsoAccessResolution> => {
      const ent = await resolveEntitlement(token, { getEnv, logger: entLogger });

      if (ent.outcome === 'allowed') {
        // orgId is carried through so the caller can provision THAT org's
        // workspace on first login (self-serve onboarding) instead of requiring
        // a human to edit PROJECT_OPS_ACCESS_LIST and restart the container.
        return {
          allowed: true,
          role: ent.role ?? UserRole.STAFF,
          workspaceRole: ent.workspaceRole,
          reason: ent.reason,
          orgId: ent.orgId,
          displayNameHint: ent.displayNameHint,
        };
      }
      if (ent.outcome === 'denied') {
        // "Soft enforce" migration aid: while Ops-Center orgs are still being
        // seeded with entitlements, an allowlisted (known-good) user must not
        // be locked out by an unseeded org. When the fallback is on, a DEFINITIVE
        // deny degrades to the allowlist — the gate still hard-denies anyone NOT
        // on the allowlist. Set the flag false to land on pure enforcement once
        // every intended org is seeded.
        if (entitlementsAllowlistFallback(getEnv)) {
          const a = resolveUserAccess(email);
          if (a.allowed) {
            this.logger.warn(
              `Entitlements denied (${ent.reason}) but ${email || '(no email)'} is allowlisted — ` +
                `granting via soft-enforce allowlist fallback`,
            );
            return {
              allowed: true,
              role: a.role,
              workspaceRole: null,
              reason: `entitlement-denied→allowlist-fallback: ${a.reason}`,
              orgId: null,
              displayNameHint: null,
            };
          }
        }
        return {
          allowed: false,
          role: UserRole.STAFF,
          workspaceRole: null,
          reason: ent.reason,
          orgId: ent.orgId,
          displayNameHint: ent.displayNameHint,
        };
      }

      // indeterminate: an Ops-Center outage/timeout. Fail CLOSED by default (this
      // is a security gate); only degrade to the allowlist when explicitly opted in.
      if (entitlementsFailOpen(getEnv, entLogger)) {
        this.logger.warn(
          `Entitlements indeterminate (${ent.reason}); failing OPEN to the allowlist for ${email || '(no email)'}`,
        );
        const a = resolveUserAccess(email);
        return {
          allowed: a.allowed,
          role: a.role,
          workspaceRole: null,
          reason: `entitlements-indeterminate→allowlist: ${a.reason}`,
          orgId: null,
          displayNameHint: null,
          indeterminate: true,
        };
      }
      this.logger.error(
        `Entitlements indeterminate (${ent.reason}); failing CLOSED (deny) for ${email || '(no email)'}`,
      );
      return {
        allowed: false,
        role: UserRole.STAFF,
        workspaceRole: null,
        reason: `entitlements-indeterminate→deny: ${ent.reason}`,
        orgId: null,
        displayNameHint: null,
        indeterminate: true,
      };
    })();

    this.pruneEntitlementCache();
    this.entitlementCache.set(cacheKey, {
      expiresAt: Date.now() + ENTITLEMENT_CACHE_TTL_MS,
      result,
    });
    void result.catch(() => {
      const current = this.entitlementCache.get(cacheKey);
      if (current?.result === result) this.entitlementCache.delete(cacheKey);
    });
    return result;
  }

  /**
   * A FRESH Ops-Center answer for the one decision the per-bearer cache may
   * not make: taking OWNER away from an existing membership. Drops and then
   * replaces the cached entry for this bearer, so the stateless MCP requests
   * that follow see the same answer. Fails closed: a fresh deny refuses the
   * login as no access; an answer that cannot decide the workspace role (an
   * Ops-Center outage, an allowlist fallback, another org) refuses it as
   * "try again", with the membership unchanged.
   */
  /** PO-CONN-1: drop the oldest entries (Map insertion order) until the map is
   *  within `cap`; at most one eviction per insert, so steady state is O(1). */
  private evictOldestUserInfoEntries(cap: number): void {
    if (this.userInfoCache.size <= cap) return;
    const oldest = this.userInfoCache.keys().next().value;
    if (oldest !== undefined) this.userInfoCache.delete(oldest);
  }

  /** PO-CONN-1 test hook: the cached userinfo result for this bearer (by token digest). */
  protected cachedUserInfoFor(token: string): CachedUserInfo | undefined {
    return this.userInfoCache.get(bearerCacheKey(token));
  }

  /** PO-CONN-1 test hook: the per-bearer userinfo cache size (size bound). */
  protected userInfoCacheSize(): number {
    return this.userInfoCache.size;
  }

  /** PO-CONN-1 test hook: the size cap of the per-bearer userinfo cache. */
  protected userInfoCacheSizeCap(): number {
    return USERINFO_CACHE_MAX_ENTRIES;
  }

  private async freshWorkspaceRole(
    email: string | undefined,
    token: string,
    orgId: string,
  ): Promise<WorkspaceRole> {
    this.entitlementCache.delete(bearerCacheKey(token));
    const fresh = await this.resolveSsoAccess(email, token);
    if (!fresh.allowed && !fresh.indeterminate) {
      this.logger.warn(`Rejected SSO for ${email || '(no email)'} on re-check: ${fresh.reason}`);
      throw new NoWorkspaceAccessException();
    }
    if (!fresh.allowed || !fresh.workspaceRole || fresh.orgId !== orgId) {
      this.logger.error(
        `Fresh entitlement could not decide the workspace role for ${email || '(no email)'} ` +
          `(${fresh.reason}); refusing the sign-in with OWNER unchanged`,
      );
      throw new OwnershipReconcileException();
    }
    return fresh.workspaceRole;
  }

  /** Drop expired entitlement decisions at most once a minute, so bearers that
   *  never return cannot grow the map without bound. */
  private pruneEntitlementCache(now = Date.now()): void {
    if (now < this.entitlementCacheNextPruneAt) return;
    this.entitlementCacheNextPruneAt = now + ENTITLEMENT_CACHE_PRUNE_MS;
    for (const [key, entry] of this.entitlementCache) {
      if (entry.expiresAt <= now) this.entitlementCache.delete(key);
    }
  }

  async generateTokenForUser(user: User) {
    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      username: user.username,
      email_verified: (user as any).__verifiedEmail === true,
      ver: sessionVersion(user),
      po_session: true,
    };

    // PO-231: the identity transaction has committed; this second fence locks
    // the effective workspace (re-selected now) while the session is signed,
    // so a suspension committed in between refuses it.
    const fencedToken = await this.membershipService.withSessionFence(user, async () =>
      this.signWebSession(payload),
    );

    return {
      // The identity transaction has committed. This second transaction takes
      // a fresh lifecycle lock for the effective workspace while signing.
      access_token: fencedToken,
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        forcePasswordChange: user.forcePasswordChange || false,
      },
      workspaces: await this.workspacesForUser(user),
    };
  }

  async validateJwtPayload(payload: any, accessToken?: string): Promise<User> {
    // Disambiguate by `iss` claim across three branches:
    //
    //   1. Keycloak realm-signed (uchub SSO browser flow):
    //      `iss` contains `/realms/`, `sub` = Keycloak userId.
    //   2. Brigade federation-signed (cross-app MCP via the broker):
    //      `iss` listed in BRIGADE_TRUSTED_ISSUERS env (defaults to the
    //      prod broker at https://brigade.unicorncommander.ai), `sub`
    //      currently = customer email (transitional; opaque uchub sub
    //      upgrade is parked). Both Keycloak and Brigade tokens route
    //      through validateKeycloakUser so JIT-provisioning, the access
    //      list gate, and email-fallback linking all apply uniformly.
    //   3. Locally-signed (browser session token, HS256):
    //      no `iss`, `sub` = project-ops user id.
    const issuer: string | undefined = payload?.iss;
    const configuredIssuers =
      this.configService.get?.<string>('OIDC_TRUSTED_ISSUERS')?.trim() || undefined;
    const isKeycloakRealmToken =
      typeof issuer === 'string' &&
      (configuredIssuers === undefined
        ? issuer.includes('/realms/')
        : configuredIssuers.split(',').some((trusted) => trusted.trim() === issuer));
    // The primary realm issuer, computed the SAME way validateKeycloakUser
    // does (from config, not the token): keycloakIdForIssuer needs it to
    // decide whether `issuer` is an ADDITIONAL trusted issuer. Guarded the
    // same way as the OIDC_TRUSTED_ISSUERS read above: some unit specs build
    // the service with bare `{}` stubs and only exercise the branch that
    // never consults config.
    const primaryBase = (this.configService.get?.<string>('KEYCLOAK_URL') || '').replace(/\/$/, '');
    const primaryRealm = this.configService.get?.<string>('KEYCLOAK_REALM');
    const primaryIssuer =
      primaryBase && primaryRealm ? `${primaryBase}/realms/${primaryRealm}` : null;
    const isBrigadeFederationToken =
      typeof issuer === 'string' && AuthService.brigadeTrustedIssuers().includes(issuer);

    if (isBrigadeFederationToken) {
      // Audience-binding enforcement: a JWT minted for a different
      // federated app MUST be rejected here, otherwise a Meeting-Ops
      // token (or any other audience) could be replayed against PO.
      // This is the single most important security property of the
      // federation broker and is non-negotiable.
      const expectedAudience = process.env.BRIGADE_EXPECTED_AUDIENCE || 'project-ops';
      const aud = payload?.aud;
      const audMatches =
        aud === expectedAudience || (Array.isArray(aud) && aud.includes(expectedAudience));
      if (!audMatches) {
        this.logger.warn(
          `Brigade JWT audience mismatch: token aud=${JSON.stringify(aud)}, expected '${expectedAudience}'`,
        );
        throw new UnauthorizedException('Token audience does not match this app');
      }
    }

    // Federation ACTOR detection (Brigade token-exchange AND Keycloak
    // client-credentials). A machine token carries azp / client_id /
    // act.client_id and NO human session (classified by service-account
    // markers — preferred_username `service-account-` prefix, clientHost,
    // client_id with no sid/session_state — NEVER by email absence, since
    // uchub service-account tokens CARRY an email). It must NOT be forced
    // through the human access-list (it would 401 or JIT-provision a service
    // account as a person); resolve a synthetic, non-DB federation principal
    // instead.
    // WHAT it may do is gated by FederationActorGuard (allow-list + route
    // scope). A token that ALSO looks like a human session is treated as
    // that human (on-behalf-of-user) so membership governs, not federation.
    if (isBrigadeFederationToken || isKeycloakRealmToken) {
      const actorClientId = readActorClientId(payload);
      if (actorClientId && !isHumanSessionPayload(payload)) {
        return AuthService.buildFederationPrincipal(actorClientId, readTokenScopes(payload));
      }
    }

    if (isKeycloakRealmToken || isBrigadeFederationToken) {
      // Reuse the same JIT-provisioning + access-list gate as the
      // /auth/keycloak browser callback so cross-app federation cannot
      // bypass policy. validateKeycloakUser handles linking by email
      // when an existing local user is present, and works for both
      // sub=keycloakUuid (Keycloak branch) and sub=email (Brigade
      // transitional) because the email-fallback path covers both.
      //
      // Brigade's mint_app_jwt does not currently emit an `email` claim
      // (the customer identity lives in `sub` as a transitional choice
      // per project_brigade_federation_identity_model). When the email
      // claim is absent and `sub` looks like an email, treat sub as the
      // profile email so the access-list + findByEmail path still
      // resolves. This is harmless for Keycloak realm tokens (which DO
      // emit email) and harmless for the long-term opaque-sub Brigade
      // model (Brigade will emit email separately in that case).
      const subLooksLikeEmail = typeof payload.sub === 'string' && payload.sub.includes('@');
      let email = payload.email ?? (subLooksLikeEmail ? payload.sub : undefined);
      // A token carrying act / client_id is a machine or delegated (on-behalf)
      // credential: even if it is human-shaped, its email_verified claim is not
      // this person's own verified-email proof at the IdP, so it can never drive
      // an identity LINK (linking requires verified email). Only a clean
      // first-party human realm session can.
      const isPlainHumanSession = !payload.act && !payload.client_id && !payload.clientId;
      let emailVerified =
        isKeycloakRealmToken && isPlainHumanSession && payload.email_verified === true;
      let preferredUsername = payload.preferred_username;
      let givenName = payload.given_name;
      let familyName = payload.family_name;

      // PO-CONN-1: a web AI connector (a Claude-shaped public client) signs in
      // with a valid uchub token whose claims carry NO email. Without one, the
      // JIT and the email link in validateKeycloakUser cannot run and the MCP
      // door answers 403 no_workspace_access. For a HUMAN realm session with no
      // email claim, recover the standard claims from the IdP's OWN userinfo
      // endpoint (a trusted, config-derived issuer — never a URL from the token
      // or a header), require userinfo.sub === payload.sub, and continue through
      // validateKeycloakUser UNCHANGED: the same access gate, entitlements and
      // verified-email link rule apply, so nothing wider than a web sign-up gets.
      // Machine / delegated tokens (act or client_id) are NEVER fetched — same
      // guard as the email_verified computation above. Steady state pays
      // nothing: the fetch is skipped when the sub already resolves by its
      // (issuer-namespaced) keycloakId (the first thing validateKeycloakUser
      // does). A first fetch per bearer — positive or negative — is cached
      // until the token's own expiry (cap 900 s, 5,000 entries), so a valid
      // token costs exactly ONE IdP call, not one per request. On any failure
      // the profile stays empty and the gate behaves as today.
      if (
        isKeycloakRealmToken &&
        isPlainHumanSession &&
        !email &&
        typeof payload.sub === 'string' &&
        isHumanSessionPayload(payload) &&
        accessToken &&
        trustedIssuerSet(this.configService).has(issuer)
      ) {
        // The row is stored under the issuer-namespaced key when the issuer is
        // an ADDITIONAL trusted issuer (see keycloakIdForIssuer); the lookup
        // must use exactly the same key, or a linked secondary-issuer user
        // would be re-fetched on every request. For the primary realm the
        // helper returns the raw sub (a primary-issuer sub can never be
        // namespaced), which is the key the row was stored under.
        const lookupKey = keycloakIdForIssuer(
          payload.sub,
          issuer,
          primaryIssuer,
          configuredIssuers,
        );
        const alreadyLinked = await this.usersService
          .findByKeycloakId(lookupKey)
          .then((u) => !!u)
          .catch(() => false);
        if (!alreadyLinked) {
          const cacheKey = bearerCacheKey(accessToken);
          const cached = this.userInfoCache.get(cacheKey);
          const now = Date.now();
          let info: OidcUserInfoResult;
          if (cached && cached.expiresAt > now) {
            info = cached.result;
          } else {
            info = await fetchOidcUserInfo(issuer, accessToken);
            // Lifetime: the bearer's own `exp`, capped at 900 s. Never longer
            // than the token (a renewed token re-fetches) and never unbounded.
            // A token with no `exp` (or an already-past one) leaves a ttl <= 0:
            // do not insert at all — a zero/never-live entry would only evict
            // a live one without ever being served (the hit test is
            // `expiresAt > now`).
            const expSec = typeof payload.exp === 'number' ? payload.exp : 0;
            const ttlMs = Math.min(expSec * 1000 - now, USERINFO_CACHE_MAX_TTL_MS);
            if (ttlMs > 0) {
              this.userInfoCache.set(cacheKey, {
                expiresAt: now + ttlMs,
                result: info,
              });
              this.evictOldestUserInfoEntries(this.userInfoCacheSizeCap());
            }
          }
          if (info && info.sub === payload.sub) {
            if (info.email) {
              email = info.email;
              // The IdP's userinfo is authoritative for verification, but the
              // machine/delegated guard above is absolute: an act / client_id
              // bearer can never produce a link-driving emailVerified, even
              // though that shape never reaches this block (the fetch itself is
              // already refused for it).
              emailVerified = isKeycloakRealmToken && isPlainHumanSession && info.emailVerified;
            }
            givenName ??= info.givenName ?? undefined;
            familyName ??= info.familyName ?? undefined;
            preferredUsername ??= info.preferredUsername ?? undefined;
          }
        }
      }

      const profile = {
        email,
        email_verified: emailVerified,
        preferred_username: preferredUsername,
        given_name: givenName,
        family_name: familyName,
        organization: payload.organization,
        org_name: payload.org_name,
        display_name: payload.display_name,
        displayName: payload.displayName,
        slug: payload.slug,
      };
      return this.validateKeycloakUser(payload.sub, profile, accessToken, issuer);
    }

    // Locally-signed token: existing behavior, plus the session generation.
    const user = await this.usersService.findOne(payload.sub);
    if (!user || !user.isActive) {
      throw new UnauthorizedException('User not found or inactive');
    }
    // A token minted before the row's last SSO link (or before `ver` existed)
    // carries an older generation than the row and is refused.
    const tokenVersion = typeof payload.ver === 'number' ? payload.ver : 0;
    if (tokenVersion !== sessionVersion(user)) {
      this.logger.warn(
        `Rejected stale session for user ${user.id}: token ver=${tokenVersion} row=${sessionVersion(user)}`,
      );
      throw new UnauthorizedException('Session is no longer valid; sign in again');
    }
    return Object.assign(user, {
      __verifiedEmail:
        payload.email_verified === true &&
        typeof payload.email === 'string' &&
        payload.email.trim().toLowerCase() === user.email.trim().toLowerCase(),
    });
  }

  /**
   * A synthetic, NON-PERSISTENT principal for a trusted sibling-app federation
   * call (a Brigade token-exchange whose `act.client_id` is the calling app,
   * or a Keycloak client-credentials token whose `azp`/`client_id` is the
   * calling app, e.g. `meeting-ops`). It has no DB row and no human UserRole;
   * it is authorized ONLY by FederationActorGuard (actor allow-list + route
   * scope + the vouched workspace claim), never by a Membership row. The `id`
   * is a stable `federation:<app>` string used for the soft, non-FK
   * `TriageProposal.createdById` attribution and `app.uc_uid`. The marker
   * fields are read via the WithWorkspaceClaim cast downstream.
   */
  static buildFederationPrincipal(actorClientId: string, scopes: readonly string[] = []): User {
    const now = new Date();
    return {
      id: `federation:${actorClientId}`,
      email: null,
      username: `federation:${actorClientId}`,
      password: null,
      firstName: null,
      lastName: null,
      role: null,
      isActive: true,
      keycloakId: null,
      createdAt: now,
      updatedAt: now,
      __isFederationActor: true,
      __federationActor: actorClientId,
      __federationScopes: [...scopes],
    } as unknown as User;
  }

  /**
   * Parse the BRIGADE_TRUSTED_ISSUERS env var (comma-separated). Defaults
   * to the customer-facing prod broker. Set to "" to disable the federation
   * branch entirely. Read each call rather than cached so test/runtime env
   * changes take effect without a process restart.
   */
  private static brigadeTrustedIssuers(): readonly string[] {
    const raw = process.env.BRIGADE_TRUSTED_ISSUERS;
    if (raw === undefined || raw === null) {
      return ['https://brigade.unicorncommander.ai'];
    }
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  async changePassword(userId: string, currentPassword: string, newPassword: string) {
    const user = await this.usersService.findOne(userId);

    if (!user || !user.password) {
      throw new UnauthorizedException('User not found or password not set');
    }

    // Verify current password
    const isPasswordValid = await bcrypt.compare(currentPassword, user.password);
    if (!isPasswordValid) {
      throw new UnauthorizedException('Current password is incorrect');
    }

    // Hash new password
    const hashedPassword = await bcrypt.hash(newPassword, 10);

    // Update password and clear forcePasswordChange flag
    await this.usersService.update(userId, {
      password: hashedPassword,
      forcePasswordChange: false,
    });

    this.logger.log(`User ${user.email} changed their password`);

    // Send password change confirmation email (non-blocking)
    const userName = `${user.firstName} ${user.lastName}`.trim() || user.username;
    this.emailService
      .sendPasswordResetEmail(
        user.email,
        userName,
        '#', // No reset link needed for successful change
      )
      .catch((err) => {
        this.logger.warn(`Failed to send password change confirmation email: ${err.message}`);
      });

    return { message: 'Password changed successfully' };
  }

  /**
   * `admin` is the REQUEST user (fresh from the database on every request via
   * JwtStrategy, and stamped with the effective role for the workspace the
   * controller resolved), so a workspace OWNER who is STAFF globally passes
   * here exactly as on the route's @Roles(ADMIN) gate. The controller owns the
   * target rule (exclusive to the workspace, never an operator).
   */
  async resetUserPassword(
    admin: User,
    targetUserId: string,
    newPassword: string,
    forceChange: boolean = true,
  ) {
    if (!admin || !isEffectiveAdmin(admin)) {
      throw new UnauthorizedException('Only admins can reset passwords');
    }

    const targetUser = await this.usersService.findOne(targetUserId);
    if (!targetUser) {
      throw new NotFoundException('Target user not found');
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);

    await this.usersService.update(targetUserId, {
      password: hashedPassword,
      forcePasswordChange: forceChange,
    });

    this.logger.log(`Admin ${admin.email} reset password for user ID ${targetUserId}`);

    // Send password reset notification email (non-blocking)
    const userName = `${targetUser.firstName} ${targetUser.lastName}`.trim() || targetUser.username;
    const frontendUrl = this.configService.get<string>(
      'FRONTEND_URL',
      'https://projectops.unicorncommander.ai',
    );
    this.emailService
      .sendPasswordResetEmail(
        targetUser.email,
        userName,
        `${frontendUrl}/auth/login`, // Direct to login page after admin reset
      )
      .catch((err) => {
        this.logger.warn(`Failed to send password reset notification email: ${err.message}`);
      });

    return { message: 'Password reset successfully', forcePasswordChange: forceChange };
  }

  async toggleForcePasswordChange(admin: User, targetUserId: string, force: boolean) {
    if (!admin || !isEffectiveAdmin(admin)) {
      throw new UnauthorizedException('Only admins can manage password policies');
    }

    await this.usersService.update(targetUserId, {
      forcePasswordChange: force,
    });

    this.logger.log(
      `Admin ${admin.email} set forcePasswordChange=${force} for user ID ${targetUserId}`,
    );

    return {
      message: `Force password change ${force ? 'enabled' : 'disabled'}`,
      forcePasswordChange: force,
    };
  }

  async clientSignup(token: string, dto: ClientSignupDto) {
    // Verify passwords match
    if (dto.password !== dto.confirmPassword) {
      throw new BadRequestException('Passwords do not match');
    }

    // Resolve the workspace from the provisional invite membership. Memberships
    // are a control-plane table (RLS-OFF), so this row is readable with NO GUC.
    // That is what breaks the chicken-and-egg: the invited Contact lives behind
    // FORCE-RLS and cannot be read until we already know its workspace. The
    // `invite:<sha256(token)>` membership was written at invite time
    // (inviteToPortal), inside the operator's authorized workspace, precisely
    // as that binding. Remember WHICH key matched: the deleteMany below must
    // consume that exact row.
    // PO-KEY-1 transition: remove the raw-userKey fallback after 2026-12-17
    // (14 days from merge). It exists only for the pre-deploy provisional rows
    // that still carry the raw token in the userKey.
    const isLegacyRawShape = LEGACY_RAW_TOKEN_RE.test(token);
    let invite = await this.prisma.membership.findFirst({
      where: { userKey: `invite:${sha256Hex(token)}`, status: MembershipStatus.ACTIVE },
    });
    let matchedInviteKey = `invite:${sha256Hex(token)}`;
    if (!invite && isLegacyRawShape) {
      invite = await this.prisma.membership.findFirst({
        where: { userKey: `invite:${token}`, status: MembershipStatus.ACTIVE },
      });
      matchedInviteKey = `invite:${token}`;
    }
    if (!invite) {
      throw new NotFoundException('Invalid invitation token');
    }
    const workspaceId = invite.workspaceId;

    // Hash password
    const hashedPassword = await bcrypt.hash(dto.password, 10);

    // Everything touching contacts (FORCE-RLS) runs inside the workspace GUC.
    // PO-STATE-1 / PO-231: a suspended / archived / deleting workspace is
    // closed to every credential route, and signup skips the global
    // WorkspaceMembershipGuard. The invite's workspace row is therefore locked
    // (the one ordered lock set, here of one row) inside the GUC transaction
    // before its first write: a suspend that commits first is seen and
    // refused, one that wants the row waits for this transaction.
    const fencedSignup = await this.membershipService.withWorkspaceLocks(
      async () => [workspaceId],
      async (tx, locks) => {
        locks.requireOpen(workspaceId);

        // PO-KEY-1: the column holds sha256(token); look the presented token up
        // by its hash first. The raw-token fallback is gated on the legacy shape
        // (LEGACY_RAW_TOKEN_RE): only pre-deploy rows still store the raw 32-hex
        // token, and a 64-hex hash read from the database and presented here must
        // be refused, not matched by the fallback.
        // PO-KEY-1 transition: remove the raw-token fallback after 2026-12-17
        // (14 days from merge). Invites minted before this deploy keep the raw
        // token for at most the 14-day invite lifetime, so the fallback is only
        // needed during that window.
        const tokenHash = sha256Hex(token);
        let contact = await tx.contact.findUnique({
          where: { invitationToken: tokenHash },
        });
        if (!contact && isLegacyRawShape) {
          contact = await tx.contact.findUnique({
            where: { invitationToken: token },
          });
        }
        if (!contact) {
          throw new NotFoundException('Invalid invitation token');
        }
        if (contact.userId) {
          throw new BadRequestException('Contact already signed up');
        }

        // Lifetime is invitationSentAt + CLIENT_INVITE_TTL_DAYS (default 14).
        // Reject before creating a user so an expired link cannot be consumed.
        assertClientInviteCurrent(contact.invitationSentAt);

        // Create user account (users is RLS-OFF; on tx for atomicity).
        const created = await tx.user.create({
          data: {
            email: contact.email,
            username: contact.email,
            password: hashedPassword,
            firstName: contact.firstName,
            lastName: contact.lastName,
            role: 'CLIENT',
            isActive: true,
          },
        });

        // Link contact to user and clear invitation token.
        await tx.contact.update({
          where: { id: contact.id },
          data: {
            userId: created.id,
            invitationToken: null, // Clear token after use
            portalAccessEnabled: true,
          },
        });

        // Reconcile the provisional invite membership onto the real user key.
        // A CLIENT has no keycloakId, so membershipKey() == created.id.
        const finalUserKey = MembershipService.membershipKey(created);
        await tx.membership.upsert({
          where: {
            userKey_workspaceId: { userKey: finalUserKey, workspaceId },
          },
          update: {
            status: MembershipStatus.ACTIVE,
            role: WorkspaceRole.VIEWER,
            isDefault: true,
          },
          create: {
            userKey: finalUserKey,
            workspaceId,
            role: WorkspaceRole.VIEWER, // CLIENT → VIEWER (suite role map)
            status: MembershipStatus.ACTIVE,
            isDefault: true,
          },
        });
        // Consume the provisional row so the token can't be replayed. Delete the
        // SAME key the lookup above matched (hash for post-deploy invites, raw
        // for the legacy transition rows) so a replay can never resolve.
        await tx.membership.deleteMany({
          where: { userKey: matchedInviteKey },
        });

        return created;
      },
      (fn) => this.prisma.withWorkspace(workspaceId, null, fn),
    );
    const user = fencedSignup;

    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      username: user.username,
      ver: sessionVersion(user),
      po_session: true,
    };
    const fencedToken = await this.membershipService.withSessionFence(user, async () =>
      this.signWebSession(payload),
    );

    this.logger.log(`Client ${user.email} signed up successfully with invitation token`);

    return {
      // The signup transaction has committed; this fresh fence locks the
      // workspace while the session is signed.
      access_token: fencedToken,
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
      },
      // The reconciled VIEWER membership now resolves to the client's workspace.
      workspaces: await this.workspacesForUser(user),
    };
  }
}
