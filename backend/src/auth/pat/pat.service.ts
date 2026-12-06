import { assertWebAppChange } from '../web-app-session';
import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { MembershipStatus, PersonalAccessToken, Prisma, User } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { MembershipService } from '../../common/workspace/membership.service';
import { tenancyEnabled } from '../../common/workspace/feature-flags';
import { PAT_AVAILABLE_SCOPES, PAT_PREFIX, PatScope } from './pat.constants';
import { generatePat, isPatToken, verifyPat } from './pat.util';

export interface CreatePatInput {
  name: string;
  scopes?: string[];
  expiresAt?: Date | string | null;
  /**
   * Workspace to bind the token to. When provided it MUST be a workspace the
   * caller is an active member of (enforced via MembershipService); when
   * omitted the token binds to the caller's default-membership workspace.
   */
  workspaceId?: string | null;
}

export interface CreatePatResult {
  id: string;
  plaintext: string;
  prefix: string;
  name: string;
  scopes: string[];
  workspaceId: string | null;
  expiresAt: Date | null;
  createdAt: Date;
}

/**
 * Metadata view of a PAT — safe to return to the owning user. Never
 * includes the plaintext token or the bcrypt hash.
 */
export interface PatMetadata {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  workspaceId: string | null;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  createdAt: Date;
  revokedAt: Date | null;
}

export interface PatResolution {
  user: User;
  token: PersonalAccessToken;
  /**
   * The workspace this PAT is bound to (PersonalAccessToken.workspaceId). The
   * auth chokepoint enforces that the request's resolved workspace equals this
   * value; the MCP layer threads it so tool calls fail closed on a mismatch.
   * May be null for tokens minted before workspace-scoping landed.
   */
  workspaceId: string | null;
}

@Injectable()
export class PatService {
  private readonly logger = new Logger(PatService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly membership: MembershipService,
  ) {}

  /**
   * Create a PAT for a user. Returns the plaintext token exactly once;
   * callers MUST surface it to the user and never persist it again.
   *
   * The token is bound to a single workspace: the explicit `workspaceId` when
   * supplied (validated to be one the caller is an ACTIVE member of), else the
   * caller's default-membership workspace. Resolution + membership enforcement
   * go through MembershipService so the behavior matches every other workspace
   * gate — a no-op echo while PROJECT_OPS_TENANCY_ENABLED is off, a hard 403 on
   * a non-member workspace when it is on.
   */
  async create(user: User, input: CreatePatInput): Promise<CreatePatResult> {
    assertWebAppChange();
    const name = (input.name ?? '').trim();
    if (!name) {
      throw new BadRequestException('Token name is required');
    }
    if (name.length > 100) {
      throw new BadRequestException('Token name must be 100 characters or less');
    }

    const scopes = this.normalizeScopes(input.scopes);
    const expiresAt = this.normalizeExpiry(input.expiresAt);
    // Resolve + authorize the bound workspace. With tenancy off this echoes the
    // requested id (or the configured default) and never throws; with tenancy
    // on it 403s unless `user` is an active member of the target workspace, and
    // picks their default membership when no explicit target was given.
    const workspaceId = await this.membership.resolveAndAuthorize(user, input.workspaceId ?? null);

    const { plaintext, hash: hashPromise } = generatePat();
    const tokenHash = await hashPromise;

    const row = await this.prisma.personalAccessToken.create({
      data: {
        userId: user.id,
        workspaceId,
        name,
        prefix: PAT_PREFIX,
        tokenHash,
        scopes,
        expiresAt,
        tokenVersion: user.tokenVersion ?? 0,
      },
    });

    this.logger.log(
      `Minted PAT ${row.id} for user ${user.id} (workspace=${workspaceId}, scopes=[${scopes.join(',')}], expiresAt=${expiresAt?.toISOString() ?? 'never'})`,
    );

    return {
      id: row.id,
      plaintext,
      prefix: row.prefix,
      name: row.name,
      scopes: row.scopes,
      workspaceId: row.workspaceId,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
    };
  }

