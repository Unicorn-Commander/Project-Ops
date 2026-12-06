import { ForbiddenException } from '@nestjs/common';
import { ProblemDocumentException } from '../http/problem-document';
import { ConfigService } from '@nestjs/config';
import { Membership, MembershipStatus, User, WorkspaceRole } from '@prisma/client';
import {
  MembershipService,
  UNNAMED_WORKSPACE_DISPLAY_NAME,
  selectEffectiveWorkspace,
  workspaceNeedsName,
} from './membership.service';
import { OwnershipReconcileException } from './ownership-reconcile.exception';
import { PrismaService } from '../../prisma/prisma.service';
import { withWorkspaceLockDouble } from '../../test-compat/workspace-lock-double';
import { __resetAccessListCacheForTests } from '../../auth/access-list';

const ORIGINAL_ACCESS_LIST = process.env.PROJECT_OPS_ACCESS_LIST;

const BOOTSTRAP = '0190a000-7e57-7000-8000-00000000b007';

/**
 * MembershipService is the workspace-access gate (SUITE-IDENTITY §D5). The
 * load-bearing guarantees pinned here:
 *   - Flag OFF (default) => total no-op: resolves to default, never throws,
 *     never touches membership. (Rollout-safety: nothing breaks today.)
 *   - Flag ON => membership gates: 403 without a membership; allow-listed
 *     users are seeded JIT into the bootstrap workspace; requested workspace
 *     must be one the user belongs to.
 */
