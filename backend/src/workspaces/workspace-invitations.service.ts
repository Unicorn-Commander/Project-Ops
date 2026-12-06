import { assertWebAppChange } from '../auth/web-app-session';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { MembershipStatus, Prisma, User, WorkspaceRole } from '@prisma/client';
import { createHash, randomBytes } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { MembershipService } from '../common/workspace/membership.service';
import { workspaceUnavailableProblem } from '../common/http/problem-document';
import { withWorkspaceLocks } from '../common/workspace/workspace-lock-set';

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
@Injectable()
export class WorkspaceInvitationsService {
  constructor(private readonly prisma: PrismaService) {}

  private async owner(tx: Prisma.TransactionClient, user: User, workspaceId: string) {
    await tx.$queryRaw`SELECT id FROM workspaces WHERE id=${workspaceId} FOR SHARE`;
    const ws = await tx.workspace.findUnique({ where: { id: workspaceId } });
    if (!ws || ws.status !== 'active') throw new ForbiddenException('Workspace is not active.');
    const key = MembershipService.membershipKey(user);
    await tx.$queryRaw`SELECT "userKey" FROM memberships WHERE "workspaceId"=${workspaceId} AND "userKey"=${key} FOR SHARE`;
    const member = await tx.membership.findUnique({
      where: { userKey_workspaceId: { userKey: key, workspaceId } },
    });
    if (member?.status !== MembershipStatus.ACTIVE || member.role !== WorkspaceRole.OWNER)
      throw new ForbiddenException('Workspace owner session required.');
    return key;
  }

