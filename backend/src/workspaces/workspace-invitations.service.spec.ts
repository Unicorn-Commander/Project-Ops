import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { createHash } from 'crypto';
import { User, WorkspaceRole } from '@prisma/client';
import { WorkspaceInvitationsService } from './workspace-invitations.service';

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
  }

  function make(opts: { members?: MemberRow[]; invitation?: any | null }) {
    const members = opts.members ?? [];
    const invitations: any[] = opts.invitation ? [opts.invitation] : [];
    const audit: any[] = [];

    const tx: any = {
      // Row locks are no-ops in the fake; the guards below do the deciding.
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
        findUnique: async ({ where }: any) =>
          where.id === WS ? { id: WS, slug: 'ws', displayName: 'WS', status: 'active' } : null,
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
        upsert: async ({ where, create }: any) => {
          const k = where.userKey_workspaceId;
          const found = members.find(
            (m) => m.userKey === k.userKey && m.workspaceId === k.workspaceId,
          );
          if (found) return found;
          const row: MemberRow = { ...create };
          members.push(row);
          return row;
        },
        updateMany: async ({ where, data }: any) => {
          const hits = members.filter(
            (m) =>
              m.userKey === where.userKey &&
              m.workspaceId === where.workspaceId &&
              (where.status === undefined || m.status === where.status),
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
        updateMany: async () => ({ count: 0 }),
        update: async ({ where, data }: any) => {
          const row = invitations.find((i) => i.id === where.id);
          Object.assign(row, data);
          audit.push(data);
          return row;
        },
      },
    };
    const prisma = { $transaction: async (fn: any) => fn(tx) } as any;
    return { svc: new WorkspaceInvitationsService(prisma), members, invitations, audit };
  }

  const ownerRow = (): MemberRow => ({
    userKey: 'kc-owner',
    workspaceId: WS,
    role: 'OWNER',
    status: 'ACTIVE',
    isDefault: true,
  });
  const danaRow = (status: string): MemberRow => ({
    userKey: 'kc-dana',
    workspaceId: WS,
    role: 'MEMBER',
    status,
    isDefault: false,
  });
  const pendingInvite = (token: string, role = WorkspaceRole.MANAGER) => ({
    id: 'inv-1',
    workspaceId: WS,
    email: 'dana@example.com',
    role,
    tokenHash: hash(token),
    status: 'pending',
    expiresAt: new Date(Date.now() + 60_000),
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
  });
});
