import { requestContext } from '../auth/web-app-session';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { createHash } from 'crypto';
import { User, WorkspaceRole } from '@prisma/client';
import { MembershipService } from '../common/workspace/membership.service';
import { ProblemDocumentException } from '../common/http/problem-document';
import { WorkspaceInvitationsService } from './workspace-invitations.service';
import { withWorkspaceLockDouble } from '../test-compat/workspace-lock-double';

/**
 * Manual workspace invitations. PO-REMOVE-4 pins the invitation path as an
 * explicit way back for a REMOVED person: issuing an invitation is not
 * blocked by a REVOKED tombstone (only ACTIVE / SUSPENDED rows are), and
 * accepting flips the tombstone to ACTIVE at the invited role. A SUSPENDED
 * member still cannot accept themselves back.
 */
describe('WorkspaceInvitationsService (PO-REMOVE-4: the way back)', () => {
  const WS = 'ws-1';
  const hash = (token: string) => createHash('sha256').update(token).digest('hex');

  const owner = {
    id: 'u-owner',
    email: 'owner@example.com',
    keycloakId: 'kc-owner',
  } as unknown as User;
  const invitee = {
    id: 'u-dana',
    email: 'dana@example.com',
    keycloakId: 'kc-dana',
    __verifiedEmail: true,
  } as unknown as User;

  interface MemberRow {
    userKey: string;
    workspaceId: string;
    role: string;
    status: string;
    isDefault: boolean;
    revokedAt?: Date | null;
  }

  function make(opts: {
    members?: MemberRow[];
    invitation?: any | null;
    workspaceStatus?: string;
  }) {
    const members = opts.members ?? [];
    const invitations: any[] = opts.invitation ? [opts.invitation] : [];
    const audit: any[] = [];

    const tx: any = {
      // Row locks are no-ops in the fake; the guards below do the deciding.
      // The PO-231 lock statement answers from `workspace.findUnique` below.
      $queryRaw: async () => [],
      // Emulate the race-safe membership INSERT ... ON CONFLICT DO NOTHING the
      // accept path issues (PO-REMOVE LOW-1): insert only when no row exists.
      $executeRaw: async (strings: any, ...values: any[]) => {
        const sql = String.raw({ raw: strings });
        if (sql.includes('INSERT INTO memberships')) {
          const [userKey, workspaceId, role] = values;
          if (!members.some((m) => m.userKey === userKey && m.workspaceId === workspaceId)) {
            members.push({ userKey, workspaceId, role, status: 'ACTIVE', isDefault: false });
          }
        }
        return 1;
      },
      workspace: {
        // Any id answers active (the POREM-R3-3 flow test uses a second id).
        findUnique: async ({ where }: any) =>
          where.id
            ? {
                id: where.id,
                slug: 'ws',
                displayName: 'WS',
                status: opts.workspaceStatus ?? 'active',
              }
            : null,
      },
      membership: {
        findUnique: async ({ where }: any) =>
          members.find(
            (m) =>
              m.userKey === where.userKey_workspaceId.userKey &&
              m.workspaceId === where.userKey_workspaceId.workspaceId,
          ) ?? null,
        findUniqueOrThrow: async ({ where }: any) => {
          const row = members.find(
            (m) =>
              m.userKey === where.userKey_workspaceId.userKey &&
              m.workspaceId === where.userKey_workspaceId.workspaceId,
          );
          if (!row) throw new Error('not found');
          return row;
        },
        // Where-aware enough for the sign-in path (POREM-R3-3 flow test):
        // userKey, optional workspaceId, status value or { not }.
        findFirst: async ({ where }: any) =>
          members.find(
            (m) =>
              m.userKey === where.userKey &&
              (where.workspaceId === undefined || m.workspaceId === where.workspaceId) &&
              (typeof where.status === 'object'
                ? m.status !== where.status.not
                : where.status === undefined || m.status === where.status),
          ) ?? null,
        upsert: async ({ where, update, create }: any) => {
          const k = where.userKey_workspaceId;
          const found = members.find(
            (m) => m.userKey === k.userKey && m.workspaceId === k.workspaceId,
          );
          if (found) return Object.assign(found, update);
          const row: MemberRow = { ...create };
          members.push(row);
          return row;
        },
        updateMany: async ({ where, data }: any) => {
          const hits = members.filter(
            (m) =>
              m.userKey === where.userKey &&
              m.workspaceId === where.workspaceId &&
              (where.status === undefined || m.status === where.status) &&
              (where.role === undefined || m.role === where.role) &&
              // POREM-R3-3: the conditional flip filters on the row's revoked
              // instant; SQL NULL never satisfies `< x`, the fake models that.
              (where.revokedAt?.lt === undefined ||
                (m.revokedAt instanceof Date && m.revokedAt < where.revokedAt.lt)),
          );
          hits.forEach((m) => Object.assign(m, data));
          return { count: hits.length };
        },
      },
      user: {
        findFirst: async ({ where }: any) =>
          String(where.email?.equals ?? '') === 'dana@example.com'
            ? { id: 'u-dana', keycloakId: 'kc-dana' }
            : null,
      },
      workspaceInvitation: {
        findUnique: async ({ where }: any) =>
          invitations.find((i) => i.tokenHash === where.tokenHash) ?? null,
        findFirst: async ({ where }: any) =>
          invitations.find(
            (i) => i.workspaceId === where.workspaceId && i.status === where.status,
          ) ?? null,
        create: async ({ data }: any) => {
          const row = { id: `inv-${invitations.length + 1}`, ...data };
          invitations.push(row);
          return row;
        },
        updateMany: async ({ where, data }: any) => {
          let count = 0;
          for (const row of invitations) {
            if (where.id !== undefined && row.id !== where.id) continue;
            if (where.status !== undefined && row.status !== where.status) continue;
            Object.assign(row, data);
            count += 1;
          }
          return { count };
        },
        update: async ({ where, data }: any) => {
          const row = invitations.find((i) => i.id === where.id);
          Object.assign(row, data);
          audit.push(data);
          return row;
        },
      },
    };
    // POREM-R4-9: the stale-invitation refusal marks the invitation revoked
    // INSIDE the transaction (conditional on pending), committed before the
    // refusal is thrown, so the fake exposes the write on
    // the service-level client too.
    const prisma = {
      $transaction: async (fn: any) => fn(tx),
      workspaceInvitation: tx.workspaceInvitation,
      // The POREM-R3-3 flow test runs the REAL MembershipService (sign-in)
      // against the same in-memory tables.
      workspace: tx.workspace,
      membership: tx.membership,
    } as any;
    withWorkspaceLockDouble(tx);
    prisma.$queryRaw = tx.$queryRaw;
    return { svc: new WorkspaceInvitationsService(prisma), prisma, members, invitations, audit };
  }

  const ownerRow = (): MemberRow => ({
    userKey: 'kc-owner',
    workspaceId: WS,
    role: 'OWNER',
    status: 'ACTIVE',
    isDefault: true,
  });
  // A REVOKED tombstone carries its revokedAt (POREM-R3-1); the default
  // invitation below is issued AFTER it, which is the sanctioned way back.
  const danaRow = (status: string, revokedAt?: Date | null): MemberRow => ({
    userKey: 'kc-dana',
    workspaceId: WS,
    role: 'MEMBER',
    status,
    isDefault: false,
    revokedAt:
      status === 'REVOKED'
        ? revokedAt === undefined
          ? new Date(Date.now() - 60_000)
          : revokedAt
        : null,
  });
  const pendingInvite = (token: string, role = WorkspaceRole.MANAGER, createdAt?: Date) => ({
    id: 'inv-1',
    workspaceId: WS,
    email: 'dana@example.com',
    role,
    tokenHash: hash(token),
    status: 'pending',
    expiresAt: new Date(Date.now() + 60_000),
    createdAt: createdAt ?? new Date(),
  });

  describe('create: issuing an invitation', () => {
    it('refuses while an ACTIVE membership exists (manage it explicitly)', async () => {
      const { svc } = make({ members: [ownerRow(), danaRow('ACTIVE')] });
      await expect(svc.create(owner, WS, 'dana@example.com', WorkspaceRole.MEMBER)).rejects.toThrow(
        ConflictException,
      );
    });

    it('refuses while a SUSPENDED membership exists', async () => {
      const { svc } = make({ members: [ownerRow(), danaRow('SUSPENDED')] });
      await expect(svc.create(owner, WS, 'dana@example.com', WorkspaceRole.MEMBER)).rejects.toThrow(
        ConflictException,
      );
    });

    it('PO-REMOVE-4: a REVOKED tombstone does not block re-inviting', async () => {
      const { svc, invitations } = make({ members: [ownerRow(), danaRow('REVOKED')] });
      await expect(
        svc.create(owner, WS, 'dana@example.com', WorkspaceRole.MEMBER),
      ).resolves.toMatchObject({ email: 'dana@example.com', role: WorkspaceRole.MEMBER });
      // One invitation issued (the row's status defaults to pending in the DB).
      expect(invitations).toHaveLength(1);
    });
  });

  describe('accept: consuming an invitation', () => {
    it('PO-REMOVE-4: flips a REVOKED tombstone to ACTIVE at the invited role', async () => {
      const token = 'fictional-invite-token';
      const { svc, members, audit } = make({
        members: [danaRow('REVOKED')],
        invitation: pendingInvite(token, WorkspaceRole.MANAGER),
      });

      const res = await svc.accept(invitee, token);

      expect(res).toMatchObject({ workspaceId: WS, role: WorkspaceRole.MANAGER });
      expect(members.find((m) => m.userKey === 'kc-dana')).toMatchObject({
        status: 'ACTIVE',
        role: WorkspaceRole.MANAGER,
      });
      expect(audit[0]).toMatchObject({ status: 'accepted' });
    });

    it('creates an ACTIVE membership when the person has no row at all', async () => {
      const token = 'fictional-invite-token-2';
      const { svc, members } = make({ members: [], invitation: pendingInvite(token) });

      await svc.accept(invitee, token);

      expect(members.find((m) => m.userKey === 'kc-dana')).toMatchObject({
        status: 'ACTIVE',
        role: WorkspaceRole.MANAGER,
      });
    });

    it('a SUSPENDED member cannot accept themselves back', async () => {
      const token = 'fictional-invite-token-3';
      const { svc, members } = make({
        members: [danaRow('SUSPENDED')],
        invitation: pendingInvite(token),
      });

      await expect(svc.accept(invitee, token)).rejects.toThrow(ForbiddenException);
      expect(members.find((m) => m.userKey === 'kc-dana')).toMatchObject({ status: 'SUSPENDED' });
    });

    it('uses the lifecycle problem for a locked workspace', async () => {
      const token = 'fictional-invite-token-locked';
      const { svc, members } = make({
        members: [],
        invitation: pendingInvite(token),
        workspaceStatus: 'suspended',
      });

      await expect(svc.accept(invitee, token)).rejects.toBeInstanceOf(ProblemDocumentException);
      expect(members).toHaveLength(0);
    });

    it('PO-REMOVE-2B: a revoked invitation (issued before a removal) cannot reactivate a tombstone', async () => {
      // Removal revokes any still-pending invitation for that email, so the
      // only invitation that can flip a REVOKED row back is one issued AFTER
      // the removal. A revoked link is refused and the tombstone stays REVOKED.
      const token = 'fictional-invite-token-4';
      const invite = { ...pendingInvite(token), status: 'revoked' };
      const { svc, members } = make({ members: [danaRow('REVOKED')], invitation: invite });

      await expect(svc.accept(invitee, token)).rejects.toThrow(BadRequestException);
      expect(members.find((m) => m.userKey === 'kc-dana')).toMatchObject({ status: 'REVOKED' });
    });

    it('POREM-R3-3: an invitation issued BEFORE the removal is refused and marked revoked', async () => {
      // The ordering rule inside the UPDATE's WHERE: the invitation must be
      // created after the tombstone's revokedAt. An older link — still pending
      // because removal could not reach it — cannot reinstate the removed
      // person; the accept is refused and the invitation is revoked.
      const token = 'fictional-invite-token-5';
      const removedAt = new Date();
      const { svc, members, invitations } = make({
        members: [danaRow('REVOKED', removedAt)],
        invitation: pendingInvite(token, WorkspaceRole.MANAGER, new Date(Date.now() - 600_000)),
      });

      await expect(svc.accept(invitee, token)).rejects.toThrow(ForbiddenException);
      expect(members.find((m) => m.userKey === 'kc-dana')).toMatchObject({
        status: 'REVOKED',
        role: 'MEMBER',
      });
      expect(invitations[0]).toMatchObject({ status: 'revoked' });
    });

    it('POREM-R3-3: an invitation created AFTER the removal flips the tombstone to ACTIVE', async () => {
      const token = 'fictional-invite-token-6';
      const removedAt = new Date(Date.now() - 600_000);
      const { svc, members } = make({
        members: [danaRow('REVOKED', removedAt)],
        invitation: pendingInvite(token, WorkspaceRole.MANAGER, new Date()),
      });

      await expect(svc.accept(invitee, token)).resolves.toMatchObject({
        role: WorkspaceRole.MANAGER,
      });
      expect(members.find((m) => m.userKey === 'kc-dana')).toMatchObject({
        status: 'ACTIVE',
        role: WorkspaceRole.MANAGER,
        revokedAt: null,
      });
    });
  });

  /**
   * POREM-R3-3 full flow: the removed person had NO User row when the removal
   * happened (a provisioning-created owner membership), so removal could not
   * revoke their pending invitation by email. The ordering rule must still
   * hold: sign-in does not create an ACTIVE row, and the old invitation stays
   * refused.
   */
  describe('POREM-R3-3: removal with no User row at removal time', () => {
    const W = '0f0f0f0f-0000-4000-8000-000000000001';

    function flowHarness(removedAt: Date, invitationCreatedAt: Date) {
      return make({
        members: [
          {
            userKey: 'idp-sub-dana',
            workspaceId: W,
            role: 'OWNER',
            status: 'REVOKED',
            isDefault: false,
            revokedAt: removedAt,
          },
        ],
        invitation: {
          id: 'inv-flow',
          workspaceId: W,
          email: 'dana@fictional.example',
          role: WorkspaceRole.MEMBER,
          tokenHash: createHash('sha256').update('flow-token').digest('hex'),
          status: 'pending',
          expiresAt: new Date(Date.now() + 60_000),
          createdAt: invitationCreatedAt,
        },
      });
    }

    it('sign-in with the entitled org does not create an ACTIVE row, and the old invitation stays refused', async () => {
      const removedAt = new Date(Date.now() - 600_000);
      const { svc, members, invitations } = flowHarness(removedAt, new Date(Date.now() - 900_000));
      const membership = new MembershipService((svc as any).prisma, {
        get: (k: string) => (k === 'PROJECT_OPS_TENANCY_ENABLED' ? 'true' : undefined),
      } as any);
      const dana = {
        id: 'u-dana-flow',
        email: 'dana@fictional.example',
        keycloakId: 'idp-sub-dana',
        __verifiedEmail: true,
      } as unknown as User;

      // First SSO sign-in after the removal, org still entitled: the REVOKED
      // row stays REVOKED (the upsert's update writes nothing). The removed
      // row is an OWNER, so the sign-in fetched a fresh answer first (PO-231).
      await membership.ensureEntitledWorkspace(dana, W, WorkspaceRole.MEMBER, null, {
        freshRole: WorkspaceRole.MEMBER,
      });
      const row = members.find((m) => m.userKey === 'idp-sub-dana');
      expect(row).toMatchObject({ status: 'REVOKED' });

      // Accepting the invitation issued before the removal: refused, revoked.
      await expect(svc.accept(dana, 'flow-token')).rejects.toThrow(ForbiddenException);
      expect(members.find((m) => m.userKey === 'idp-sub-dana')).toMatchObject({
        status: 'REVOKED',
      });
      expect(invitations[0]).toMatchObject({ status: 'revoked' });
    });

    it('an invitation created after the removal reinstates the removed owner', async () => {
      const removedAt = new Date(Date.now() - 600_000);
      const { svc, members } = flowHarness(removedAt, new Date());
      const dana = {
        id: 'u-dana-flow',
        email: 'dana@fictional.example',
        keycloakId: 'idp-sub-dana',
        __verifiedEmail: true,
      } as unknown as User;
      await expect(svc.accept(dana, 'flow-token')).resolves.toMatchObject({
        workspaceId: W,
        role: WorkspaceRole.MEMBER,
      });
      expect(members.find((m) => m.userKey === 'idp-sub-dana')).toMatchObject({
        status: 'ACTIVE',
        revokedAt: null,
      });
    });
  });
});

// Existing service cases exercise an authenticated Project-Ops web session.
beforeEach(() =>
  jest.spyOn(requestContext, 'getStore').mockReturnValue({ request: { callerClass: 'H1' } as any }),
);
afterEach(() => jest.restoreAllMocks());