  async create(user: User, workspaceId: string, email: string, role: WorkspaceRole) {
    assertWebAppChange();
    const normalized = email.trim().toLowerCase();
    if (
      !normalized ||
      !normalized.includes('@') ||
      ![
        WorkspaceRole.VIEWER,
        WorkspaceRole.MEMBER,
        WorkspaceRole.MANAGER,
        WorkspaceRole.ADMIN,
      ].includes(role as any)
    )
      throw new BadRequestException('Invalid email or invitation role.');
    const token = randomBytes(32).toString('base64url');
    return this.prisma.$transaction(async (tx) => {
      const actor = await this.owner(tx, user, workspaceId);
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${workspaceId + ':' + normalized},0))::text`;
      const existingUser = await tx.user.findFirst({
        where: { email: { equals: normalized, mode: 'insensitive' } },
      });
      const existingMembership = existingUser
        ? await tx.membership.findUnique({
            where: {
              userKey_workspaceId: {
                workspaceId,
                userKey: MembershipService.membershipKey(existingUser),
              },
            },
          })
        : null;
      // A REVOKED tombstone is NOT a membership for invitation purposes: a
      // removed person may be re-invited (PO-REMOVE-4), and accepting flips
      // the row back to ACTIVE. ACTIVE and SUSPENDED rows still conflict —
      // those are managed explicitly, not re-invited over.
      if (
        existingUser &&
        existingMembership &&
        existingMembership.status !== MembershipStatus.REVOKED
      )
        throw new ConflictException('This user already has a membership; manage it explicitly.');
      await tx.workspaceInvitation.updateMany({
        where: {
          workspaceId,
          email: normalized,
          status: 'pending',
          expiresAt: { lte: new Date() },
        },
        data: { status: 'expired' },
      });
      if (
        await tx.workspaceInvitation.findFirst({
          where: { workspaceId, email: normalized, status: 'pending' },
        })
      )
        throw new ConflictException(
          'A pending invitation exists; revoke it before issuing another.',
        );
      const invite = await tx.workspaceInvitation.create({
        data: {
          workspaceId,
          email: normalized,
          role,
          tokenHash: hash(token),
          createdByKey: actor,
          expiresAt: new Date(Date.now() + 86400000),
        },
      });
      return {
        id: invite.id,
        workspaceId,
        email: normalized,
        role,
        expiresAt: invite.expiresAt,
        token,
      };
    });
  }

  async list(user: User, workspaceId: string) {
    return this.prisma.$transaction(async (tx) => {
      await this.owner(tx, user, workspaceId);
      return tx.workspaceInvitation.findMany({
        where: { workspaceId, status: 'pending', expiresAt: { gt: new Date() } },
        select: { id: true, email: true, role: true, expiresAt: true },
        orderBy: { createdAt: 'desc' },
      });
    });
  }

  async revoke(user: User, workspaceId: string, id: string) {
    assertWebAppChange();
    return this.prisma.$transaction(async (tx) => {
      await this.owner(tx, user, workspaceId);
      const result = await tx.workspaceInvitation.updateMany({
        where: { id, workspaceId, status: 'pending' },
        data: { status: 'revoked' },
      });
      if (!result.count) throw new NotFoundException('Pending invitation not found.');
      return { revoked: true };
    });
  }

  async accept(user: User, token: string) {
    if (!(user as any).__verifiedEmail)
      throw new ForbiddenException('Sign in through SSO with a verified email to accept.');
    const tokenHash = hash(token);
    // PO-231: the invitation's workspace row is locked through the one
    // ordered lock set (FOR UPDATE) before the decision; lock order stays
    // workspace -> membership -> invitation.
    // POREM-N1 (lock order): every removal locks the person's membership row
    // and THEN their pending invitations. Accept takes the two in the same
    // order, or an accept and a removal of the same person deadlock (40P01
    // and a 500, measured). So the invitation is first read WITHOUT a lock
    // (the plan read), only to learn the workspace and to refuse early; it is
    // locked and read again below, after the membership row, and every check
    // made on this first read is made again on the locked one: a change in
    // between refuses, it is never followed.
    let seen: Awaited<ReturnType<typeof this.prisma.workspaceInvitation.findUnique>> = null;
    const outcome = await withWorkspaceLocks({
      transaction: (fn) => this.prisma.$transaction(fn),
      plan: async (tx) => {
        seen = await tx.workspaceInvitation.findUnique({ where: { tokenHash } });
        return [seen?.workspaceId];
      },
      act: async (tx, locks) => {
        if (!seen || seen.status !== 'pending' || seen.expiresAt <= new Date())
          throw new BadRequestException('Invitation is invalid or expired.');
        if (seen.email !== user.email.trim().toLowerCase())
          throw new ForbiddenException('Invitation belongs to a different email.');
        // Decided from the locked row only: absent is refused, a locked
        // lifecycle answers its problem document.
        const lockedWs = locks.row(seen.workspaceId);
        if (!lockedWs) throw new ForbiddenException('Workspace is not active.');
        if (lockedWs.status !== 'active') {
          throw workspaceUnavailableProblem(lockedWs.id, lockedWs.status);
        }
        const ws = lockedWs;
        const userKey = MembershipService.membershipKey(user);
        // A concurrent grant may win the insert; never overwrite its role or
        // status. A native ON CONFLICT DO NOTHING is the race-safe form: a
        // concurrent sign-in or addMember that already inserted the row makes
        // this a benign no-op rather than a unique-violation abort. If the
        // locked read below refuses the invitation, the throw rolls this row
        // back with the rest of the transaction.
        await tx.$executeRaw`INSERT INTO memberships ("userKey", "workspaceId", role, status, "isDefault", "createdAt")
        VALUES (${userKey}, ${ws.id}, ${seen.role}::"WorkspaceRole", 'ACTIVE'::"MembershipStatus", false, NOW())
        ON CONFLICT ("userKey", "workspaceId") DO NOTHING`;
        await tx.$queryRaw`SELECT "userKey" FROM memberships WHERE "workspaceId"=${ws.id} AND "userKey"=${userKey} FOR UPDATE`;
        // Membership row held: now the invitation row, and the authoritative
        // read. A revoke, an expiry or another accept that won the row while
        // this call waited is seen here.
        await tx.$queryRaw`SELECT id FROM workspace_invitations WHERE "tokenHash"=${tokenHash} FOR UPDATE`;
        const invite = await tx.workspaceInvitation.findUnique({ where: { tokenHash } });
        if (
          !invite ||
          invite.status !== 'pending' ||
          invite.expiresAt <= new Date() ||
          invite.workspaceId !== seen.workspaceId ||
          invite.role !== seen.role
        )
          throw new BadRequestException('Invitation is invalid or expired.');
        if (invite.email !== user.email.trim().toLowerCase())
          throw new ForbiddenException('Invitation belongs to a different email.');
        // PO-REMOVE-4: accepting an invitation is an explicit way back for a
        // REMOVED person — flip the REVOKED tombstone to ACTIVE at the invited
        // role. POREM-R3-3: only for an invitation ISSUED AFTER the removal —
        // the conditional UPDATE also requires `invitation.createdAt >
        // membership.revokedAt` in its WHERE (same statement, same transaction),
        // so an invitation that predates the tombstone can never reinstate the
        // removed person, even when no User row existed at removal time (the
        // removal could not revoke an email it did not know). Conditional on
        // REVOKED, so an ACTIVE row keeps its existing role and a SUSPENDED row
        // stays refused below.
        const { count } = await tx.membership.updateMany({
          where: {
            userKey,
            workspaceId: ws.id,
            status: MembershipStatus.REVOKED,
            revokedAt: { lt: invite.createdAt },
          },
          data: { role: invite.role, status: MembershipStatus.ACTIVE, revokedAt: null },
        });
        const joined = await tx.membership.findUniqueOrThrow({
          where: { userKey_workspaceId: { userKey, workspaceId: ws.id } },
        });
        if (joined.status === MembershipStatus.REVOKED && count === 0) {
          // The invitation predates the removal: refuse it. POREM-R4-9: mark it
          // revoked INSIDE this transaction, conditional on it still being
          // pending, so the revoke commits with the refusal decision (a crash
          // cannot leave it pending, and a concurrent accept cannot be
          // overwritten by an unconditional write).
          await tx.workspaceInvitation.updateMany({
            where: { id: invite.id, status: 'pending' },
            data: { status: 'revoked' },
          });
          return { staleInvitation: true as const };
        }
        if (joined.status !== MembershipStatus.ACTIVE)
          throw new ForbiddenException('Membership is suspended or revoked.');
        if (invite.expiresAt <= new Date())
          throw new BadRequestException('Invitation is invalid or expired.');
        await tx.workspaceInvitation.update({
          where: { id: invite.id },
          data: { status: 'accepted', acceptedByKey: userKey, acceptedAt: new Date() },
        });
        return {
          staleInvitation: false as const,
          result: {
            workspaceId: ws.id,
            displayName: ws.displayName,
            slug: ws.slug,
            role: joined.role,
            isDefault: joined.isDefault,
          },
        };
      },
    });
    if (outcome.staleInvitation) {
      throw new ForbiddenException('Membership is suspended or revoked.');
    }
    return outcome.result;
  }
}
