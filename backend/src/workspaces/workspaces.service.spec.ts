import { requestContext } from '../auth/web-app-session';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MembershipStatus, Prisma, User, UserRole, WorkspaceRole } from '@prisma/client';
import { WorkspacesService } from './workspaces.service';
import { PrismaService } from '../prisma/prisma.service';
import { MembershipService } from '../common/workspace/membership.service';
import { UcRegistryService } from '../common/registry/uc-registry.service';
import { AuditService } from '../audit/audit.service';

/**
 * WorkspacesService is the member-management control plane. The load-bearing
 * security guarantees pinned here:
 *   - VIEW (listMembers) requires an ACTIVE membership → non-member 403.
 *   - MANAGE (add/role/remove) requires the suite RANK (OWNER/ADMIN), checked
 *     against the TARGET workspace regardless of the tenancy flag.
 *   - The LAST active OWNER can never be demoted or removed.
 *   - add-existing-user creates an ACTIVE membership on their userKey; an
 *     unknown email creates a provisional `invite:<token>` membership + link.
 */
describe('WorkspacesService', () => {
  const WS = 'ws-1';

  const owner = { id: 'u-owner', email: 'owner@example.com', keycloakId: 'kc-owner' } as User;
  const admin = { id: 'u-admin', email: 'admin@example.com', keycloakId: 'kc-admin' } as User;
  const member = { id: 'u-member', email: 'member@example.com', keycloakId: 'kc-member' } as User;
  const stranger = {
    id: 'u-stranger',
    email: 'stranger@example.com',
    keycloakId: 'kc-stranger',
  } as User;

  function membershipRow(
    role: WorkspaceRole,
    userKey: string,
    status: MembershipStatus = MembershipStatus.ACTIVE,
  ) {
    return { userKey, workspaceId: WS, role, status, isDefault: false, createdAt: new Date() };
  }

  /**
   * Build a service with a mock Prisma. `membershipByKey` maps a userKey to the
   * row findUnique returns (the caller's membership + any target row).
   */
  function make(opts: {
    membershipByKey?: Record<string, any>;
    workspace?: any;
    ownerCount?: number;
    userByEmail?: Record<string, any>;
    invitations?: any[];
    prismaOverrides?: any;
  }) {
    const {
      membershipByKey = {},
      workspace = {
        id: WS,
        slug: 'ws',
        displayName: 'WS',
        isolationMode: 'standard',
        isolationTier: 'shared',
      },
      ownerCount = 1,
      userByEmail = {},
      invitations = [],
      prismaOverrides = {},
    } = opts;

    // PO-TWICE-F4: stateful tables so the create path (workspace + OWNER
    // membership) is visible to the dedupe lookup, exactly as the real tables
    // are visible to the second transaction after the first one commits.
    const workspaceTable: any[] = [];
    const membershipTable: any[] = [];

    const prisma = {
      membership: {
        findUnique: jest.fn(({ where }: any) => {
          const key = where.userKey_workspaceId.userKey;
          return Promise.resolve(membershipByKey[key] ?? null);
        }),
        // Where-aware so listMembers tests can pin the status filter:
        // supports workspaceId (value or {not}), userKey {in}, and status
        // (value or {not}).
        findMany: jest.fn(({ where }: any = {}) =>
          Promise.resolve(
            (Object.values(membershipByKey) as any[]).filter((row) => {
              if (typeof where?.workspaceId === 'string' && row.workspaceId !== where.workspaceId)
                return false;
              if (
                where?.workspaceId?.not !== undefined &&
                row.workspaceId === where.workspaceId.not
              )
                return false;
              if (where?.userKey?.in !== undefined && !where.userKey.in.includes(row.userKey))
                return false;
              if (typeof where?.status === 'string' && row.status !== where.status) return false;
              if (where?.status?.not !== undefined && row.status === where.status.not) return false;
              return true;
            }),
          ),
        ),
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(ownerCount),
        upsert: jest.fn(({ create }: any) => Promise.resolve(create)),
        update: jest.fn(({ where, data }: any) =>
          Promise.resolve({ ...membershipByKey[where.userKey_workspaceId.userKey], ...data }),
        ),
        delete: jest.fn().mockResolvedValue({}),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        // Stateful so removal tests can assert the REVOKED tombstone itself:
        // the rows in `membershipByKey` are the table.
        updateMany: jest.fn(({ where, data }: any) => {
          let count = 0;
          for (const row of Object.values(membershipByKey) as any[]) {
            if (where.userKey !== undefined && row.userKey !== where.userKey) continue;
            if (where.workspaceId !== undefined && row.workspaceId !== where.workspaceId) continue;
            if (where.status !== undefined && row.status !== where.status) continue;
            if (where.role !== undefined && row.role !== where.role) continue;
            Object.assign(row, data);
            count += 1;
          }
          return Promise.resolve({ count });
        }),
        findUniqueOrThrow: jest.fn(({ where }: any) =>
          Promise.resolve({
            ...membershipByKey[where.userKey_workspaceId.userKey],
            status: MembershipStatus.ACTIVE,
          }),
        ),
        // PO-TWICE-F4: membership rows land in `membershipTable` so the
        // create-dedupe lookup below can see the OWNER row a create just made.
        create: jest.fn(({ data }: any) => {
          membershipTable.push(data);
          return Promise.resolve(data);
        }),
      },
      personalAccessToken: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      // PO-REMOVE-2B: removal revokes the removed person's pending invitations
      // for the workspace (stateful so a test can assert the tombstone stuck).
      workspaceInvitation: {
        updateMany: jest.fn(({ where, data }: any) => {
          let count = 0;
          for (const inv of invitations) {
            if (
              inv.workspaceId === where.workspaceId &&
              inv.email === where.email &&
              (where.status === undefined || inv.status === where.status)
            ) {
              Object.assign(inv, data);
              count += 1;
            }
          }
          return Promise.resolve({ count });
        }),
      },
      workspace: {
        findUnique: jest.fn().mockResolvedValue(workspace),
        findMany: jest.fn().mockResolvedValue([]),
        // PO-TWICE-F4: create appends a row (schema defaults included, with
        // the createdAt column the dedupe window reads); findFirst answers the
        // dedupe lookup: same displayName, createdAt >= window start, and an
        // ACTIVE OWNER membership for the caller in `membershipTable`.
        create: jest.fn(({ data }: any) => {
          const row = {
            status: 'active',
            isolationMode: 'standard',
            isolationTier: 'shared',
            createdAt: new Date(),
            ...data,
          };
          workspaceTable.push(row);
          return Promise.resolve(row);
        }),
        findFirst: jest.fn(({ where }: any = {}) => {
          const rows = workspaceTable.filter((w) => {
            if (where.displayName !== undefined && w.displayName !== where.displayName)
              return false;
            if (where.createdAt?.gte !== undefined && !(w.createdAt >= where.createdAt.gte))
              return false;
            const some = where.memberships?.some;
            if (some) {
              const owned = membershipTable.some(
                (m) =>
                  m.workspaceId === w.id &&
                  m.userKey === some.userKey &&
                  m.role === some.role &&
                  m.status === some.status,
              );
              if (!owned) return false;
            }
            return true;
          });
          rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
          return Promise.resolve(rows[0] ?? null);
        }),
      },
      user: {
        findUnique: jest.fn(({ where }: any) => Promise.resolve(userByEmail[where.email] ?? null)),
        // addMember matches users case-insensitively (findFirst + mode:
        // 'insensitive'); emulate that against the userByEmail keys.
        findFirst: jest.fn(({ where }: any) => {
          const wanted = String(where.email?.equals ?? '').toLowerCase();
          const hit = Object.entries(userByEmail).find(([k]) => k.toLowerCase() === wanted);
          return Promise.resolve(hit ? hit[1] : null);
        }),
        findMany: jest.fn().mockResolvedValue([]),
        // The last-owner guard counts ACTIVE OWNER memberships whose user is
        // still active; `ownerCount` is that number.
        count: jest.fn().mockResolvedValue(ownerCount),
      },
      // The last-owner paths run inside one transaction behind a row lock.
      $transaction: jest.fn((fn: any) => fn(prisma)),
      $queryRaw: jest.fn(async () => []),
      // POREM-R3-1/R4-1/R4-2: endWorkspaceMembership tombstones with a raw
      // UPDATE that stamps revokedAt with the UTC clock and moves the fence
      // FORWARD (no status filter, GREATEST). The fake reads the statement SHAPE
      // so a stamp/fence test fails if the production SQL drops the stamp, the
      // GREATEST, or re-adds the status filter (POREM-R4-7).
      $executeRaw: jest.fn(async (strings: any, ...values: any[]) => {
        const sql = String.raw({ raw: strings });
        if (!sql.includes('UPDATE memberships') || !sql.includes("'REVOKED'")) return 0;
        const stamps = /"revokedAt"\s*=/.test(sql);
        const usesGreatest = /GREATEST\s*\(/i.test(sql);
        const skipsRevoked = /status\s*<>\s*'REVOKED'/i.test(sql);
        const [userKey, workspaceId] = values;
        const now = new Date();
        let count = 0;
        for (const row of Object.values(membershipByKey) as any[]) {
          if (row.userKey !== userKey || row.workspaceId !== workspaceId) continue;
          if (skipsRevoked && row.status === MembershipStatus.REVOKED) continue;
          row.status = MembershipStatus.REVOKED;
          row.isDefault = false;
          if (stamps) {
            row.revokedAt =
              usesGreatest && row.revokedAt && row.revokedAt > now ? row.revokedAt : now;
          }
          count += 1;
        }
        return count;
      }),
      ...prismaOverrides,
    } as unknown as PrismaService;

    const config = {
      get: (k: string, def?: unknown) => def,
    } as unknown as ConfigService;

    const membershipService = new MembershipService(prisma, config);
    const registry = {
      registerWorkspace: jest
        .fn()
        .mockResolvedValue({ ok: true, skipped: true, reason: 'disabled' }),
    } as unknown as UcRegistryService;
    const audit = { log: jest.fn().mockResolvedValue(null) } as unknown as AuditService;

    const svc = new WorkspacesService(prisma, config, membershipService, registry, audit);
    return {
      svc,
      prisma,
      registry,
      audit,
      membershipByKey,
      invitations,
      workspaceTable,
      membershipTable,
    };
  }

  // An Ops-Center org OWNER is no longer a global UserRole.ADMIN at sign-in
  // (that made every paying customer an admin of the shared users table). The
  // owner things (members, roles, removal) run on the WorkspaceRole alone, so
  // a STAFF user whose membership is OWNER still does all of them.
  describe('a STAFF-global owner keeps the owner abilities through WorkspaceRole', () => {
    const staffOwner = { ...owner, role: UserRole.STAFF } as User;

    it('lists members with token counts, adds a member, changes a role, removes a member', async () => {
      const { svc, prisma } = make({
        membershipByKey: {
          'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
          'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member'),
        },
        ownerCount: 2,
        userByEmail: { 'new@example.com': { id: 'u-new', keycloakId: 'kc-new' } },
      });
      (prisma.user as any).findMany.mockResolvedValue([member]);

      const rows = await svc.listMembers(staffOwner, WS);
      expect(rows.find((r) => r.userKey === 'kc-member')).toHaveProperty('liveTokenCount');

      await expect(
        svc.addMember(staffOwner, WS, { email: 'new@example.com', role: WorkspaceRole.MEMBER }),
      ).resolves.toBeDefined();
      await expect(
        svc.updateMemberRole(staffOwner, WS, 'kc-member', WorkspaceRole.MANAGER),
      ).resolves.toMatchObject({ role: WorkspaceRole.MANAGER });
      await expect(svc.removeMember(staffOwner, WS, 'kc-member')).resolves.toBeDefined();
    });

    it('still refuses a STAFF user whose membership is only MEMBER', async () => {
      const staffMember = { ...member, role: UserRole.STAFF } as User;
      const { svc } = make({
        membershipByKey: { 'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member') },
      });
      await expect(
        svc.addMember(staffMember, WS, { email: 'x@example.com', role: WorkspaceRole.MEMBER }),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('role rank', () => {
    it('orders viewer < member < manager < admin < owner', () => {
      expect(WorkspacesService.rank(WorkspaceRole.VIEWER)).toBeLessThan(
        WorkspacesService.rank(WorkspaceRole.MEMBER),
      );
      expect(WorkspacesService.rank(WorkspaceRole.MEMBER)).toBeLessThan(
        WorkspacesService.rank(WorkspaceRole.MANAGER),
      );
      expect(WorkspacesService.rank(WorkspaceRole.MANAGER)).toBeLessThan(
        WorkspacesService.rank(WorkspaceRole.ADMIN),
      );
      expect(WorkspacesService.rank(WorkspaceRole.ADMIN)).toBeLessThan(
        WorkspacesService.rank(WorkspaceRole.OWNER),
      );
    });
  });

  describe('create', () => {
    it('mints an id, derives a slug, makes the creator OWNER, registers with the registry', async () => {
      const { svc, prisma, registry } = make({});
      const result = await svc.create(owner, '  Acme Consulting  ');

      expect(result.role).toBe(WorkspaceRole.OWNER);
      expect(result.displayName).toBe('Acme Consulting');
      expect(result.slug).toBe('acme-consulting');
      expect(result.workspaceId).toMatch(/^[0-9a-f-]{36}$/);

      // Created workspace + owner membership in a transaction.
      expect((prisma.workspace as any).create).toHaveBeenCalled();
      const membershipCreate = (prisma.membership as any).create.mock.calls[0][0].data;
      expect(membershipCreate.role).toBe(WorkspaceRole.OWNER);
      expect(membershipCreate.userKey).toBe('kc-owner');
      expect(membershipCreate.status).toBe(MembershipStatus.ACTIVE);

      // Registry called (no-op shape here).
      expect(registry.registerWorkspace).toHaveBeenCalledTimes(1);
    });

    it('rejects a blank name', async () => {
      const { svc } = make({});
      await expect(svc.create(owner, '   ')).rejects.toThrow(BadRequestException);
    });
  });

  // PO-TWICE-F4: a retried or double-clicked create must not make two tenants.
  describe('create dedupe (PO-TWICE-F4)', () => {
    it('(a) two creates by one user, same name, inside the window: one workspace, same id', async () => {
      const { svc, prisma } = make({});
      const first = await svc.create(owner, 'Acme Consulting');
      const second = await svc.create(owner, 'Acme Consulting');

      expect((prisma.workspace as any).create).toHaveBeenCalledTimes(1);
      expect(second.workspaceId).toBe(first.workspaceId);
      // The deduped answer keeps the switcher shape.
      expect(second).toMatchObject({
        slug: first.slug,
        displayName: 'Acme Consulting',
        role: WorkspaceRole.OWNER,
        needsName: false,
      });
    });

    it('(b) the per-creator advisory lock runs in the transaction before the lookup', async () => {
      const { svc, prisma } = make({});
      // A tx object distinct from the prisma mock: anything called on it can
      // only have run INSIDE the $transaction callback.
      const tx = {
        $executeRaw: jest.fn().mockResolvedValue(0),
        workspace: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn(({ data }: any) =>
            Promise.resolve({ isolationMode: 'standard', isolationTier: 'shared', ...data }),
          ),
        },
        membership: { create: jest.fn().mockResolvedValue({}) },
      };
      (prisma.$transaction as jest.Mock).mockImplementation((fn: any) => fn(tx));

      await svc.create(owner, 'Acme Consulting');

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
      const [strings, ...values] = tx.$executeRaw.mock.calls[0];
      const sql = String.raw({ raw: strings });
      expect(sql).toMatch(/SELECT pg_advisory_xact_lock\(hashtext\(/);
      // Parameterized, never string-built: the creator key arrives as a value.
      expect(values).toEqual(['po-ws-create:kc-owner']);
      // Call order inside the transaction: lock, then lookup, then create.
      const [lock] = tx.$executeRaw.mock.invocationCallOrder;
      const [lookup] = tx.workspace.findFirst.mock.invocationCallOrder;
      const [created] = tx.workspace.create.mock.invocationCallOrder;
      expect(lock).toBeLessThan(lookup);
      expect(lookup).toBeLessThan(created);
    });

    it('(c) the same name after the window creates a second workspace', async () => {
      const { svc, prisma, workspaceTable } = make({});
      const first = await svc.create(owner, 'Acme Consulting');
      // Age the row past the dedupe window (61 s > WORKSPACE_CREATE_DEDUPE_SECONDS).
      workspaceTable[0].createdAt = new Date(Date.now() - 61_000);
      const second = await svc.create(owner, 'Acme Consulting');

      expect((prisma.workspace as any).create).toHaveBeenCalledTimes(2);
      expect(second.workspaceId).not.toBe(first.workspaceId);
    });

    it('(d) a different user with the same name creates a second workspace', async () => {
      const { svc, prisma } = make({});
      const first = await svc.create(owner, 'Acme Consulting');
      const second = await svc.create(admin, 'Acme Consulting');

      expect((prisma.workspace as any).create).toHaveBeenCalledTimes(2);
      expect(second.workspaceId).not.toBe(first.workspaceId);
    });

    it('(e) a deduplicated create does not call the registry', async () => {
      const { svc, registry } = make({});
      await svc.create(owner, 'Acme Consulting');
      await svc.create(owner, 'Acme Consulting');

      expect(registry.registerWorkspace).toHaveBeenCalledTimes(1);
    });
  });

  // AUD-PO-5: the owner replaces a placeholder workspace name from the dashboard.
  describe('rename', () => {
    it('lets an OWNER rename, audits it, and clears needsName', async () => {
      const { svc, prisma, audit, registry } = make({
        membershipByKey: { 'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner') },
        workspace: { id: WS, slug: 'org-1a2b3c4d', displayName: 'New workspace' },
        prismaOverrides: {},
      });
      (prisma.workspace as any).update = jest.fn(async ({ data }: any) => ({
        id: WS,
        slug: 'org-1a2b3c4d',
        ...data,
      }));
      const result = await svc.rename(owner, WS, '  Fictional Acme Studio ');
      expect((prisma.workspace as any).update).toHaveBeenCalledWith({
        where: { id: WS },
        data: { displayName: 'Fictional Acme Studio' },
      });
      expect(result).toMatchObject({
        workspaceId: WS,
        displayName: 'Fictional Acme Studio',
        needsName: false,
        role: WorkspaceRole.OWNER,
      });
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'UPDATE', resource: 'Workspace', resourceId: WS }),
      );
      // Creation registered the workspace; a rename re-asserts the new name to
      // the SoR (idempotent on the supplied uuid + Idempotency-Key).
      expect(registry.registerWorkspace).toHaveBeenCalledWith(
        expect.objectContaining({
          id: WS,
          slug: 'org-1a2b3c4d',
          displayName: 'Fictional Acme Studio',
        }),
      );
    });

    it('refuses a MEMBER (403) and a blank name (400)', async () => {
      const { svc, prisma } = make({
        membershipByKey: {
          'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
          'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member'),
        },
      });
      (prisma.workspace as any).update = jest.fn();
      await expect(svc.rename(member, WS, 'Mine now')).rejects.toThrow(ForbiddenException);
      await expect(svc.rename(owner, WS, '   ')).rejects.toThrow(BadRequestException);
      expect((prisma.workspace as any).update).not.toHaveBeenCalled();
    });

    it('refuses a non-member (403)', async () => {
      const { svc, prisma } = make({});
      (prisma.workspace as any).update = jest.fn();
      await expect(svc.rename(stranger, WS, 'Hijack')).rejects.toThrow(ForbiddenException);
      expect((prisma.workspace as any).update).not.toHaveBeenCalled();
    });
  });

  describe('listMembers (view authz)', () => {
    it('403s a non-member', async () => {
      const { svc } = make({
        membershipByKey: { 'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner') },
      });
      await expect(svc.listMembers(stranger, WS)).rejects.toThrow(ForbiddenException);
    });

    it('404s when the workspace does not exist', async () => {
      const { svc } = make({ workspace: null });
      await expect(svc.listMembers(owner, WS)).rejects.toThrow(NotFoundException);
    });

    it('PO-REMOVE-5: a REVOKED tombstone is not a member and never listed', async () => {
      const { svc, prisma } = make({
        membershipByKey: {
          'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
          'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member'),
          'kc-gone': membershipRow(WorkspaceRole.MEMBER, 'kc-gone', MembershipStatus.REVOKED),
          'kc-paused': membershipRow(WorkspaceRole.MEMBER, 'kc-paused', MembershipStatus.SUSPENDED),
        },
      });
      const rows = await svc.listMembers(owner, WS);
      const keys = rows.map((r) => r.userKey);
      expect(keys).toContain('kc-member');
      // SUSPENDED members stay listed (they are resumed from this list).
      expect(keys).toContain('kc-paused');
      expect(keys).not.toContain('kc-gone');
      // The query itself excludes REVOKED, not just the projection.
      expect((prisma.membership as any).findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { workspaceId: WS, status: { not: MembershipStatus.REVOKED } },
        }),
      );
    });

    it('lists members and token counts for an owner', async () => {
      const { svc, prisma } = make({
        membershipByKey: {
          'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
          'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member'),
          'invite:abc': membershipRow(WorkspaceRole.VIEWER, 'invite:abc'),
        },
      });
      (prisma.user as any).findMany.mockResolvedValue([
        {
          id: 'u-member',
          keycloakId: 'kc-member',
          email: 'member@example.com',
          firstName: 'Mem',
          lastName: 'Ber',
        },
      ]);
      (prisma.personalAccessToken as any).groupBy
        .mockResolvedValueOnce([
          { userId: 'u-member', workspaceId: WS, _count: { _all: 3 } },
          { userId: 'u-member', workspaceId: null, _count: { _all: 1 } },
        ])
        .mockResolvedValueOnce([{ userId: 'u-member', workspaceId: WS, _count: { _all: 2 } }]);

      const rows = await svc.listMembers(owner, WS);
      const real = rows.find((r) => r.userKey === 'kc-member');
      const invite = rows.find((r) => r.userKey === 'invite:abc');
      expect(real?.pending).toBe(false);
      expect(real?.user?.name).toBe('Mem Ber');
      expect(real?.liveTokenCount).toBe(2);
      expect(real?.boundTokenCount).toBe(3);
      expect(real?.removalTokenCount).toBe(4);
      expect(invite?.liveTokenCount).toBe(0);
      expect(invite?.pending).toBe(true);
      expect(invite?.user).toBeNull();
    });

    it('omits token counts and skips token queries for a non-owner', async () => {
      const { svc, prisma } = make({
        membershipByKey: { 'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member') },
      });
      (prisma.user as any).findMany.mockResolvedValue([member]);

      const rows = await svc.listMembers(member, WS);
      expect(rows[0]).not.toHaveProperty('liveTokenCount');
      expect(rows[0]).not.toHaveProperty('boundTokenCount');
      expect(rows[0]).not.toHaveProperty('removalTokenCount');
      expect((prisma.personalAccessToken as any).groupBy).not.toHaveBeenCalled();
    });

    it('excludes legacy tokens from the removal count when another active workspace remains', async () => {
      const original = process.env.PROJECT_OPS_TENANCY_ENABLED;
      process.env.PROJECT_OPS_TENANCY_ENABLED = 'true';
      try {
        const row = membershipRow(WorkspaceRole.MEMBER, 'kc-member');
        const { svc, prisma } = make({
          membershipByKey: {
            'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
            'kc-member': row,
          },
        });
        (prisma.membership as any).findMany
          .mockResolvedValueOnce([row])
          .mockResolvedValueOnce([
            { userKey: 'kc-member', workspaceId: 'other', status: MembershipStatus.ACTIVE },
          ]);
        (prisma.user as any).findMany.mockResolvedValue([
          {
            id: 'u-member',
            keycloakId: 'kc-member',
            email: 'member@example.com',
            firstName: 'Mem',
            lastName: 'Ber',
          },
        ]);
        (prisma.personalAccessToken as any).groupBy
          .mockResolvedValueOnce([
            { userId: 'u-member', workspaceId: WS, _count: { _all: 1 } },
            { userId: 'u-member', workspaceId: null, _count: { _all: 2 } },
          ])
          .mockResolvedValueOnce([{ userId: 'u-member', workspaceId: WS, _count: { _all: 1 } }]);
        const listed = await svc.listMembers(owner, WS);
        const counted = listed.find((m) => m.userKey === 'kc-member');
        expect(counted?.liveTokenCount).toBe(1);
        expect(counted?.removalTokenCount).toBe(1);
      } finally {
        if (original === undefined) delete process.env.PROJECT_OPS_TENANCY_ENABLED;
        else process.env.PROJECT_OPS_TENANCY_ENABLED = original;
      }
    });
  });

  describe('addMember (manage authz + invite mechanism)', () => {
    it('403s a non-owner/non-admin (a MEMBER)', async () => {
      const { svc } = make({
        membershipByKey: { 'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member') },
      });
      await expect(
        svc.addMember(member, WS, { email: 'new@example.com', role: WorkspaceRole.MEMBER }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('lets an ADMIN add an EXISTING user → creates an ACTIVE membership on their keycloakId', async () => {
      const { svc, prisma } = make({
        membershipByKey: { 'kc-admin': membershipRow(WorkspaceRole.ADMIN, 'kc-admin') },
        userByEmail: {
          'new@example.com': { id: 'u-new', email: 'new@example.com', keycloakId: 'kc-new' },
        },
      });

      const result = await svc.addMember(admin, WS, {
        email: 'New@EXAMPLE.COM',
        role: WorkspaceRole.MEMBER,
      });
      // PO-1: same answer as an unknown email; no account-existence oracle.
      expect(result).toEqual({ kind: 'pending', status: 'pending' });
      const createArg = (prisma.membership as any).create.mock.calls[0][0];
      expect(createArg.data.userKey).toBe('kc-new');
      expect(createArg.data.status).toBe(MembershipStatus.ACTIVE);
      expect(createArg.data.role).toBe(WorkspaceRole.MEMBER);
      expect((prisma.membership as any).upsert).not.toHaveBeenCalled();
    });

    // Review 219dcb63 finding 3: re-adding by e-mail used to overwrite the role.
    function noMembershipWrites(prisma: PrismaService) {
      const m = prisma.membership as any;
      for (const write of [m.upsert, m.update, m.updateMany, m.create]) {
        expect(write).not.toHaveBeenCalled();
      }
    }

    it('answers 409 for an existing ACTIVE OWNER and leaves them OWNER (the sole owner too)', async () => {
      const owner2 = { id: 'u-owner2', email: 'owner2@example.com', keycloakId: 'kc-owner2' };
      for (const [caller, callerKey] of [
        [owner, 'kc-owner'],
        [admin, 'kc-admin'],
      ] as const) {
        const { svc, prisma } = make({
          membershipByKey: {
            [callerKey]: membershipRow(
              callerKey === 'kc-owner' ? WorkspaceRole.OWNER : WorkspaceRole.ADMIN,
              callerKey,
            ),
            'kc-owner2': membershipRow(WorkspaceRole.OWNER, 'kc-owner2'),
          },
          ownerCount: 1,
          userByEmail: { 'owner2@example.com': owner2, 'owner@example.com': owner },
        });
        for (const role of [WorkspaceRole.MEMBER, WorkspaceRole.GUEST, WorkspaceRole.ADMIN]) {
          await expect(
            svc.addMember(caller, WS, { email: 'OWNER2@example.com', role }),
          ).rejects.toThrow(ConflictException);
        }
        noMembershipWrites(prisma);
      }
    });

    it('an OWNER cannot demote themselves through add either', async () => {
      const { svc, prisma } = make({
        membershipByKey: { 'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner') },
        ownerCount: 1,
        userByEmail: { 'owner@example.com': owner },
      });
      await expect(
        svc.addMember(owner, WS, { email: 'owner@example.com', role: WorkspaceRole.GUEST }),
      ).rejects.toThrow(ConflictException);
      noMembershipWrites(prisma);
    });

    it('answers 409 for any existing ACTIVE member, even with the same role', async () => {
      for (const role of [WorkspaceRole.MEMBER, WorkspaceRole.MANAGER]) {
        const { svc, prisma } = make({
          membershipByKey: {
            'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
            'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member'),
          },
          userByEmail: { 'member@example.com': member },
        });
        await expect(
          svc.addMember(owner, WS, { email: 'member@example.com', role }),
        ).rejects.toThrow(/already a member.*change role/);
        noMembershipWrites(prisma);
      }
    });

    it('reactivates a REVOKED member with the requested role, only while still REVOKED', async () => {
      const { svc, prisma, audit } = make({
        membershipByKey: {
          'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
          'kc-member': membershipRow(WorkspaceRole.ADMIN, 'kc-member', MembershipStatus.REVOKED),
        },
        userByEmail: { 'member@example.com': member },
      });
      (prisma.membership as any).findUniqueOrThrow.mockResolvedValueOnce(
        membershipRow(WorkspaceRole.VIEWER, 'kc-member'),
      );
      const res = await svc.addMember(owner, WS, {
        email: 'member@example.com',
        role: WorkspaceRole.VIEWER,
      });
      expect(res).toEqual({ kind: 'pending', status: 'pending' });
      expect((prisma.membership as any).updateMany).toHaveBeenCalledWith({
        where: { userKey: 'kc-member', workspaceId: WS, status: MembershipStatus.REVOKED },
        // POREM-R3-1: the explicit add clears revokedAt in the same statement.
        data: { role: WorkspaceRole.VIEWER, status: MembershipStatus.ACTIVE, revokedAt: null },
      });
      expect((prisma.membership as any).upsert).not.toHaveBeenCalled();
      expect((prisma.membership as any).create).not.toHaveBeenCalled();
      expect((audit as any).log).toHaveBeenCalledWith(
        expect.objectContaining({
          details: expect.objectContaining({ mode: 'reactivated-user' }),
        }),
      );
    });

    it('answers 409 when the REVOKED row changed before the reactivation landed', async () => {
      const { svc, prisma } = make({
        membershipByKey: {
          'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
          'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member', MembershipStatus.REVOKED),
        },
        userByEmail: { 'member@example.com': member },
      });
      (prisma.membership as any).updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(
        svc.addMember(owner, WS, { email: 'member@example.com', role: WorkspaceRole.MEMBER }),
      ).rejects.toThrow(ConflictException);
    });

    it('answers 409 when a membership was created meanwhile (unique violation)', async () => {
      const { svc, prisma } = make({
        membershipByKey: { 'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner') },
        userByEmail: { 'member@example.com': member },
      });
      (prisma.membership as any).create.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'x' }),
      );
      await expect(
        svc.addMember(owner, WS, { email: 'member@example.com', role: WorkspaceRole.MEMBER }),
      ).rejects.toThrow(ConflictException);
    });

    it('does not reactivate a paused member through add', async () => {
      const { svc, prisma } = make({
        membershipByKey: {
          'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
          'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member', MembershipStatus.SUSPENDED),
        },
        userByEmail: { 'member@example.com': member },
      });
      await expect(
        svc.addMember(owner, WS, { email: 'member@example.com', role: WorkspaceRole.MEMBER }),
      ).rejects.toThrow(BadRequestException);
      noMembershipWrites(prisma);
    });

    it('answers an unknown email exactly like an existing one (PO-1) and writes nothing', async () => {
      const { svc: service, prisma } = make({
        membershipByKey: { 'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner') },
      });
      await expect(
        service.addMember(owner, WS, { email: 'new@example.com', role: WorkspaceRole.MEMBER }),
      ).resolves.toEqual({ kind: 'pending', status: 'pending' });
      expect(prisma.membership.upsert).not.toHaveBeenCalled();
      expect((prisma.membership as any).create).not.toHaveBeenCalled();
    });

    it('refuses to grant OWNER via the share path', async () => {
      const { svc } = make({
        membershipByKey: { 'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner') },
      });
      await expect(
        svc.addMember(owner, WS, { email: 'new@example.com', role: WorkspaceRole.OWNER }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('updateMemberRole (OWNER only + last-owner)', () => {
    it('403s an ADMIN (manage-role is OWNER-only)', async () => {
      const { svc } = make({
        membershipByKey: {
          'kc-admin': membershipRow(WorkspaceRole.ADMIN, 'kc-admin'),
          'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member'),
        },
      });
      await expect(
        svc.updateMemberRole(admin, WS, 'kc-member', WorkspaceRole.MANAGER),
      ).rejects.toThrow(ForbiddenException);
    });

    it('blocks demoting the LAST owner', async () => {
      const { svc } = make({
        membershipByKey: { 'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner') },
        ownerCount: 1,
      });
      await expect(
        svc.updateMemberRole(owner, WS, 'kc-owner', WorkspaceRole.MEMBER),
      ).rejects.toThrow(BadRequestException);
    });

    it('allows demoting an owner when another owner remains', async () => {
      const { svc, prisma } = make({
        membershipByKey: {
          'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
          'kc-owner2': membershipRow(WorkspaceRole.OWNER, 'kc-owner2'),
        },
        ownerCount: 2,
      });
      const res = await svc.updateMemberRole(owner, WS, 'kc-owner2', WorkspaceRole.MANAGER);
      expect(res.role).toBe(WorkspaceRole.MANAGER);
      expect((prisma.membership as any).update).toHaveBeenCalled();
    });

    it('promotes a member to OWNER (co-owner)', async () => {
      const { svc } = make({
        membershipByKey: {
          'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
          'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member'),
        },
      });
      const res = await svc.updateMemberRole(owner, WS, 'kc-member', WorkspaceRole.OWNER);
      expect(res.role).toBe(WorkspaceRole.OWNER);
    });

    it('404s an unknown target member', async () => {
      const { svc } = make({
        membershipByKey: { 'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner') },
      });
      await expect(
        svc.updateMemberRole(owner, WS, 'kc-nobody', WorkspaceRole.MEMBER),
      ).rejects.toThrow(NotFoundException);
    });

    it('sets a member to GUEST (the role that sees only their projects)', async () => {
      const { svc, prisma } = make({
        membershipByKey: {
          'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
          'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member'),
        },
      });
      const res = await svc.updateMemberRole(owner, WS, 'kc-member', WorkspaceRole.GUEST);
      expect(res.role).toBe(WorkspaceRole.GUEST);
      expect((prisma.membership as any).update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { role: WorkspaceRole.GUEST } }),
      );
    });

    it('still protects the last owner when the new role is GUEST', async () => {
      const { svc } = make({
        membershipByKey: { 'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner') },
        ownerCount: 1,
      });
      await expect(
        svc.updateMemberRole(owner, WS, 'kc-owner', WorkspaceRole.GUEST),
      ).rejects.toThrow(BadRequestException);
    });

    it('ranks GUEST below every other role, so a guest never passes a role gate', () => {
      for (const role of [
        WorkspaceRole.VIEWER,
        WorkspaceRole.MEMBER,
        WorkspaceRole.MANAGER,
        WorkspaceRole.ADMIN,
        WorkspaceRole.OWNER,
      ]) {
        expect(WorkspacesService.rank(WorkspaceRole.GUEST)).toBeLessThan(
          WorkspacesService.rank(role),
        );
      }
    });
  });

  describe('removeMember (OWNER only + last-owner)', () => {
    it('403s a non-owner', async () => {
      const { svc } = make({
        membershipByKey: {
          'kc-admin': membershipRow(WorkspaceRole.ADMIN, 'kc-admin'),
          'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member'),
        },
      });
      await expect(svc.removeMember(admin, WS, 'kc-member')).rejects.toThrow(ForbiddenException);
    });

    it('blocks removing the LAST owner', async () => {
      const { svc } = make({
        membershipByKey: { 'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner') },
        ownerCount: 1,
      });
      await expect(svc.removeMember(owner, WS, 'kc-owner')).rejects.toThrow(BadRequestException);
    });

    it('removes a regular member: the row stays as a REVOKED tombstone, never deleted', async () => {
      const { svc, prisma, membershipByKey } = make({
        membershipByKey: {
          'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
          'kc-member': { ...membershipRow(WorkspaceRole.MEMBER, 'kc-member'), isDefault: true },
        },
      });
      const res = await svc.removeMember(owner, WS, 'kc-member');
      expect(res.removed).toBe(true);
      expect(res.tokensRevoked).toBe(0);
      // REM-1: the row is NOT deleted — it becomes a REVOKED tombstone and
      // stops being the user's default, so no sign-in path can re-grant it.
      // POREM-R3-1: the tombstone write is one raw statement that also stamps
      // revokedAt with the database clock.
      expect((prisma.membership as any).deleteMany).not.toHaveBeenCalled();
      expect((prisma as any).$executeRaw).toHaveBeenCalled();
      // The row itself: still present, REVOKED, no longer the default, with
      // the moment of removal recorded.
      expect(membershipByKey['kc-member']).toMatchObject({
        status: MembershipStatus.REVOKED,
        isDefault: false,
        revokedAt: expect.any(Date),
      });
    });

    it('a second removal of the same member answers 404, as a deleted row did', async () => {
      const { svc } = make({
        membershipByKey: {
          'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
          'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member'),
        },
      });
      await expect(svc.removeMember(owner, WS, 'kc-member')).resolves.toBeDefined();
      // The tombstone row is still returned by findUnique; removal must still
      // refuse it so the HTTP answer for a repeat call is unchanged (404).
      await expect(svc.removeMember(owner, WS, 'kc-member')).rejects.toThrow(NotFoundException);
    });

    it('PO-REMOVE-4: remove then re-add by an admin flips the tombstone back to ACTIVE', async () => {
      const { svc, membershipByKey } = make({
        membershipByKey: {
          'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
          'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member'),
        },
        ownerCount: 2,
        userByEmail: { 'member@example.com': { id: 'u-member', keycloakId: 'kc-member' } },
      });
      await svc.removeMember(owner, WS, 'kc-member');
      expect(membershipByKey['kc-member'].status).toBe(MembershipStatus.REVOKED);

      await expect(
        svc.addMember(owner, WS, { email: 'member@example.com', role: WorkspaceRole.MANAGER }),
      ).resolves.toBeDefined();

      // POREM-R3-1: the explicit add clears revokedAt in the same statement.
      expect(membershipByKey['kc-member']).toMatchObject({
        status: MembershipStatus.ACTIVE,
        role: WorkspaceRole.MANAGER,
        revokedAt: null,
      });
    });

    it("revokes the removed member's tokens for this workspace in the same transaction", async () => {
      const memberUser = { id: 'u-member', keycloakId: 'kc-member' };
      const { svc, prisma, audit } = make({
        membershipByKey: {
          'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
          'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member'),
        },
      });
      (prisma.user as any).findFirst = jest.fn().mockResolvedValue(memberUser);
      (prisma.personalAccessToken as any).updateMany.mockResolvedValue({ count: 2 });

      await svc.removeMember(owner, WS, 'kc-member');

      expect((prisma as any).$transaction).toHaveBeenCalledTimes(1);
      expect((prisma.personalAccessToken as any).updateMany).toHaveBeenCalledWith({
        where: {
          userId: 'u-member',
          revokedAt: null,
          OR: [{ workspaceId: WS }, { workspaceId: null }],
        },
        data: { revokedAt: expect.any(Date) },
      });
      expect((audit as any).log).toHaveBeenCalledWith(
        expect.objectContaining({ details: expect.objectContaining({ tokensRevoked: 2 }) }),
      );
    });

    it('PO-REMOVE-2B: removal revokes the removed member pending invitation for this workspace', async () => {
      const { svc, prisma, invitations } = make({
        membershipByKey: {
          'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
          'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member'),
        },
        invitations: [
          { id: 'inv-member', workspaceId: WS, email: 'member@example.com', status: 'pending' },
          { id: 'inv-other', workspaceId: 'ws-2', email: 'member@example.com', status: 'pending' },
        ],
      });
      (prisma.user as any).findFirst = jest.fn().mockResolvedValue({
        id: 'u-member',
        email: 'member@example.com',
        keycloakId: 'kc-member',
      });

      await svc.removeMember(owner, WS, 'kc-member');

      expect(invitations.find((i) => i.id === 'inv-member')?.status).toBe('revoked');
      expect(invitations.find((i) => i.id === 'inv-other')?.status).toBe('pending');
    });

    it('removes a pending invite', async () => {
      const { svc, prisma } = make({
        membershipByKey: {
          'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
          'invite:tok': membershipRow(WorkspaceRole.VIEWER, 'invite:tok'),
        },
      });
      const res = await svc.removeMember(owner, WS, 'invite:tok');
      expect(res.removed).toBe(true);
      // A revoked invite is a tombstone too: the token can never resolve again
      // (clientSignup reads invite rows with status ACTIVE only).
      expect((prisma.membership as any).deleteMany).not.toHaveBeenCalled();
      expect((prisma as any).$executeRaw).toHaveBeenCalled();
    });
  });

  describe('every path that can remove a usable owner locks, counts and writes in one transaction', () => {
    const lockedThenWrote = (prisma: any, write: jest.Mock, locks = 1) => {
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(locks);
      expect(prisma.user.count).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledTimes(1);
      const [lock] = prisma.$queryRaw.mock.invocationCallOrder;
      const [count] = prisma.user.count.mock.invocationCallOrder;
      const [wrote] = write.mock.invocationCallOrder;
      expect(lock).toBeLessThan(count);
      expect(count).toBeLessThan(wrote);
      expect(String(prisma.$queryRaw.mock.calls[0][0])).toMatch(/FOR UPDATE/);
    };
    const twoOwners = () => ({
      'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
      'kc-owner2': membershipRow(WorkspaceRole.OWNER, 'kc-owner2'),
    });

    it('demote', async () => {
      const { svc, prisma } = make({ membershipByKey: twoOwners(), ownerCount: 2 });
      await svc.updateMemberRole(owner, WS, 'kc-owner2', WorkspaceRole.MEMBER);
      lockedThenWrote(prisma, (prisma.membership as any).update);
    });

    it('promotion to OWNER needs no lock', async () => {
      const { svc, prisma } = make({
        membershipByKey: {
          'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
          'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member'),
        },
      });
      await svc.updateMemberRole(owner, WS, 'kc-member', WorkspaceRole.OWNER);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect((prisma.membership as any).update).toHaveBeenCalledTimes(1);
    });

    it('pause', async () => {
      const { svc, prisma } = make({ membershipByKey: twoOwners(), ownerCount: 2 });
      await svc.setMemberPaused(owner, WS, 'kc-owner2', true);
      lockedThenWrote(prisma, (prisma.membership as any).update);
    });

    it('remove', async () => {
      const { svc, prisma } = make({ membershipByKey: twoOwners(), ownerCount: 2 });
      await svc.removeMember(owner, WS, 'kc-owner2');
      // POREM-R3-1: the removal write is the raw tombstone UPDATE. POREM-N1:
      // a second lock statement, on the removed member's own row, comes
      // after the owner-row lock and BEFORE the stamp (a stamp computed
      // before a lock wait is older than what was committed during the wait).
      lockedThenWrote(prisma, (prisma as any).$executeRaw, 2);
      const locks = (prisma as any).$queryRaw as jest.Mock;
      const [ownerLock, rowLock] = locks.mock.invocationCallOrder;
      const [stamp] = (prisma as any).$executeRaw.mock.invocationCallOrder;
      expect(ownerLock).toBeLessThan(rowLock);
      expect(rowLock).toBeLessThan(stamp);
      expect(String(locks.mock.calls[1][0])).toMatch(
        /FROM memberships[\s\S]*"userKey" =[\s\S]*FOR UPDATE/,
      );
    });

    it('the sole usable owner is refused on every one of them, with no write', async () => {
      for (const run of [
        (svc: WorkspacesService) =>
          svc.updateMemberRole(owner, WS, 'kc-owner', WorkspaceRole.ADMIN),
        (svc: WorkspacesService) => svc.setMemberPaused(owner, WS, 'kc-owner', true),
        (svc: WorkspacesService) => svc.removeMember(owner, WS, 'kc-owner'),
      ]) {
        const { svc, prisma } = make({
          membershipByKey: { 'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner') },
          ownerCount: 1,
        });
        await expect(run(svc)).rejects.toThrow(BadRequestException);
        expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
        expect((prisma.membership as any).update).not.toHaveBeenCalled();
        expect((prisma.membership as any).deleteMany).not.toHaveBeenCalled();
      }
    });
  });

  describe('pause and resume', () => {
    const rows = {
      'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
      'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member'),
    };

    it.each([true, false])(
      'refuses non-H1 pause=%s before a membership read or write',
      async (paused) => {
        jest
          .spyOn(requestContext, 'getStore')
          .mockReturnValue({ request: { callerClass: 'H-OTHER' } as any });
        const { svc, prisma } = make({ membershipByKey: rows });
        await expect(svc.setMemberPaused(owner, WS, 'kc-member', paused)).rejects.toThrow(
          'only allowed from the Project-Ops web app',
        );
        expect((prisma.membership as any).findUnique).not.toHaveBeenCalled();
        expect((prisma.membership as any).update).not.toHaveBeenCalled();
        expect((prisma.membership as any).updateMany).not.toHaveBeenCalled();
      },
    );

    it('refuses a non-owner and the last active owner', async () => {
      const { svc } = make({
        membershipByKey: {
          ...rows,
          'kc-admin': membershipRow(WorkspaceRole.ADMIN, 'kc-admin'),
        },
      });
      await expect(svc.setMemberPaused(admin, WS, 'kc-member', true)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(svc.setMemberPaused(owner, WS, 'kc-owner', true)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('refuses a pending invite', async () => {
      const { svc } = make({ membershipByKey: rows });
      await expect(svc.setMemberPaused(owner, WS, 'invite:token', true)).rejects.toThrow(
        BadRequestException,
      );
      await expect(svc.setMemberPaused(owner, WS, 'invite:token', false)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('pauses and resumes without revoking a token and audits both', async () => {
      const { svc, prisma, audit } = make({ membershipByKey: rows });
      const gate = new MembershipService(prisma, {
        get: (key: string, fallback?: unknown) =>
          key === 'PROJECT_OPS_TENANCY_ENABLED' ? 'true' : fallback,
      } as unknown as ConfigService);
      (prisma.membership as any).findMany.mockImplementation(({ where }: any) =>
        Promise.resolve(
          Object.values(rows).filter(
            (row) => row.userKey === where.userKey && row.status === where.status,
          ),
        ),
      );
      (prisma.membership as any).update.mockImplementation(({ where, data }: any) => {
        Object.assign(rows[where.userKey_workspaceId.userKey as 'kc-member'], data);
        return Promise.resolve(rows[where.userKey_workspaceId.userKey as 'kc-member']);
      });
      await expect(gate.resolveAndAuthorize(member, WS)).resolves.toBe(WS);
      expect((await svc.setMemberPaused(owner, WS, 'kc-member', true)).status).toBe(
        MembershipStatus.SUSPENDED,
      );
      await expect(gate.resolveAndAuthorize(member, WS)).rejects.toThrow(ForbiddenException);
      expect((await svc.setMemberPaused(owner, WS, 'kc-member', false)).status).toBe(
        MembershipStatus.ACTIVE,
      );
      await expect(gate.resolveAndAuthorize(member, WS)).resolves.toBe(WS);
      expect((prisma.personalAccessToken as any).updateMany).not.toHaveBeenCalled();
      expect((audit as any).log).toHaveBeenCalledTimes(2);
    });

    it('PO-REMOVE-2D: a resume that lost the race to a removal answers conflict, not ACTIVE', async () => {
      const { svc, prisma } = make({
        membershipByKey: {
          'kc-owner': membershipRow(WorkspaceRole.OWNER, 'kc-owner'),
          'kc-member': membershipRow(WorkspaceRole.MEMBER, 'kc-member', MembershipStatus.SUSPENDED),
        },
      });
      // The read above sees SUSPENDED; by the time the conditional write runs a
      // removal has committed REVOKED, so the SUSPENDED-conditional updateMany
      // matches nothing. The resume must refuse rather than resurrect the row.
      (prisma.membership as any).updateMany = jest.fn().mockResolvedValue({ count: 0 });
      await expect(svc.setMemberPaused(owner, WS, 'kc-member', false)).rejects.toThrow(
        ConflictException,
      );
    });
  });
});

// Existing service cases exercise an authenticated Project-Ops web session.
beforeEach(() =>
  jest.spyOn(requestContext, 'getStore').mockReturnValue({ request: { callerClass: 'H1' } as any }),
);
afterEach(() => jest.restoreAllMocks());
