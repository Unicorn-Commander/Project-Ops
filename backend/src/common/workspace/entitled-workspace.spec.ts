import { ConfigService } from '@nestjs/config';
import { MembershipStatus, User, WorkspaceRole } from '@prisma/client';
import { ProblemDocumentException } from '../http/problem-document';
import { MembershipService } from './membership.service';
import { OwnershipReconcileException } from './ownership-reconcile.exception';
import { withWorkspaceLockDouble } from '../../test-compat/workspace-lock-double';
import { PrismaService } from '../../prisma/prisma.service';
import { __resetAccessListCacheForTests } from '../../auth/access-list';

const BOOTSTRAP = '0190a000-7e57-7000-8000-00000000b007';
const CUSTOMER_ORG = '01924a3c-0000-7f1a-beef-6700000000ff';

/**
 * Self-serve onboarding (ensureEntitledWorkspace).
 *
 * Project-Ops is sold inside both paid Suite tiers, so a customer who just
 * subscribed must be able to USE it without a human editing
 * PROJECT_OPS_ACCESS_LIST and restarting the container. These tests pin the two
 * properties that make that safe:
 *
 *   1. A new entitled org gets its OWN workspace — NEVER the operator's
 *      bootstrap tenant. Seeding a customer into the bootstrap workspace would
 *      be a cross-tenant leak, not an onboarding.
 *   2. Provisioning is idempotent on org_id, so the second user of an org joins
 *      the SAME workspace rather than minting a second one.
 */