  /**
   * Resolve a plaintext PAT to its owning user. Returns null on any
   * failure (no match, revoked, expired, owner inactive) so the caller
   * can convert into a single generic 401.
   *
   * Bumps `lastUsedAt` on a successful hit. Complexity is O(n) over the
   * candidate set (active tokens with the right prefix); with a handful
   * of tokens per user this is fine. If volume ever justifies it, we
   * can add a fast lookup hash (first 8 bytes of SHA-256) as a B-tree
   * index and bcrypt-verify only the prefix-matched candidates.
   */
  async findByPlaintext(plaintext: string): Promise<PatResolution | null> {
    if (!isPatToken(plaintext)) return null;

    const now = new Date();
    const candidates = await this.prisma.personalAccessToken.findMany({
      where: {
        revokedAt: null,
        AND: [
          {
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          },
        ],
      },
      include: { user: true },
    });

    for (const token of candidates) {
      // eslint-disable-next-line no-await-in-loop
      const match = await verifyPat(plaintext, token.tokenHash);
      if (!match) continue;
      if (!token.user || !token.user.isActive) return null;
      // A bump of the owner's session generation (SSO link, operator reset)
      // also kills tokens minted before it; later tokens carry the new value.
      if ((token.tokenVersion ?? 0) !== (token.user.tokenVersion ?? 0)) return null;

      // Fire-and-forget the lastUsedAt bump. If it fails we still let
      // the auth succeed — losing a timestamp update is not worth a 500.
      this.prisma.personalAccessToken
        .update({
          where: { id: token.id },
          data: { lastUsedAt: now },
        })
        .catch((err) => {
          this.logger.warn(
            `Failed to bump lastUsedAt for PAT ${token.id}: ${(err as Error).message}`,
          );
        });

      // Strip the relation from the returned token shape so callers
      // can't accidentally lean on `token.user` (we already return it).
      const { user, ...bare } = token;
      const bareToken = bare as PersonalAccessToken;
      return { user, token: bareToken, workspaceId: bareToken.workspaceId };
    }

    return null;
  }

  /**
   * List the user's PATs (metadata only — no hash, no plaintext).
   * Sorted newest first; revoked tokens included so the UI can show
   * an audit trail but greyed out.
   */
  async list(userId: string): Promise<PatMetadata[]> {
    const rows = await this.prisma.personalAccessToken.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      prefix: r.prefix,
      scopes: r.scopes,
      workspaceId: r.workspaceId,
      lastUsedAt: r.lastUsedAt,
      expiresAt: r.expiresAt,
      createdAt: r.createdAt,
      revokedAt: r.revokedAt,
    }));
  }

  /**
   * Soft-delete: mark the PAT as revoked. Idempotent — re-revoking a
   * revoked token is a no-op rather than an error so the UI doesn't
   * have to race state.
   */
  async revoke(userId: string, id: string): Promise<PatMetadata> {
    assertWebAppChange();
    const existing = await this.prisma.personalAccessToken.findUnique({
      where: { id },
    });
    if (!existing || existing.userId !== userId) {
      throw new NotFoundException('Token not found');
    }
    if (existing.revokedAt) {
      return {
        id: existing.id,
        name: existing.name,
        prefix: existing.prefix,
        scopes: existing.scopes,
        workspaceId: existing.workspaceId,
        lastUsedAt: existing.lastUsedAt,
        expiresAt: existing.expiresAt,
        createdAt: existing.createdAt,
        revokedAt: existing.revokedAt,
      };
    }
    const updated = await this.prisma.personalAccessToken.update({
      where: { id },
      data: { revokedAt: new Date() },
    });
    this.logger.log(`Revoked PAT ${id} for user ${userId}`);
    return {
      id: updated.id,
      name: updated.name,
      prefix: updated.prefix,
      scopes: updated.scopes,
      workspaceId: updated.workspaceId,
      lastUsedAt: updated.lastUsedAt,
      expiresAt: updated.expiresAt,
      createdAt: updated.createdAt,
      revokedAt: updated.revokedAt,
    };
  }

  private normalizeScopes(scopes?: string[]): PatScope[] {
    if (!scopes || scopes.length === 0) {
      // Default-deny is a poor UX for a brand-new token; default to
      // read-only across the board so a newly-minted PAT works for
      // observation immediately but not for mutation.
      return ['read:projects', 'read:tasks', 'read:documents', 'read:activity'];
    }
    const allowed = new Set<string>(PAT_AVAILABLE_SCOPES);
    const cleaned = Array.from(new Set(scopes.map((s) => s.trim()).filter(Boolean)));
    const invalid = cleaned.filter((s) => !allowed.has(s));
    if (invalid.length > 0) {
      throw new BadRequestException(
        `Unknown scope(s): ${invalid.join(', ')}. Allowed: ${PAT_AVAILABLE_SCOPES.join(', ')}`,
      );
    }
    return cleaned as PatScope[];
  }

  private normalizeExpiry(expiresAt?: Date | string | null): Date {
    const now = Date.now();
    if (expiresAt === undefined) return new Date(now + 90 * 86_400_000);
    if (expiresAt === null || expiresAt === '' || expiresAt === 'never') {
      throw new BadRequestException('expiresAt must be a finite future date');
    }
    const d = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
    if (Number.isNaN(d.getTime())) {
      throw new BadRequestException('expiresAt must be a valid date');
    }
    if (d.getTime() <= now) {
      throw new BadRequestException('expiresAt must be in the future');
    }
    const maximum = now + 365 * 86_400_000;
    if (d.getTime() > maximum + 86_400_000) {
      throw new BadRequestException('expiresAt must be within 365 days');
    }
    return new Date(Math.min(d.getTime(), maximum));
  }
}