describe('MembershipService', () => {
  const owner = {
    id: 'local-owner',
    email: 'owner@example.com',
    keycloakId: 'kc-owner-sub',
  } as User;

  const stranger = {
    id: 'local-stranger',
    email: 'stranger@example.net',
    keycloakId: 'kc-stranger-sub',
  } as User;

  function make(env: Record<string, string | undefined>, prismaMock: any) {
    const config = {
      get: (k: string, def?: unknown) => (k in env ? env[k] : def),
    } as unknown as ConfigService;
    return new MembershipService(withWorkspaceLockDouble(prismaMock) as PrismaService, config);
  }

  beforeEach(() => {
    __resetAccessListCacheForTests();
    process.env.PROJECT_OPS_ACCESS_LIST = 'owner@example.com:ADMIN';
  });

  afterEach(() => {
    if (ORIGINAL_ACCESS_LIST === undefined) delete process.env.PROJECT_OPS_ACCESS_LIST;
    else process.env.PROJECT_OPS_ACCESS_LIST = ORIGINAL_ACCESS_LIST;
    __resetAccessListCacheForTests();
  });

  describe('selectEffectiveWorkspace', () => {
    it('uses the bootstrap workspace when tenancy is disabled', () => {
      expect(
        selectEffectiveWorkspace(
          [
            {
              workspaceId: 'entitled',
              status: MembershipStatus.ACTIVE,
              isDefault: true,
              createdAt: new Date('2026-01-01'),
            },
          ],
          false,
          BOOTSTRAP,
          'entitled',
        ),
      ).toBe(BOOTSTRAP);
    });

    it('uses createdAt order when active memberships have no default', () => {
      expect(
        selectEffectiveWorkspace(
          [
            {
              workspaceId: 'newer',
              status: MembershipStatus.ACTIVE,
              isDefault: false,
              createdAt: new Date('2026-01-02'),
            },
            {
              workspaceId: 'older',
              status: MembershipStatus.ACTIVE,
              isDefault: false,
              createdAt: new Date('2026-01-01'),
            },
          ],
          true,
          BOOTSTRAP,
        ),
      ).toBe('older');
    });

    it('counts a membership created by this transaction as the effective default', () => {
      expect(selectEffectiveWorkspace([], true, BOOTSTRAP, 'entitled')).toBe('entitled');
    });

    it('keeps the oldest no-default membership ahead of a new entitlement membership', () => {
      expect(
        selectEffectiveWorkspace(
          [
            {
              workspaceId: 'older',
              status: MembershipStatus.ACTIVE,
              isDefault: false,
              createdAt: new Date('2026-01-01'),
            },
          ],
          true,
          BOOTSTRAP,
          'entitled',
        ),
      ).toBe('older');
    });

    it('does not treat an invitation-only target as a membership', () => {
      expect(selectEffectiveWorkspace([], true, BOOTSTRAP)).toBe(BOOTSTRAP);
    });
  });

  describe('flag OFF (default)', () => {
    const prisma = { membership: {}, workspace: {} };

    it('resolveAndAuthorize returns the requested workspace without a membership check', async () => {
      const svc = make({ DEFAULT_WORKSPACE_ID: BOOTSTRAP }, prisma);
      await expect(svc.resolveAndAuthorize(owner, 'W-requested')).resolves.toBe('W-requested');
    });

    it('resolveAndAuthorize falls back to the default workspace when none requested', async () => {
      const svc = make({ DEFAULT_WORKSPACE_ID: BOOTSTRAP }, prisma);
      await expect(svc.resolveAndAuthorize(owner, null)).resolves.toBe(BOOTSTRAP);
    });

    it('never throws for a non-allow-listed user when the flag is off', async () => {
      const svc = make({ DEFAULT_WORKSPACE_ID: BOOTSTRAP }, prisma);
      await expect(svc.resolveAndAuthorize(stranger, null)).resolves.toBe(BOOTSTRAP);
    });
  });

  describe('flag ON', () => {
    const ON = { PROJECT_OPS_TENANCY_ENABLED: 'true', DEFAULT_WORKSPACE_ID: BOOTSTRAP };

    it('403s a user with no active membership (non-allow-listed, no seed)', async () => {
      const prisma = {
        membership: {
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn().mockResolvedValue([]),
        },
        workspace: { findUnique: jest.fn().mockResolvedValue({ id: BOOTSTRAP }) },
      };
      const svc = make(ON, prisma);
      await expect(svc.resolveAndAuthorize(stranger, null)).rejects.toThrow(ForbiddenException);
      // stranger is not allow-listed, so no membership is created.
      expect(prisma.membership.findMany).toHaveBeenCalled();
    });

    it('does not bootstrap an owner when the access list is missing', async () => {
      delete process.env.PROJECT_OPS_ACCESS_LIST;
      const prisma = {
        membership: {
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn().mockResolvedValue([]),
          upsert: jest.fn(),
        },
        workspace: { findUnique: jest.fn().mockResolvedValue({ id: BOOTSTRAP }) },
      };
      await expect(make(ON, prisma).resolveAndAuthorize(owner, null)).rejects.toThrow(
        ForbiddenException,
      );
      expect(prisma.membership.upsert).not.toHaveBeenCalled();
    });

    it('seeds an allow-listed user JIT, then resolves their default workspace', async () => {
      const created = {
        userKey: 'kc-owner-sub',
        workspaceId: BOOTSTRAP,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
        isDefault: true,
      };
      const prisma = {
        membership: {
          findFirst: jest.fn().mockResolvedValue(null), // no existing membership -> seed path
          upsert: jest.fn().mockResolvedValue(created),
          // after seeding, listActiveMemberships returns the seeded row
          findMany: jest.fn().mockResolvedValue([created]),
        },
        workspace: { findUnique: jest.fn().mockResolvedValue({ id: BOOTSTRAP }) },
      };
      const svc = make(ON, prisma);
      await expect(svc.resolveAndAuthorize(owner, null)).resolves.toBe(BOOTSTRAP);
      expect(prisma.membership.upsert).toHaveBeenCalledTimes(1);
      const arg = prisma.membership.upsert.mock.calls[0][0];
      expect(arg.create.role).toBe(WorkspaceRole.OWNER); // ADMIN -> OWNER
      expect(arg.create.userKey).toBe('kc-owner-sub'); // keyed by keycloakId/sub
    });

    it('PO-REMOVE-3: never re-seeds an allow-listed user with a REVOKED row in the bootstrap workspace', async () => {
      // Zero ACTIVE rows + a REVOKED tombstone + an allow-listed email: the
      // allow-list is a seeding convenience, NOT an override of a removal.
      const revoked = {
        userKey: 'kc-owner-sub',
        workspaceId: BOOTSTRAP,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.REVOKED,
        isDefault: false,
      };
      const prisma = {
        membership: {
          findFirst: jest.fn(async ({ where }: any) =>
            where.status === MembershipStatus.REVOKED && where.workspaceId === BOOTSTRAP
              ? revoked
              : null,
          ),
          upsert: jest.fn(),
          findMany: jest.fn().mockResolvedValue([]),
        },
        workspace: { findUnique: jest.fn().mockResolvedValue({ id: BOOTSTRAP }) },
      };
      const svc = make(ON, prisma);
      await expect(svc.resolveAndAuthorize(owner, null)).rejects.toThrow(ForbiddenException);
      expect(prisma.membership.upsert).not.toHaveBeenCalled();
    });

    it('POREM-FU-G: a REVOKED row in another workspace does not suppress the allow-list seed', async () => {
      // The existing-membership check must look only at non-revoked rows. A
      // revoked tombstone in workspace X must not block seeding into the
      // bootstrap workspace for an allow-listed user.
      const revokedElsewhere = {
        userKey: 'kc-owner-sub',
        workspaceId: 'other-ws',
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.REVOKED,
        isDefault: false,
      };
      const seeded = {
        userKey: 'kc-owner-sub',
        workspaceId: BOOTSTRAP,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
        isDefault: true,
      };
      const prisma = {
        membership: {
          findFirst: jest.fn(async ({ where }: any) => {
            if (where.status === MembershipStatus.REVOKED && where.workspaceId === BOOTSTRAP) {
              return null; // no revocation in bootstrap
            }
            if (where.status?.not === MembershipStatus.REVOKED) {
              return null; // no non-revoked membership yet
            }
            return revokedElsewhere;
          }),
          upsert: jest.fn().mockResolvedValue(seeded),
          findMany: jest.fn().mockResolvedValue([seeded]),
        },
        workspace: { findUnique: jest.fn().mockResolvedValue({ id: BOOTSTRAP }) },
      };
      const svc = make(ON, prisma);
      await expect(svc.resolveAndAuthorize(owner, null)).resolves.toBe(BOOTSTRAP);
      expect(prisma.membership.upsert).toHaveBeenCalledTimes(1);
    });

    it('403s when the requested workspace is not one the user belongs to', async () => {
      const member = {
        userKey: 'kc-owner-sub',
        workspaceId: BOOTSTRAP,
        status: MembershipStatus.ACTIVE,
        isDefault: true,
      };
      const prisma = {
        membership: {
          findFirst: jest.fn().mockResolvedValue(member), // already has membership, skip seed
          findMany: jest.fn().mockResolvedValue([member]),
        },
        workspace: { findUnique: jest.fn().mockResolvedValue({ id: BOOTSTRAP }) },
      };
      const svc = make(ON, prisma);
      await expect(svc.resolveAndAuthorize(owner, 'SOME-OTHER-WS')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('allows the requested workspace when the user is a member of it', async () => {
      const member = {
        userKey: 'kc-owner-sub',
        workspaceId: BOOTSTRAP,
        status: MembershipStatus.ACTIVE,
        isDefault: true,
      };
      const prisma = {
        membership: {
          findFirst: jest.fn().mockResolvedValue(member),
          findMany: jest.fn().mockResolvedValue([member]),
        },
        workspace: { findUnique: jest.fn().mockResolvedValue({ id: BOOTSTRAP }) },
      };
      const svc = make(ON, prisma);
      await expect(svc.resolveAndAuthorize(owner, BOOTSTRAP)).resolves.toBe(BOOTSTRAP);
    });
  });

  describe('listActiveWorkspaces (switcher shape — C2)', () => {
    it('joins memberships to workspace identity in the canonical shape, default-first', async () => {
      // listActiveMemberships already orders isDefault desc, createdAt asc.
      const memberships = [
        {
          userKey: 'kc-owner-sub',
          workspaceId: 'ws-mu',
          role: WorkspaceRole.OWNER,
          status: MembershipStatus.ACTIVE,
          isDefault: true,
        },
        {
          userKey: 'kc-owner-sub',
          workspaceId: 'ws-gfl',
          role: WorkspaceRole.MANAGER,
          status: MembershipStatus.ACTIVE,
          isDefault: false,
        },
      ];
      const findMany = jest.fn().mockImplementation((args: any) =>
        args?.where?.id // workspace.findMany batch lookup
          ? Promise.resolve([
              { id: 'ws-gfl', slug: 'brightwater-labs', displayName: 'Brightwater Labs' },
              { id: 'ws-mu', slug: 'magic-unicorn', displayName: 'Magic Unicorn' },
            ])
          : Promise.resolve(memberships),
      );
      const prisma = {
        membership: { findMany },
        workspace: { findMany },
      };
      // ws-mu is the operator workspace here, so the switcher entry carries
      // isOperator for it alone; ws-gfl is a customer tenant.
      const svc = make({ DEFAULT_WORKSPACE_ID: 'ws-mu' }, prisma);
      const result = await svc.listActiveWorkspaces(owner);
      expect(result).toEqual([
        {
          workspaceId: 'ws-mu',
          slug: 'magic-unicorn',
          displayName: 'Magic Unicorn',
          role: WorkspaceRole.OWNER,
          isDefault: true,
          needsName: false,
          isOperator: true,
        },
        {
          workspaceId: 'ws-gfl',
          slug: 'brightwater-labs',
          displayName: 'Brightwater Labs',
          role: WorkspaceRole.MANAGER,
          isDefault: false,
          needsName: false,
          isOperator: false,
        },
      ]);
    });

    it('returns [] when the user has no active memberships (tenancy-off default)', async () => {
      const findMany = jest.fn().mockResolvedValue([]);
      const prisma = { membership: { findMany }, workspace: { findMany: jest.fn() } };
      const svc = make({ DEFAULT_WORKSPACE_ID: BOOTSTRAP }, prisma);
      await expect(svc.listActiveWorkspaces(owner)).resolves.toEqual([]);
      // no membership rows => never queries workspaces.
      expect(prisma.workspace.findMany).not.toHaveBeenCalled();
    });

    it('drops a suspended or archived workspace from the switcher, including operator', async () => {
      const memberships = [
        {
          userKey: 'kc-owner-sub',
          workspaceId: 'ws-op',
          role: WorkspaceRole.OWNER,
          status: MembershipStatus.ACTIVE,
          isDefault: true,
        },
        {
          userKey: 'kc-owner-sub',
          workspaceId: 'ws-live',
          role: WorkspaceRole.MEMBER,
          status: MembershipStatus.ACTIVE,
          isDefault: false,
        },
        {
          userKey: 'kc-owner-sub',
          workspaceId: 'ws-frozen',
          role: WorkspaceRole.MEMBER,
          status: MembershipStatus.ACTIVE,
          isDefault: false,
        },
      ];
      const prisma = {
        membership: { findMany: jest.fn().mockResolvedValue(memberships) },
        workspace: {
          findMany: jest.fn().mockResolvedValue([
            { id: 'ws-op', slug: 'operator', displayName: 'Operator', status: 'suspended' },
            { id: 'ws-live', slug: 'live', displayName: 'Live', status: 'active' },
            { id: 'ws-frozen', slug: 'frozen', displayName: 'Frozen', status: 'suspended' },
          ]),
        },
      };
      const svc = make({ DEFAULT_WORKSPACE_ID: 'ws-op' }, prisma);
      const result = await svc.listActiveWorkspaces(owner);
      expect(result.map((w) => w.workspaceId)).toEqual(['ws-live']);
    });

    it('drops a membership whose workspace row is not present locally (cannot render a switcher entry)', async () => {
      const membershipFindMany = jest.fn().mockResolvedValue([
        {
          userKey: 'kc-owner-sub',
          workspaceId: 'ws-present',
          role: WorkspaceRole.MEMBER,
          status: MembershipStatus.ACTIVE,
          isDefault: false,
        },
        {
          userKey: 'kc-owner-sub',
          workspaceId: 'ws-orphan',
          role: WorkspaceRole.MEMBER,
          status: MembershipStatus.ACTIVE,
          isDefault: false,
        },
      ]);
      const workspaceFindMany = jest
        .fn()
        .mockResolvedValue([{ id: 'ws-present', slug: 'present', displayName: 'Present WS' }]);
      const prisma = {
        membership: { findMany: membershipFindMany },
        workspace: { findMany: workspaceFindMany },
      };
      const svc = make({ DEFAULT_WORKSPACE_ID: BOOTSTRAP }, prisma);
      const result = await svc.listActiveWorkspaces(owner);
      expect(result).toEqual([
        {
          workspaceId: 'ws-present',
          slug: 'present',
          displayName: 'Present WS',
          role: WorkspaceRole.MEMBER,
          isDefault: false,
          needsName: false,
          isOperator: false,
        },
      ]);
    });
  });

  describe('membershipKey + role mapping', () => {
    it('keys by keycloakId (uchub sub) when present, else local id', () => {
      expect(MembershipService.membershipKey({ id: 'L', keycloakId: 'kc' } as User)).toBe('kc');
      expect(MembershipService.membershipKey({ id: 'L', keycloakId: null } as User)).toBe('L');
    });

    it('maps app roles to canonical suite WorkspaceRoles (SUITE-IDENTITY §7)', () => {
      expect(MembershipService.suiteRoleForAccess('ADMIN')).toBe(WorkspaceRole.OWNER);
      expect(MembershipService.suiteRoleForAccess('MANAGER')).toBe(WorkspaceRole.MANAGER);
      expect(MembershipService.suiteRoleForAccess('STAFF')).toBe(WorkspaceRole.MEMBER);
      expect(MembershipService.suiteRoleForAccess('CLIENT')).toBe(WorkspaceRole.VIEWER);
    });

    it('returns an active workspace role using the canonical membership key', async () => {
      const findUnique = jest.fn().mockResolvedValue({
        role: WorkspaceRole.MANAGER,
        status: MembershipStatus.ACTIVE,
      });
      const svc = make({}, { membership: { findUnique } });

      await expect(svc.getActiveMembershipRole(owner, 'ws-1')).resolves.toBe(WorkspaceRole.MANAGER);
      expect(findUnique).toHaveBeenCalledWith({
        where: { userKey_workspaceId: { userKey: 'kc-owner-sub', workspaceId: 'ws-1' } },
        select: { role: true, status: true },
      });
    });

    it('returns null for an inactive workspace membership', async () => {
      const svc = make(
        {},
        {
          membership: {
            findUnique: jest.fn().mockResolvedValue({
              role: WorkspaceRole.MEMBER,
              status: MembershipStatus.SUSPENDED,
            }),
          },
        },
      );

      await expect(svc.getActiveMembershipRole(owner, 'ws-1')).resolves.toBeNull();
    });
  });

  describe('workspace lifecycle', () => {
    function svcFor(status: string | null, env: Record<string, string> = {}) {
      return make(env, {
        workspace: {
          findUnique: jest.fn().mockResolvedValue(status === null ? null : { status }),
        },
      });
    }

    async function refusalOf(svc: MembershipService, workspaceId: string) {
      return svc.assertWorkspaceOpen(workspaceId).then(
        () => null,
        (caught: unknown) => caught,
      );
    }

    it('allows requests when the workspace is active or missing', async () => {
      await expect(svcFor('active').assertWorkspaceOpen('ws-1')).resolves.toBeUndefined();
      await expect(svcFor(null).assertWorkspaceOpen('ws-1')).resolves.toBeUndefined();
    });

    it('refuses a suspended workspace with the stable code workspace_suspended', async () => {
      const err = await refusalOf(svcFor('suspended'), 'ws-1');
      expect(err).toBeInstanceOf(ProblemDocumentException);
      const body = (err as ProblemDocumentException).getResponse() as Record<string, unknown>;
      expect((err as ProblemDocumentException).getStatus()).toBe(403);
      expect(body.code).toBe('workspace_suspended');
      expect(body.workspace_status).toBe('suspended');
      expect(body.workspace_id).toBe('ws-1');
    });

    it.each(['archived', 'deleting'])(
      'refuses a %s workspace with the stable code workspace_archived',
      async (status) => {
        const err = await refusalOf(svcFor(status), 'ws-1');
        expect(err).toBeInstanceOf(ProblemDocumentException);
        const body = (err as ProblemDocumentException).getResponse() as Record<string, unknown>;
        expect((err as ProblemDocumentException).getStatus()).toBe(403);
        expect(body.code).toBe('workspace_archived');
        expect(body.workspace_status).toBe(status);
      },
    );

    // PO-STATE-1 R2-1: the bootstrap workspace is NOT exempt. Its real row
    // status decides, exactly like any other workspace id.
    it.each([
      ['suspended', 'workspace_suspended'],
      ['archived', 'workspace_archived'],
      ['deleting', 'workspace_archived'],
    ])(
      'refuses the bootstrap workspace when its row is %s (PO-STATE-1 R2-1)',
      async (status, code) => {
        const svc = svcFor(status, { DEFAULT_WORKSPACE_ID: 'ws-operator' });
        const err = await refusalOf(svc, 'ws-operator');
        expect(err).toBeInstanceOf(ProblemDocumentException);
        const body = (err as ProblemDocumentException).getResponse() as Record<string, unknown>;
        expect((err as ProblemDocumentException).getStatus()).toBe(403);
        expect(body.code).toBe(code);
        expect(body.workspace_status).toBe(status);
        expect(body.workspace_id).toBe('ws-operator');
      },
    );

    it('still treats a MISSING bootstrap workspace row as open (PO-STATE-1 R2-1)', async () => {
      const svc = svcFor(null, { DEFAULT_WORKSPACE_ID: 'ws-operator' });
      await expect(svc.assertWorkspaceOpen('ws-operator')).resolves.toBeUndefined();
    });
  });

  describe('projectCaller (project visibility, task ed38db55)', () => {
    const staff = { id: 'local-staff', role: 'STAFF', keycloakId: 'kc-staff' } as User;
    const prismaWith = (row: any) => ({
      membership: { findUnique: jest.fn(async (_args: any) => row) },
    });
    const row = (
      role: WorkspaceRole,
      status: MembershipStatus = MembershipStatus.ACTIVE,
      ws = 'active',
    ) => ({
      role,
      status,
      workspace: { status: ws },
    });

    it('reads the membership row by the membership key and the given workspace', async () => {
      const prisma = prismaWith(row(WorkspaceRole.MEMBER));
      const caller = await make({ PROJECT_OPS_TENANCY_ENABLED: 'true' }, prisma).projectCaller(
        staff,
        'ws-1',
      );
      expect(prisma.membership.findUnique.mock.calls[0][0].where).toEqual({
        userKey_workspaceId: { userKey: 'kc-staff', workspaceId: 'ws-1' },
      });
      expect(caller).toEqual({
        id: 'local-staff',
        role: 'STAFF',
        userKey: 'kc-staff',
        workspaceRole: WorkspaceRole.MEMBER,
        workspaceActive: true,
      });
    });

    it('reports GUEST even with tenancy off and for a paused row (fail closed)', async () => {
      for (const env of [{ PROJECT_OPS_TENANCY_ENABLED: 'true' }, {}]) {
        for (const status of [MembershipStatus.ACTIVE, MembershipStatus.SUSPENDED]) {
          const caller = await make(
            env,
            prismaWith(row(WorkspaceRole.GUEST, status)),
          ).projectCaller({ ...staff, role: 'ADMIN' } as User, 'ws-1');
          expect(caller.workspaceRole).toBe(WorkspaceRole.GUEST);
        }
      }
    });

    it('reports no workspace role with tenancy off, exactly when hasManagementRole is false', async () => {
      const svc = make({}, prismaWith(row(WorkspaceRole.OWNER)));
      expect((await svc.projectCaller(staff, 'ws-1')).workspaceRole).toBeNull();
      expect(await svc.hasManagementRole(staff, 'ws-1')).toBe(false);
    });
  });

  describe('assertCanWriteProjectScoped (the floor for routes a project guest may write)', () => {
    const staff = { id: 'local-staff', role: 'STAFF', keycloakId: 'kc-staff' } as User;
    const svcFor = (
      role: WorkspaceRole,
      status: MembershipStatus = MembershipStatus.ACTIVE,
      ws = 'active',
    ) =>
      make(
        { PROJECT_OPS_TENANCY_ENABLED: 'true' },
        {
          membership: {
            findUnique: jest.fn(async () => ({ role, status, workspace: { status: ws } })),
          },
        },
      );

    it('lets an active GUEST of an active workspace pass', async () => {
      await expect(
        svcFor(WorkspaceRole.GUEST).assertCanWriteProjectScoped(staff, 'ws-1'),
      ).resolves.toBeUndefined();
    });

    it('refuses a paused GUEST and a GUEST of a suspended workspace', async () => {
      await expect(
        svcFor(WorkspaceRole.GUEST, MembershipStatus.SUSPENDED).assertCanWriteProjectScoped(
          staff,
          'ws-1',
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        svcFor(
          WorkspaceRole.GUEST,
          MembershipStatus.ACTIVE,
          'suspended',
        ).assertCanWriteProjectScoped(staff, 'ws-1'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('is assertCanWrite for every existing role: VIEWER refused, MEMBER and up allowed', async () => {
      await expect(
        svcFor(WorkspaceRole.VIEWER).assertCanWriteProjectScoped(staff, 'ws-1'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      for (const role of [
        WorkspaceRole.MEMBER,
        WorkspaceRole.MANAGER,
        WorkspaceRole.ADMIN,
        WorkspaceRole.OWNER,
      ]) {
        await expect(
          svcFor(role).assertCanWriteProjectScoped(staff, 'ws-1'),
        ).resolves.toBeUndefined();
      }
    });

    it('a GUEST never passes the ordinary write floor', async () => {
      await expect(
        svcFor(WorkspaceRole.GUEST).assertCanWrite(staff, 'ws-1'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('ensureEntitledWorkspace (sign-in may demote an existing OWNER, never promote)', () => {
    const ON = { PROJECT_OPS_TENANCY_ENABLED: 'true' };
    const WS = 'org-example';

    /** One existing membership row (or none) and the writes the step makes. */
    function prismaWithRow(row: Partial<Membership> | null, updateManyImpl?: () => Promise<any>) {
      const upsert = jest.fn(async ({ create }: any) => row ?? create);
      const updateMany: jest.Mock = jest.fn(updateManyImpl ?? (async () => ({ count: 1 })));
      return {
        prisma: {
          workspace: { findUnique: jest.fn().mockResolvedValue({ id: WS, slug: WS }) },
          membership: { findFirst: jest.fn().mockResolvedValue(row), upsert, updateMany },
        },
        upsert,
        updateMany,
      };
    }

    it('first-ever sign-in as an org owner creates the membership as OWNER', async () => {
      const { prisma, upsert, updateMany } = prismaWithRow(null);
      await expect(
        make(ON, prisma).ensureEntitledWorkspace(owner, 'example', WorkspaceRole.OWNER),
      ).resolves.toBe(WS);
      expect(upsert.mock.calls[0][0].create.role).toBe(WorkspaceRole.OWNER);
      expect(upsert.mock.calls[0][0].update).toEqual({});
      expect(updateMany).not.toHaveBeenCalled();
    });

    it('never promotes an existing MEMBER to OWNER, even when the entitlement says owner', async () => {
      const { prisma, updateMany } = prismaWithRow({
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.ACTIVE,
      });
      const freshRole = jest.fn();
      await expect(
        make(ON, prisma).ensureEntitledWorkspace(owner, 'example', WorkspaceRole.OWNER, null, {
          freshRole,
        }),
      ).resolves.toBe(WS);
      expect(updateMany).not.toHaveBeenCalled();
      expect(freshRole).not.toHaveBeenCalled();
    });

    it('demotes an existing OWNER on a FRESH non-owner answer, writing the role only', async () => {
      const { prisma, upsert, updateMany } = prismaWithRow({
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.SUSPENDED,
      });
      const freshRole = jest.fn().mockResolvedValue(WorkspaceRole.MEMBER);
      await expect(
        make(ON, prisma).ensureEntitledWorkspace(owner, 'example', WorkspaceRole.MEMBER, null, {
          freshRole,
        }),
      ).resolves.toBe(WS);
      expect(freshRole).toHaveBeenCalledTimes(1);
      // The paused row is not reactivated: the upsert's update is empty and
      // the demotion writes `role` only, conditioned on the row still being OWNER.
      expect(upsert.mock.calls[0][0].update).toEqual({});
      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(updateMany.mock.calls[0][0]).toEqual({
        where: { userKey: 'kc-owner-sub', workspaceId: WS, role: WorkspaceRole.OWNER },
        data: { role: WorkspaceRole.MEMBER },
      });
    });

    it('keeps OWNER when the cached decision said member but the fresh answer says owner', async () => {
      const { prisma, updateMany } = prismaWithRow({
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
      });
      const freshRole = jest.fn().mockResolvedValue(WorkspaceRole.OWNER);
      await expect(
        make(ON, prisma).ensureEntitledWorkspace(owner, 'example', WorkspaceRole.MEMBER, null, {
          freshRole,
        }),
      ).resolves.toBe(WS);
      expect(updateMany).not.toHaveBeenCalled();
    });

    it('does not consult the fresh lookup when no demotion is pending', async () => {
      const { prisma, updateMany } = prismaWithRow({
        role: WorkspaceRole.MANAGER,
        status: MembershipStatus.ACTIVE,
      });
      const freshRole = jest.fn();
      await make(ON, prisma).ensureEntitledWorkspace(owner, 'example', WorkspaceRole.MEMBER, null, {
        freshRole,
      });
      expect(freshRole).not.toHaveBeenCalled();
      expect(updateMany).not.toHaveBeenCalled();
    });

    it('refuses the sign-in (403) when the demotion write fails, leaving OWNER in place', async () => {
      const { prisma, updateMany } = prismaWithRow(
        { role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
        async () => {
          throw new Error('connection reset');
        },
      );
      await expect(
        make(ON, prisma).ensureEntitledWorkspace(owner, 'example', WorkspaceRole.MEMBER, null, {
          freshRole: async () => WorkspaceRole.MEMBER,
        }),
      ).rejects.toBeInstanceOf(OwnershipReconcileException);
      expect(updateMany).toHaveBeenCalledTimes(1);
    });

    it('refuses the sign-in when the fresh lookup cannot decide, and passes its own 403 through', async () => {
      const row = { role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE };
      const outage = prismaWithRow(row);
      await expect(
        make(ON, outage.prisma).ensureEntitledWorkspace(
          owner,
          'example',
          WorkspaceRole.MEMBER,
          null,
          {
            freshRole: async () => {
              throw new Error('entitlements timeout');
            },
          },
        ),
      ).rejects.toBeInstanceOf(OwnershipReconcileException);
      expect(outage.updateMany).not.toHaveBeenCalled();

      const denied = prismaWithRow(row);
      const refusal = new ForbiddenException('no access');
      await expect(
        make(ON, denied.prisma).ensureEntitledWorkspace(
          owner,
          'example',
          WorkspaceRole.MEMBER,
          null,
          {
            freshRole: async () => {
              throw refusal;
            },
          },
        ),
      ).rejects.toBe(refusal);
      expect(denied.updateMany).not.toHaveBeenCalled();
    });
  });

  // AUD-PO-5: a new entitled workspace is named from Ops-Center when the
  // entitlement answer or the token carries an org name; otherwise it gets a
  // neutral placeholder and the switcher entry asks the owner to rename it.
  // Never the ID-like "Organization 1a2b3c4d".
  describe('ensureEntitledWorkspace workspace name (AUD-PO-5)', () => {
    const ON = { PROJECT_OPS_TENANCY_ENABLED: 'true' };
    const ORG = '1a2b3c4d-0000-4000-8000-000000000abc';

    function prismaWith(existing: any = null) {
      const create = jest.fn(async ({ data }: any) => data);
      const updateMany = jest.fn(async () => ({ count: 1 }));
      return {
        prisma: {
          workspace: { findUnique: jest.fn(async () => existing), create, updateMany },
          membership: {
            findFirst: jest.fn(async () => null),
            upsert: jest.fn(async ({ create: c }: any) => c),
            updateMany: jest.fn(),
          },
        },
        create,
        updateMany,
      };
    }

    it('names a new workspace with the Ops-Center org name', async () => {
      const { prisma, create } = prismaWith();
      await make(ON, prisma).ensureEntitledWorkspace(
        owner,
        ORG,
        WorkspaceRole.OWNER,
        '  Fictional Acme Studio  ',
      );
      expect(create.mock.calls[0][0].data.displayName).toBe('Fictional Acme Studio');
    });

    it('with no org name uses a placeholder, never "Organization <id>"', async () => {
      const { prisma, create } = prismaWith();
      await make(ON, prisma).ensureEntitledWorkspace(owner, ORG, WorkspaceRole.OWNER, null);
      const name = create.mock.calls[0][0].data.displayName;
      expect(name).toBe(UNNAMED_WORKSPACE_DISPLAY_NAME);
      expect(name).not.toMatch(/^Organization /);
      expect(name).not.toContain(ORG.slice(0, 8));
    });

    it('a placeholder-named workspace adopts the org name on a later sign-in that carries it', async () => {
      const legacy = { id: ORG, slug: 'org-1a2b3c4d', displayName: 'Organization 1a2b3c4d' };
      const { prisma, updateMany } = prismaWith(legacy);
      await make(ON, prisma).ensureEntitledWorkspace(
        owner,
        ORG,
        WorkspaceRole.MEMBER,
        'Fictional Acme Studio',
      );
      expect(updateMany).toHaveBeenCalledWith({
        where: { id: ORG, displayName: 'Organization 1a2b3c4d' },
        data: { displayName: 'Fictional Acme Studio' },
      });
    });

    it('never overwrites a name the customer chose', async () => {
      const named = { id: ORG, slug: 'org-1a2b3c4d', displayName: 'Our Studio' };
      const { prisma, updateMany } = prismaWith(named);
      await make(ON, prisma).ensureEntitledWorkspace(
        owner,
        ORG,
        WorkspaceRole.MEMBER,
        'Fictional Acme Studio',
      );
      expect(updateMany).not.toHaveBeenCalled();
    });

    it('workspaceNeedsName flags the placeholder and the legacy ID-like name only', () => {
      expect(workspaceNeedsName({ id: ORG, displayName: UNNAMED_WORKSPACE_DISPLAY_NAME })).toBe(
        true,
      );
      expect(workspaceNeedsName({ id: ORG, displayName: 'Organization 1a2b3c4d' })).toBe(true);
      expect(
        workspaceNeedsName({ id: 'local-id', orgId: ORG, displayName: 'Organization 1a2b3c4d' }),
      ).toBe(true);
      expect(workspaceNeedsName({ id: ORG, displayName: 'Organization Seven' })).toBe(false);
      expect(workspaceNeedsName({ id: ORG, displayName: 'Fictional Acme Studio' })).toBe(false);
    });

    it('workspaceNeedsName catches a legacy name on a workspace WITHOUT orgId', () => {
      // Legacy orgless provisioning named the workspace from its own id
      // (`Organization <first 8 of the workspace id>`); orgId is null there, so
      // the id must be probed as the org id.
      expect(
        workspaceNeedsName({ id: ORG, orgId: null, displayName: 'Organization 1a2b3c4d' }),
      ).toBe(true);
      expect(
        workspaceNeedsName({ id: 'local-id', orgId: null, displayName: 'Organization local-id' }),
      ).toBe(true);
      // A real name is never a placeholder, even with no orgId.
      expect(
        workspaceNeedsName({ id: ORG, orgId: null, displayName: 'Fictional Acme Studio' }),
      ).toBe(false);
    });

    it('the switcher entry carries needsName for a placeholder-named workspace', async () => {
      const prisma = {
        membership: {
          findMany: jest.fn(async () => [
            {
              userKey: 'kc-owner-sub',
              workspaceId: ORG,
              role: WorkspaceRole.OWNER,
              status: MembershipStatus.ACTIVE,
              isDefault: true,
            },
          ]),
        },
        workspace: {
          findMany: jest.fn(async () => [
            { id: ORG, slug: 'org-1a2b3c4d', displayName: UNNAMED_WORKSPACE_DISPLAY_NAME },
          ]),
        },
      };
      const [entry] = await make({ DEFAULT_WORKSPACE_ID: BOOTSTRAP }, prisma).listActiveWorkspaces(
        owner,
      );
      expect(entry.needsName).toBe(true);
    });
  });

  describe('ensureSeededMembership (POREM-FU-G r2: seed suppression rules)', () => {
    const ON = { PROJECT_OPS_TENANCY_ENABLED: 'true', DEFAULT_WORKSPACE_ID: BOOTSTRAP };
    const OTHER_WS = '0190a000-7e57-7000-8000-00000000f002';

    it('suppresses the seed when the user has a REVOKED row in the bootstrap workspace, even with an ACTIVE row elsewhere', async () => {
      // PO-REMOVE-3 outranks the allow-list: the bootstrap tombstone wins over
      // every other row the user carries.
      const revoked = {
        userKey: 'kc-owner-sub',
        workspaceId: BOOTSTRAP,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.REVOKED,
        isDefault: false,
      };
      const activeElsewhere = {
        userKey: 'kc-owner-sub',
        workspaceId: OTHER_WS,
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.ACTIVE,
        isDefault: false,
      };
      const prisma = {
        membership: {
          findFirst: jest.fn(async ({ where }: any) => {
            if (where.status === MembershipStatus.REVOKED && where.workspaceId === BOOTSTRAP) {
              return revoked;
            }
            if (where.status?.not === MembershipStatus.REVOKED) {
              return activeElsewhere;
            }
            return null;
          }),
          upsert: jest.fn(),
        },
        workspace: { findUnique: jest.fn().mockResolvedValue({ id: BOOTSTRAP }) },
      };
      const svc = make(ON, prisma);
      await svc.ensureSeededMembership(owner);
      expect(prisma.membership.upsert).not.toHaveBeenCalled();
      // The bootstrap revocation check ran before the seed decision.
      expect(prisma.membership.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.membership.findFirst.mock.calls[0][0].where.workspaceId).toBe(BOOTSTRAP);
    });

    it('suppresses the seed when the user has an ACTIVE row elsewhere plus a REVOKED row (the user already belongs somewhere)', async () => {
      // The existing-membership check looks only at non-revoked rows: the
      // ACTIVE row anywhere suppresses the seed, even though a REVOKED
      // tombstone also exists.
      const revokedElsewhere = {
        userKey: 'kc-owner-sub',
        workspaceId: OTHER_WS,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.REVOKED,
        isDefault: false,
      };
      const active = {
        userKey: 'kc-owner-sub',
        workspaceId: OTHER_WS,
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.ACTIVE,
        isDefault: true,
      };
      const prisma = {
        membership: {
          findFirst: jest.fn(async ({ where }: any) => {
            if (where.status === MembershipStatus.REVOKED && where.workspaceId === BOOTSTRAP) {
              return null; // no revocation in the bootstrap workspace
            }
            if (where.status?.not === MembershipStatus.REVOKED) {
              return active;
            }
            return revokedElsewhere;
          }),
          upsert: jest.fn(),
        },
        workspace: { findUnique: jest.fn().mockResolvedValue({ id: BOOTSTRAP }) },
      };
      const svc = make(ON, prisma);
      await svc.ensureSeededMembership(owner);
      expect(prisma.membership.upsert).not.toHaveBeenCalled();
      // The non-revoked membership check ran (not the bootstrap check alone).
      expect(prisma.membership.findFirst).toHaveBeenCalledTimes(2);
    });

    it('suppresses the seed when the user has a SUSPENDED row (not ACTIVE, not REVOKED)', async () => {
      // A SUSPENDED membership is neither a removal tombstone nor an active
      // membership, but it still counts as "the user already has a row":
      // entitlements manage that workspace, the allow-list seed must not
      // resurrect a bootstrap membership underneath it.
      const suspended = {
        userKey: 'kc-owner-sub',
        workspaceId: OTHER_WS,
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.SUSPENDED,
        isDefault: false,
      };
      const prisma = {
        membership: {
          findFirst: jest.fn(async ({ where }: any) => {
            if (where.status === MembershipStatus.REVOKED && where.workspaceId === BOOTSTRAP) {
              return null;
            }
            if (where.status?.not === MembershipStatus.REVOKED) {
              return suspended;
            }
            return null;
          }),
          upsert: jest.fn(),
        },
        workspace: { findUnique: jest.fn().mockResolvedValue({ id: BOOTSTRAP }) },
      };
      const svc = make(ON, prisma);
      await svc.ensureSeededMembership(owner);
      expect(prisma.membership.upsert).not.toHaveBeenCalled();
    });

    it('seeds when the only row is a REVOKED tombstone in another workspace (regression pin)', async () => {
      // The POREM-FU-G fix: a revoked tombstone elsewhere must not suppress
      // the allow-list seed; only a non-revoked row does.
      const revokedElsewhere = {
        userKey: 'kc-owner-sub',
        workspaceId: OTHER_WS,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.REVOKED,
        isDefault: false,
      };
      const seeded = {
        userKey: 'kc-owner-sub',
        workspaceId: BOOTSTRAP,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
        isDefault: true,
      };
      const prisma = {
        membership: {
          findFirst: jest.fn(async ({ where }: any) => {
            if (where.status === MembershipStatus.REVOKED && where.workspaceId === BOOTSTRAP) {
              return null;
            }
            if (where.status?.not === MembershipStatus.REVOKED) {
              return null; // only the revoked row exists
            }
            return revokedElsewhere;
          }),
          upsert: jest.fn().mockResolvedValue(seeded),
        },
        workspace: { findUnique: jest.fn().mockResolvedValue({ id: BOOTSTRAP }) },
      };
      const svc = make(ON, prisma);
      await svc.ensureSeededMembership(owner);
      expect(prisma.membership.upsert).toHaveBeenCalledTimes(1);
    });

    it.each(['suspended', 'archived', 'deleting'])(
      'refuses a locked bootstrap before the allow-list seed (%s)',
      async (status) => {
        const prisma = {
          membership: {
            findFirst: jest.fn().mockResolvedValue(null),
            upsert: jest.fn(),
          },
          workspace: {
            findUnique: jest.fn().mockResolvedValue({ id: BOOTSTRAP, status }),
          },
        };
        const svc = make(ON, prisma);

        await expect(svc.ensureSeededMembership(owner)).rejects.toBeInstanceOf(
          ProblemDocumentException,
        );
        expect(prisma.membership.upsert).not.toHaveBeenCalled();
      },
    );
  });
});