describe('MembershipService.ensureEntitledWorkspace', () => {
  const customer = {
    id: 'local-customer',
    email: 'owner@newcustomer.example',
    keycloakId: 'kc-customer-sub',
  } as User;

  const colleague = {
    id: 'local-colleague',
    email: 'staff@newcustomer.example',
    keycloakId: 'kc-colleague-sub',
  } as User;

  function make(env: Record<string, string | undefined>, prismaMock: any) {
    const config = {
      get: (k: string, def?: unknown) => (k in env ? env[k] : def),
    } as unknown as ConfigService;
    return new MembershipService(withWorkspaceLockDouble(prismaMock) as PrismaService, config);
  }

  /** An in-memory stand-in for the workspaces + memberships control-plane. */
  function fakePrisma() {
    const workspaces: any[] = [];
    const memberships: any[] = [];
    const prisma = {
      _workspaces: workspaces,
      _memberships: memberships,
      $transaction: jest.fn(async (fn: any) => fn(prisma)),
      $queryRaw: jest.fn(),
      workspace: {
        findUnique: jest.fn(
          async ({ where }: any) =>
            workspaces.find(
              (w) =>
                (where.id !== undefined && w.id === where.id) ||
                (where.slug !== undefined && w.slug === where.slug),
            ) ?? null,
        ),
        create: jest.fn(async ({ data }: any) => {
          if (workspaces.some((w) => w.id === data.id || w.slug === data.slug)) {
            throw new Error('unique constraint');
          }
          workspaces.push({ ...data });
          return { ...data };
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          let count = 0;
          for (const workspace of workspaces) {
            if (workspace.id === where.id && workspace.displayName === where.displayName) {
              Object.assign(workspace, data);
              count++;
            }
          }
          return { count };
        }),
      },
      membership: {
        findFirst: jest.fn(
          async ({ where }: any) => memberships.find((m) => m.userKey === where.userKey) ?? null,
        ),
        upsert: jest.fn(async ({ where, update, create }: any) => {
          const k = where.userKey_workspaceId;
          const found = memberships.find(
            (m) => m.userKey === k.userKey && m.workspaceId === k.workspaceId,
          );
          if (found) {
            Object.assign(found, update);
            return found;
          }
          memberships.push({ ...create });
          return { ...create };
        }),
        // The OWNER reconcile: a conditional updateMany on (userKey, workspaceId, role).
        updateMany: jest.fn(async ({ where, data }: any) => {
          let count = 0;
          for (const m of memberships) {
            if (m.userKey !== where.userKey || m.workspaceId !== where.workspaceId) continue;
            if (where.role?.not !== undefined ? m.role === where.role.not : m.role !== where.role)
              continue;
            Object.assign(m, data);
            count++;
          }
          return { count };
        }),
      },
    };
    return prisma;
  }

  beforeEach(() => {
    __resetAccessListCacheForTests();
    delete process.env.PROJECT_OPS_ACCESS_LIST;
  });

  const ENV_ON = {
    PROJECT_OPS_TENANCY_ENABLED: 'true',
    DEFAULT_WORKSPACE_ID: BOOTSTRAP,
  };

  it('is inert while tenancy is disabled', async () => {
    const prisma = fakePrisma();
    const svc = make({ DEFAULT_WORKSPACE_ID: BOOTSTRAP }, prisma);
    const id = await svc.ensureEntitledWorkspace(customer, CUSTOMER_ORG, WorkspaceRole.OWNER);
    expect(id).toBeNull();
    expect(prisma.workspace.create).not.toHaveBeenCalled();
  });

  it('returns null when the entitlement carries no org id', async () => {
    const prisma = fakePrisma();
    const svc = make(ENV_ON, prisma);
    expect(await svc.ensureEntitledWorkspace(customer, null, WorkspaceRole.OWNER)).toBeNull();
    expect(await svc.ensureEntitledWorkspace(customer, '   ', WorkspaceRole.OWNER)).toBeNull();
    expect(prisma.workspace.create).not.toHaveBeenCalled();
  });

  it('provisions the org its OWN workspace, never the bootstrap tenant', async () => {
    const prisma = fakePrisma();
    const svc = make(ENV_ON, prisma);

    const wsId = await svc.ensureEntitledWorkspace(customer, CUSTOMER_ORG, WorkspaceRole.OWNER);

    expect(wsId).toBe(CUSTOMER_ORG);
    expect(wsId).not.toBe(BOOTSTRAP);
    expect(prisma._workspaces).toHaveLength(1);
    expect(prisma._workspaces[0].id).toBe(CUSTOMER_ORG);

    // The owner is an ACTIVE OWNER of their own workspace, and it is their default.
    expect(prisma._memberships).toHaveLength(1);
    expect(prisma._memberships[0]).toMatchObject({
      userKey: 'kc-customer-sub',
      workspaceId: CUSTOMER_ORG,
      role: WorkspaceRole.OWNER,
      status: MembershipStatus.ACTIVE,
      isDefault: true,
    });
    // Nothing was written into the operator's tenant.
    expect(prisma._memberships.some((m: any) => m.workspaceId === BOOTSTRAP)).toBe(false);
  });

  it('uses the entitlement org name as the workspace display name when present', async () => {
    const prisma = fakePrisma();
    const svc = make(ENV_ON, prisma);

    await svc.ensureEntitledWorkspace(
      customer,
      CUSTOMER_ORG,
      WorkspaceRole.MEMBER,
      'Fictional Acme Studio',
    );

    expect(prisma._workspaces[0].displayName).toBe('Fictional Acme Studio');
  });

  // PO-STATE-1 R2-3: an EXISTING workspace that is locked (suspended /
  // archived / deleting) refuses the SSO sign-in that would rename it and
  // mint an ACTIVE membership into the locked row: the same problem
  // documents the guard emits, no writes of any kind. A brand-new org still
  // provisions.
  describe('locked existing workspace refuses sign-in (PO-STATE-1 R2-3)', () => {
    function lockedPrisma(status: string) {
      const prisma = fakePrisma();
      // The org's workspace already exists, created before the org name was
      // known (placeholder name), and is now locked.
      prisma._workspaces.push({
        id: CUSTOMER_ORG,
        slug: `org-${CUSTOMER_ORG.slice(0, 8)}`,
        displayName: 'New workspace',
        status,
      });
      return prisma;
    }

    it.each([
      ['suspended', 'workspace_suspended'],
      ['archived', 'workspace_archived'],
      ['deleting', 'workspace_archived'],
    ])(
      'a %s existing workspace is refused with %s and nothing is written',
      async (status, code) => {
        const prisma = lockedPrisma(status);
        const svc = make(ENV_ON, prisma);

        let caught: unknown;
        try {
          await svc.ensureEntitledWorkspace(
            customer,
            CUSTOMER_ORG,
            WorkspaceRole.OWNER,
            'Fictional Acme Studio',
          );
        } catch (err) {
          caught = err;
        }

        expect(caught).toBeInstanceOf(ProblemDocumentException);
        const body = (caught as ProblemDocumentException).getResponse() as Record<string, unknown>;
        expect(body.status).toBe(403);
        expect(body.code).toBe(code);
        expect(body.workspace_status).toBe(status);
        // No rename, no membership, nothing written into the locked row.
        expect(prisma._workspaces[0].displayName).toBe('New workspace');
        expect(prisma._memberships).toHaveLength(0);
      },
    );

    it('locks an existing workspace before rename and membership writes', async () => {
      const prisma = lockedPrisma('active');
      const svc = make(ENV_ON, prisma);

      await svc.ensureEntitledWorkspace(
        customer,
        CUSTOMER_ORG,
        WorkspaceRole.OWNER,
        'Fictional Acme Studio',
      );

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(String(prisma.$queryRaw.mock.calls[0][0])).toContain('FOR UPDATE');
      expect(prisma.workspace.updateMany).toHaveBeenCalledWith({
        where: { id: CUSTOMER_ORG, displayName: 'New workspace' },
        data: { displayName: 'Fictional Acme Studio' },
      });
      expect(prisma.membership.upsert).toHaveBeenCalledTimes(1);
    });

    it('PO-231: a create conflict restarts in a NEW transaction and refuses the locked winner', async () => {
      const prisma = fakePrisma();
      const winner = {
        id: CUSTOMER_ORG,
        slug: `org-${CUSTOMER_ORG.slice(0, 8)}`,
        displayName: 'New workspace',
        status: 'suspended',
      };
      // The row is absent when the first attempt locks; a concurrent creator
      // commits it (suspended) before this attempt's INSERT, which therefore
      // fails on the unique key (P2002) and aborts the whole transaction.
      prisma.workspace.create.mockImplementationOnce(async () => {
        prisma._workspaces.push(winner);
        // The shape Prisma 5 reports for this race on PostgreSQL (pinned in
        // the lock-set integration suite).
        throw Object.assign(new Error('Unique constraint failed'), {
          code: 'P2002',
          meta: { modelName: 'Workspace', target: ['id'] },
        });
      });
      const svc = make(ENV_ON, prisma);

      await expect(
        svc.ensureEntitledWorkspace(
          customer,
          CUSTOMER_ORG,
          WorkspaceRole.OWNER,
          'Fictional Acme Studio',
        ),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'workspace_suspended' }),
      });
      expect(prisma.$transaction).toHaveBeenCalledTimes(2);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
      expect(prisma.workspace.create).toHaveBeenCalledTimes(1);
      expect(prisma.workspace.updateMany).not.toHaveBeenCalled();
      expect(prisma.membership.upsert).not.toHaveBeenCalled();
    });

    it('r2 MINOR-3: a unique violation that is not the create race surfaces on the first attempt', async () => {
      const prisma = fakePrisma();
      const unrelated = Object.assign(new Error('Unique constraint failed'), {
        code: 'P2002',
        meta: { modelName: 'Workspace', target: ['orgId'] },
      });
      prisma.workspace.create.mockImplementationOnce(async () => {
        throw unrelated;
      });
      const svc = make(ENV_ON, prisma);

      await expect(
        svc.ensureEntitledWorkspace(customer, CUSTOMER_ORG, WorkspaceRole.OWNER, 'Acme'),
      ).rejects.toBe(unrelated);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.membership.upsert).not.toHaveBeenCalled();
    });

    it('a brand-new org still provisions when no row exists yet', async () => {
      const prisma = fakePrisma();
      const svc = make(ENV_ON, prisma);

      const id = await svc.ensureEntitledWorkspace(
        customer,
        CUSTOMER_ORG,
        WorkspaceRole.OWNER,
        'Fictional Acme Studio',
      );

      expect(id).toBe(CUSTOMER_ORG);
      expect(prisma._memberships).toHaveLength(1);
    });

    it('resolves a locked non-UUID organization by its deterministic slug', async () => {
      const prisma = fakePrisma();
      prisma._workspaces.push({
        id: 'local-acme-workspace',
        slug: 'org-acme-corp',
        displayName: 'New workspace',
        status: 'archived',
      });
      const svc = make(ENV_ON, prisma);

      await expect(
        svc.ensureEntitledWorkspace(customer, 'Acme Corp!', WorkspaceRole.MEMBER),
      ).rejects.toBeInstanceOf(ProblemDocumentException);
      expect(prisma.workspace.updateMany).not.toHaveBeenCalled();
      expect(prisma.membership.upsert).not.toHaveBeenCalled();
    });
  });

  it('is idempotent: a second login does not mint a second workspace', async () => {
    const prisma = fakePrisma();
    const svc = make(ENV_ON, prisma);

    const first = await svc.ensureEntitledWorkspace(customer, CUSTOMER_ORG, WorkspaceRole.OWNER);
    const second = await svc.ensureEntitledWorkspace(customer, CUSTOMER_ORG, WorkspaceRole.OWNER);

    expect(second).toBe(first);
    expect(prisma._workspaces).toHaveLength(1);
    expect(prisma._memberships).toHaveLength(1);
  });

  it('puts a second user of the same org in the SAME workspace, at a lower role', async () => {
    const prisma = fakePrisma();
    const svc = make(ENV_ON, prisma);

    const ownerWs = await svc.ensureEntitledWorkspace(customer, CUSTOMER_ORG, WorkspaceRole.OWNER);
    const staffWs = await svc.ensureEntitledWorkspace(
      colleague,
      CUSTOMER_ORG,
      WorkspaceRole.MEMBER,
    );

    expect(staffWs).toBe(ownerWs);
    expect(prisma._workspaces).toHaveLength(1);
    expect(prisma._memberships).toHaveLength(2);
    expect(prisma._memberships.find((m: any) => m.userKey === 'kc-colleague-sub').role).toBe(
      WorkspaceRole.MEMBER,
    );
  });

  describe('OWNER reconcile on every sign-in', () => {
    const membershipOf = (prisma: any, key: string) =>
      prisma._memberships.find((m: any) => m.userKey === key);

    it('an owner whose Ops-Center role dropped to member signs in as MEMBER', async () => {
      const prisma = fakePrisma();
      const svc = make(ENV_ON, prisma);
      await svc.ensureEntitledWorkspace(customer, CUSTOMER_ORG, WorkspaceRole.OWNER);
      expect(membershipOf(prisma, 'kc-customer-sub').role).toBe(WorkspaceRole.OWNER);

      // The demotion is decided on the FRESH answer the sign-in fetched first.
      await svc.ensureEntitledWorkspace(customer, CUSTOMER_ORG, WorkspaceRole.MEMBER, null, {
        freshRole: WorkspaceRole.MEMBER,
      });

      const row = membershipOf(prisma, 'kc-customer-sub');
      expect(row.role).toBe(WorkspaceRole.MEMBER);
      expect(row.status).toBe(MembershipStatus.ACTIVE);
      expect(prisma._memberships).toHaveLength(1);
    });

    it('PO-231: a pending demotion with no fresh answer refuses and keeps OWNER', async () => {
      const prisma = fakePrisma();
      const svc = make(ENV_ON, prisma);
      await svc.ensureEntitledWorkspace(customer, CUSTOMER_ORG, WorkspaceRole.OWNER);

      await expect(
        svc.ensureEntitledWorkspace(customer, CUSTOMER_ORG, WorkspaceRole.MEMBER),
      ).rejects.toBeInstanceOf(OwnershipReconcileException);
      expect(membershipOf(prisma, 'kc-customer-sub').role).toBe(WorkspaceRole.OWNER);
    });

    it('never promotes an existing member at sign-in, even when the entitlement says owner', async () => {
      // The sign-in decision may be a cached one up to 900 s old, so an
      // existing membership is only ever demoted here. The new org owner is
      // promoted in-app by an owner or through the provisioning path.
      const prisma = fakePrisma();
      const svc = make(ENV_ON, prisma);
      await svc.ensureEntitledWorkspace(customer, CUSTOMER_ORG, WorkspaceRole.OWNER);
      await svc.ensureEntitledWorkspace(colleague, CUSTOMER_ORG, WorkspaceRole.MEMBER);
      prisma.membership.updateMany.mockClear();

      await svc.ensureEntitledWorkspace(colleague, CUSTOMER_ORG, WorkspaceRole.OWNER);

      expect(membershipOf(prisma, 'kc-colleague-sub').role).toBe(WorkspaceRole.MEMBER);
      expect(prisma.membership.updateMany).not.toHaveBeenCalled();
    });

    it('a new user whose entitlement says owner is created as OWNER', async () => {
      const prisma = fakePrisma();
      const svc = make(ENV_ON, prisma);
      await svc.ensureEntitledWorkspace(customer, CUSTOMER_ORG, WorkspaceRole.MEMBER);

      await svc.ensureEntitledWorkspace(colleague, CUSTOMER_ORG, WorkspaceRole.OWNER);

      expect(membershipOf(prisma, 'kc-colleague-sub').role).toBe(WorkspaceRole.OWNER);
      expect(membershipOf(prisma, 'kc-customer-sub').role).toBe(WorkspaceRole.MEMBER);
    });

    it('a SUSPENDED owner is demoted but stays SUSPENDED; a REVOKED one stays REVOKED', async () => {
      const prisma = fakePrisma();
      const svc = make(ENV_ON, prisma);
      await svc.ensureEntitledWorkspace(customer, CUSTOMER_ORG, WorkspaceRole.OWNER);
      await svc.ensureEntitledWorkspace(colleague, CUSTOMER_ORG, WorkspaceRole.OWNER);
      membershipOf(prisma, 'kc-customer-sub').status = MembershipStatus.SUSPENDED;
      membershipOf(prisma, 'kc-colleague-sub').status = MembershipStatus.REVOKED;
      prisma.membership.updateMany.mockClear();
      prisma.membership.upsert.mockClear();

      const fresh = { freshRole: WorkspaceRole.MEMBER };
      await svc.ensureEntitledWorkspace(customer, CUSTOMER_ORG, WorkspaceRole.MEMBER, null, fresh);
      await svc.ensureEntitledWorkspace(colleague, CUSTOMER_ORG, WorkspaceRole.MEMBER, null, fresh);

      expect(membershipOf(prisma, 'kc-customer-sub')).toMatchObject({
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.SUSPENDED,
      });
      expect(membershipOf(prisma, 'kc-colleague-sub')).toMatchObject({
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.REVOKED,
      });
      for (const call of prisma.membership.updateMany.mock.calls) {
        expect(call[0].data).toEqual({ role: WorkspaceRole.MEMBER });
      }
      for (const call of prisma.membership.upsert.mock.calls) {
        expect(call[0].update).toEqual({});
      }
    });

    it('PO-REMOVE-2: a REVOKED membership is never recreated or reactivated at sign-in', async () => {
      // Removal tombstones the row (PO-REMOVE-1). The Ops-Center org still
      // entitles the user — sign-in must treat them as having NO access to
      // THIS workspace: no new row, no reactivation, even when the entitlement
      // now says OWNER.
      const prisma = fakePrisma();
      const svc = make(ENV_ON, prisma);
      await svc.ensureEntitledWorkspace(customer, CUSTOMER_ORG, WorkspaceRole.OWNER);
      Object.assign(membershipOf(prisma, 'kc-customer-sub'), {
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.REVOKED,
        isDefault: false,
      });

      const id = await svc.ensureEntitledWorkspace(customer, CUSTOMER_ORG, WorkspaceRole.OWNER);

      expect(id).toBe(CUSTOMER_ORG);
      expect(prisma._memberships).toHaveLength(1);
      expect(membershipOf(prisma, 'kc-customer-sub')).toMatchObject({
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.REVOKED,
      });
    });

    it('leaves an in-app MANAGER, ADMIN, VIEWER or GUEST grant alone when the entitlement says member', async () => {
      for (const granted of [
        WorkspaceRole.MANAGER,
        WorkspaceRole.ADMIN,
        WorkspaceRole.VIEWER,
        WorkspaceRole.GUEST,
      ]) {
        const prisma = fakePrisma();
        const svc = make(ENV_ON, prisma);
        await svc.ensureEntitledWorkspace(colleague, CUSTOMER_ORG, WorkspaceRole.MEMBER);
        membershipOf(prisma, 'kc-colleague-sub').role = granted;

        await svc.ensureEntitledWorkspace(colleague, CUSTOMER_ORG, WorkspaceRole.MEMBER);

        expect(membershipOf(prisma, 'kc-colleague-sub').role).toBe(granted);
      }
    });
  });

  it('handles a non-UUID org id via a deterministic slug', async () => {
    const prisma = fakePrisma();
    const svc = make(ENV_ON, prisma);

    const a = await svc.ensureEntitledWorkspace(customer, 'Acme Corp!', WorkspaceRole.OWNER);
    const b = await svc.ensureEntitledWorkspace(colleague, 'Acme Corp!', WorkspaceRole.MEMBER);

    expect(a).toBe(b);
    expect(prisma._workspaces).toHaveLength(1);
    expect(prisma._workspaces[0].slug).toBe('org-acme-corp');
    expect(prisma._workspaces[0].id).not.toBe(BOOTSTRAP);
  });

  it('never creates a second workspace when the org id IS the bootstrap id', async () => {
    const prisma = fakePrisma();
    prisma._workspaces.push({ id: BOOTSTRAP, slug: 'bootstrap', status: 'active' });
    const svc = make(ENV_ON, prisma);

    const id = await svc.ensureEntitledWorkspace(customer, BOOTSTRAP, WorkspaceRole.OWNER);

    expect(id).toBe(BOOTSTRAP);
    expect(prisma.workspace.create).not.toHaveBeenCalled();
  });

  it('PO-231: an entitlement naming an ABSENT bootstrap row is refused, never treated as open', async () => {
    const prisma = fakePrisma();
    const svc = make(ENV_ON, prisma);

    await expect(
      svc.ensureEntitledWorkspace(customer, BOOTSTRAP, WorkspaceRole.OWNER),
    ).rejects.toMatchObject({ status: 403 });
    expect(prisma.workspace.create).not.toHaveBeenCalled();
    expect(prisma._memberships).toEqual([]);
  });

  it.each(['suspended', 'archived', 'deleting'])(
    'refuses a locked bootstrap workspace during entitled sign-in (%s)',
    async (status) => {
      const prisma = fakePrisma();
      prisma._workspaces.push({ id: BOOTSTRAP, status });
      const svc = make(ENV_ON, prisma);

      await expect(
        svc.ensureEntitledWorkspace(customer, BOOTSTRAP, WorkspaceRole.OWNER),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          status: 403,
          workspace_id: BOOTSTRAP,
          workspace_status: status,
        }),
      });
      expect(prisma._memberships).toHaveLength(0);
    },
  );
});