export interface EndMembershipResult {
  membershipRemoved: boolean;
  tokensRevoked: number;
}

/**
 * End one person's membership of one workspace and, in the same transaction,
 * revoke personal access tokens bound to that workspace. Legacy unbound tokens
 * are revoked only when no other active membership remains or tenancy is off.
 * Tokens bound to another workspace keep working.
 *
 * The membership row is NOT deleted: it becomes a REVOKED tombstone (and stops
 * being the user's default). The tombstone is what makes a removal stick —
 * every sign-in / JIT path that could re-grant access refuses to create or
 * reactivate a membership while a REVOKED row exists, so an Ops-Center org
 * entitlement alone can never undo a removal. The intended way back is an
 * explicit add (workspace admin, invitation acceptance, or Ops-Center
 * provisioning), which flips the row back to ACTIVE.
 *
 * PO-REMOVE-2B: an invitation that was still pending when the person was
 * removed is revoked too. Otherwise a link issued BEFORE the removal (and
 * never consumed — the person may have joined by addMember, entitled sign-in
 * or provisioning) would still be live, and accepting it would flip the fresh
 * tombstone back to ACTIVE without any admin having re-invited them after the
 * removal. Revoking pending invitations here means the only invitation that
 * can reactivate the row is one issued after the removal — the intended way
 * back.
 *
 * `userKey` is the membership key (User.keycloakId, the identity-provider
 * subject, or User.id for a person with no subject; see
 * MembershipService.membershipKey). Tokens are revoked even if an older
 * release already deleted the membership row. Unknown keys and repeat calls
 * change nothing. Pass a transaction client.
 */
export async function endWorkspaceMembership(
  tx: Prisma.TransactionClient,
  userKey: string,
  workspaceId: string,
  eventAt?: Date,
): Promise<EndMembershipResult> {
  // POREM-R3-1: the tombstone stamps `revokedAt` with the DATABASE clock in the
  // same statement — the ordering every later reinstatement is checked
  // against. POREM-R3-2: when the caller names the instant the removal was
  // decided, the stamp is the LATER of the event and the clock.
  //
  // POREM-R4-1: EVERY removal moves the fence FORWARD, including a repeat
  // removal of an already-REVOKED row. The rule is "nothing issued before the
  // removal may bring it back", and the LAST removal is the one that counts —
  // so the stamp is `GREATEST("revokedAt", <utc clock>[, <eventAt>])` with NO
  // `status <> 'REVOKED'` filter (GREATEST ignores a NULL revokedAt, so a row
  // written by an older image is cured by the next removal). Otherwise a
  // REMOVE, a queued ADD decided in between, and a second REMOVE would let the
  // stale ADD through (measured on PostgreSQL). `membershipRemoved` still
  // reports whether THIS call transitioned a live row, counted from the prior
  // non-REVOKED rows before the write.
  //
  // POREM-R4-2: the columns are zone-less TIMESTAMP(3), so the clock is read
  // with `clock_timestamp() AT TIME ZONE 'UTC'` — a plain `clock_timestamp()`
  // is a timestamptz that PostgreSQL would render in the SESSION zone, and the
  // fence would fail open by the offset on a non-UTC server.
  //
  // POREM-N1: the row lock is taken FIRST, in a statement of its own, so the
  // stamp below is read AFTER any lock wait. PostgreSQL computes an UPDATE's
  // SET list before it waits on a row lock and, when the holder only LOCKED
  // the row (FOR SHARE or FOR UPDATE, no write: invitation create() on the
  // inviter's own row, the last-owner guard on another member), does not
  // compute it again. The UPDATE alone would then stamp the instant BEFORE
  // the wait, and an invitation committed during the wait would be newer than
  // the fence and bring the person back (measured). Lock order, here and in
  // invitation accept: the membership row, then the invitation rows.
  await tx.$queryRaw`SELECT "userKey" FROM memberships
    WHERE "userKey" = ${userKey} AND "workspaceId" = ${workspaceId} FOR UPDATE`;
  const priorLive = await tx.membership.count({
    where: { userKey, workspaceId, status: { not: MembershipStatus.REVOKED } },
  });
  if (eventAt) {
    await tx.$executeRaw`UPDATE memberships
      SET status = 'REVOKED', "isDefault" = false,
          "revokedAt" = GREATEST("revokedAt",
            (clock_timestamp() AT TIME ZONE 'UTC'),
            (${eventAt}::timestamptz AT TIME ZONE 'UTC'))
      WHERE "userKey" = ${userKey} AND "workspaceId" = ${workspaceId}`;
  } else {
    await tx.$executeRaw`UPDATE memberships
      SET status = 'REVOKED', "isDefault" = false,
          "revokedAt" = GREATEST("revokedAt", (clock_timestamp() AT TIME ZONE 'UTC'))
      WHERE "userKey" = ${userKey} AND "workspaceId" = ${workspaceId}`;
  }
  const removed = { count: priorLive };
  const hasOtherActiveMembership = tenancyEnabled()
    ? Boolean(
        await tx.membership.findFirst({ where: { userKey, status: MembershipStatus.ACTIVE } }),
      )
    : false;
  const user = await tx.user.findFirst({
    where: { OR: [{ keycloakId: userKey }, { id: userKey, keycloakId: null }] },
    select: { id: true, email: true },
  });
  // A pending invitation for this person's email in THIS workspace is no
  // longer a way back: revoke it so only a post-removal re-invite can accept.
  if (user?.email) {
    await tx.workspaceInvitation.updateMany({
      where: {
        workspaceId,
        email: user.email.trim().toLowerCase(),
        status: 'pending',
      },
      data: { status: 'revoked' },
    });
  }
  let tokensRevoked = 0;
  if (user) {
    const revoked = await tx.personalAccessToken.updateMany({
      where: {
        userId: user.id,
        revokedAt: null,
        OR: hasOtherActiveMembership ? [{ workspaceId }] : [{ workspaceId }, { workspaceId: null }],
      },
      data: { revokedAt: new Date() },
    });
    tokensRevoked = revoked.count;
  }
  return { membershipRemoved: removed.count > 0, tokensRevoked };
}
