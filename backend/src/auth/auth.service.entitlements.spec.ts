import { ConfigService } from '@nestjs/config';
import { User, UserRole, WorkspaceRole } from '@prisma/client';
import { AuthService } from './auth.service';
import { MembershipService } from '../common/workspace/membership.service';
import { OwnershipReconcileException } from '../common/workspace/ownership-reconcile.exception';
import { NoWorkspaceAccessException } from './no-workspace-access.exception';
import { __resetAccessListCacheForTests } from './access-list';

const REALM_ISSUER = 'https://auth.fictional.example/realms/fictional';
const ENTITLEMENTS_URL = 'https://ops.fictional.example/api/v1/entitlements';
const ORG_ID = '01924a3c-0000-7000-8000-000000000123';
const FIXTURE_BEARER = ['fictional', 'entitled', 'bearer'].join('-');

const entitlementResponse = (body: unknown) =>
  ({
    ok: true,
    status: 200,
    json: async () => body,
  }) as Response;

function config(overrides: Record<string, string | undefined> = {}): ConfigService {
  const values: Record<string, string | undefined> = {
    PROJECT_OPS_ENTITLEMENTS_ENABLED: 'true',
    UC_ENTITLEMENTS_URL: ENTITLEMENTS_URL,
    PROJECT_OPS_TENANCY_ENABLED: 'true',
    ...overrides,
  };
  return {
    get: <T>(key: string, fallback?: T) =>
      (Object.prototype.hasOwnProperty.call(values, key) ? values[key] : fallback) as T,
  } as unknown as ConfigService;
}

function makeService(overrides: Record<string, string | undefined> = {}) {
  const createdUser = {
    id: 'fictional-local-user',
    email: 'owner@fictional.example',
    username: 'fictional-owner',
    firstName: 'Fictional',
    lastName: 'Owner',
    keycloakId: 'fictional-keycloak-sub',
    role: UserRole.STAFF,
    isActive: true,
  } as User;
  const users = {
    findByKeycloakId: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockResolvedValue(createdUser),
  };
  const prisma = {
    user: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const membership = {
    ensureEntitledWorkspace: jest.fn().mockResolvedValue(ORG_ID),
  };
  const auth = new AuthService(
    users as any,
    {} as any,
    config(overrides),
    prisma as any,
    {} as any,
    membership as any,
  );
  return { auth, createdUser, users, prisma, membership };
}

describe('AuthService bearer entitlement path', () => {
  const originalAccessList = process.env.PROJECT_OPS_ACCESS_LIST;

  beforeEach(() => {
    __resetAccessListCacheForTests();
    delete process.env.PROJECT_OPS_ACCESS_LIST;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    __resetAccessListCacheForTests();
    if (originalAccessList === undefined) delete process.env.PROJECT_OPS_ACCESS_LIST;
    else process.env.PROJECT_OPS_ACCESS_LIST = originalAccessList;
  });

  it('accepts an entitled bearer and provisions its org workspace before the first MCP auth result', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(
      entitlementResponse({
        org_id: ORG_ID,
        org_name: 'Fictional Acme Studio',
        tier: 'byok',
        role: 'member',
        entitlements: ['project_ops_access'],
      }),
    );
    const { auth, createdUser, membership } = makeService();

    const user = await auth.validateJwtPayload(
      {
        iss: REALM_ISSUER,
        sub: 'fictional-keycloak-sub',
        email: 'owner@fictional.example',
        email_verified: true,
        preferred_username: 'fictional-owner',
      },
      FIXTURE_BEARER,
    );

    expect(user).toBe(createdUser);
    expect(membership.ensureEntitledWorkspace).toHaveBeenCalledWith(
      createdUser,
      ORG_ID,
      WorkspaceRole.MEMBER,
      'Fictional Acme Studio',
      { freshRole: expect.any(Function) },
    );
  });

  // AUD-PO-5 fix: a token `slug` claim is not a display name. With no org name
  // anywhere, the hint is null (placeholder + rename prompt), never the slug.
  it('does not pass a token slug claim as the workspace display-name hint', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(
      entitlementResponse({
        org_id: ORG_ID,
        tier: 'byok',
        role: 'owner',
        entitlements: ['project_ops_access'],
      }),
    );
    const { auth, createdUser, membership } = makeService();

    await auth.validateJwtPayload(
      {
        iss: REALM_ISSUER,
        sub: 'fictional-keycloak-sub',
        email: 'owner@fictional.example',
        email_verified: true,
        preferred_username: 'fictional-owner',
        slug: 'org-1a2b3c4d',
      },
      FIXTURE_BEARER,
    );

    expect(membership.ensureEntitledWorkspace).toHaveBeenCalledWith(
      createdUser,
      ORG_ID,
      WorkspaceRole.OWNER,
      null,
      { freshRole: expect.any(Function) },
    );
  });

  // Every Ops-Center org OWNER used to be minted a GLOBAL UserRole.ADMIN here,
  // which made every paying customer an admin of the shared `users` table and
  // of every ADMIN-only route. An owner is now STAFF globally and OWNER of
  // their own workspace; only the operator org's owner keeps global ADMIN.
  it('signs an org OWNER in as STAFF globally and OWNER of their workspace', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(
      entitlementResponse({
        org_id: ORG_ID,
        org_name: 'Fictional Acme Studio',
        tier: 'managed',
        role: 'owner',
        entitlements: ['project_ops_access'],
      }),
    );
    const { auth, createdUser, users, membership } = makeService();

    await auth.validateJwtPayload(
      {
        iss: REALM_ISSUER,
        sub: 'fictional-keycloak-sub',
        email: 'owner@fictional.example',
        email_verified: true,
        preferred_username: 'fictional-owner',
      },
      FIXTURE_BEARER,
    );

    expect(users.create).toHaveBeenCalledTimes(1);
    expect(users.create.mock.calls[0][0].role).toBe(UserRole.STAFF);
    expect(membership.ensureEntitledWorkspace).toHaveBeenCalledWith(
      createdUser,
      ORG_ID,
      WorkspaceRole.OWNER,
      'Fictional Acme Studio',
      { freshRole: expect.any(Function) },
    );
  });

  it('keeps global ADMIN for the owner of the operator org (DEFAULT_WORKSPACE_ID)', async () => {
    const OPERATOR_ORG = '01924a3c-0000-7000-8000-00000000a0a0';
    jest.spyOn(global, 'fetch').mockResolvedValue(
      entitlementResponse({
        org_id: OPERATOR_ORG,
        org_name: 'Fictional Operator',
        tier: 'managed',
        role: 'owner',
        entitlements: ['project_ops_access'],
      }),
    );
    const { auth, users } = makeService({ DEFAULT_WORKSPACE_ID: OPERATOR_ORG });

    await auth.validateJwtPayload(
      {
        iss: REALM_ISSUER,
        sub: 'fictional-keycloak-sub',
        email: 'operator@fictional.example',
        email_verified: true,
        preferred_username: 'fictional-operator',
      },
      FIXTURE_BEARER,
    );

    expect(users.create).toHaveBeenCalledTimes(1);
    expect(users.create.mock.calls[0][0].role).toBe(UserRole.ADMIN);
  });

  it('caches one entitlement lookup per bearer across stateless MCP requests', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(
      entitlementResponse({
        org_id: ORG_ID,
        org_name: 'Fictional Acme Studio',
        tier: 'byok',
        role: 'member',
        entitlements: ['project_ops_access'],
      }),
    );
    const { auth, createdUser, users } = makeService();
    users.findByKeycloakId.mockResolvedValue(createdUser);
    const payload = {
      iss: REALM_ISSUER,
      sub: 'fictional-keycloak-sub',
      email: 'owner@fictional.example',
      email_verified: true,
    };

    await auth.validateJwtPayload(payload, FIXTURE_BEARER);
    await auth.validateJwtPayload(payload, FIXTURE_BEARER);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects a verified bearer whose org lacks project_ops_access before user provisioning', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(
      entitlementResponse({
        org_id: ORG_ID,
        org_name: 'Fictional Acme Studio',
        tier: 'free',
        role: 'member',
        entitlements: ['contact_ops_access'],
      }),
    );
    const { auth, users, membership } = makeService();

    const error = await auth
      .validateJwtPayload(
        {
          iss: REALM_ISSUER,
          sub: 'fictional-unentitled-sub',
          email: 'member@fictional.example',
          email_verified: true,
        },
        ['fictional', 'unentitled', 'bearer'].join('-'),
      )
      .then(
        () => null,
        (caught) => caught,
      );

    expect(error).toBeInstanceOf(NoWorkspaceAccessException);
    expect((error as NoWorkspaceAccessException).getStatus()).toBe(403);
    expect((error as NoWorkspaceAccessException).getResponse()).toMatchObject({
      error: 'no_workspace_access',
      message: 'You are signed in but have no Project-Ops access. Contact your administrator.',
    });
    expect(users.findByKeycloakId).not.toHaveBeenCalled();
    expect(membership.ensureEntitledWorkspace).not.toHaveBeenCalled();
  });

  it('keeps the static allowlist behavior when entitlements are disabled', async () => {
    process.env.PROJECT_OPS_ACCESS_LIST = 'allowlisted@fictional.example:ADMIN';
    const fetchMock = jest.spyOn(global, 'fetch');
    const { auth, users, membership } = makeService({
      PROJECT_OPS_ENTITLEMENTS_ENABLED: 'false',
      PROJECT_OPS_TENANCY_ENABLED: 'false',
    });

    await auth.validateKeycloakUser(
      'fictional-keycloak-sub',
      {
        email: 'allowlisted@fictional.example',
        email_verified: true,
        preferred_username: 'allowlisted-user',
      },
      ['fictional', 'disabled', 'bearer'].join('-'),
    );

    expect(users.create).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'allowlisted@fictional.example', role: UserRole.ADMIN }),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(membership.ensureEntitledWorkspace).not.toHaveBeenCalled();
  });

  /**
   * The sign-in reconcile with a REAL MembershipService over an in-memory
   * membership table, so the cache and the write interact as in production.
   */
  describe('OWNER reconcile at sign-in (cached decisions never promote)', () => {
    const OWNER_BEARER = ['fictional', 'owner', 'bearer'].join('-');
    const MEMBER_BEARER = ['fictional', 'member', 'bearer'].join('-');
    const payload = {
      iss: REALM_ISSUER,
      sub: 'fictional-keycloak-sub',
      email: 'owner@fictional.example',
      email_verified: true,
      preferred_username: 'fictional-owner',
    };

    function memoryMemberships() {
      const rows: Array<{
        userKey: string;
        workspaceId: string;
        role: WorkspaceRole;
        status: string;
        isDefault: boolean;
      }> = [];
      const find = (userKey: string, workspaceId: string) =>
        rows.find((r) => r.userKey === userKey && r.workspaceId === workspaceId) ?? null;
      const prisma = {
        user: { findMany: jest.fn().mockResolvedValue([]) },
        workspace: {
          findUnique: jest.fn(async ({ where }: any) => ({
            id: where.id,
            slug: 'org',
            displayName: 'Fictional Acme Studio',
          })),
        },
        membership: {
          findFirst: jest.fn(
            async ({ where }: any) => rows.find((r) => r.userKey === where.userKey) ?? null,
          ),
          upsert: jest.fn(async ({ where, create }: any) => {
            const { userKey, workspaceId } = where.userKey_workspaceId;
            if (!find(userKey, workspaceId)) rows.push({ ...create });
            return find(userKey, workspaceId);
          }),
          updateMany: jest.fn(async ({ where, data }: any) => {
            let count = 0;
            for (const r of rows) {
              if (
                r.userKey === where.userKey &&
                r.workspaceId === where.workspaceId &&
                r.role === where.role
              ) {
                Object.assign(r, data);
                count++;
              }
            }
            return { count };
          }),
        },
      };
      return { prisma, rows };
    }

    function makeWithMemberships() {
      const existing = {
        id: 'fictional-local-user',
        email: 'owner@fictional.example',
        username: 'fictional-owner',
        firstName: 'Fictional',
        lastName: 'Owner',
        keycloakId: 'fictional-keycloak-sub',
        role: UserRole.STAFF,
        isActive: true,
      } as User;
      const users = {
        findByKeycloakId: jest.fn().mockResolvedValue(existing),
        create: jest.fn().mockResolvedValue(existing),
      };
      const { prisma, rows } = memoryMemberships();
      const cfg = config();
      const membership = new MembershipService(prisma as any, cfg);
      const auth = new AuthService(
        users as any,
        {} as any,
        cfg,
        prisma as any,
        {} as any,
        membership,
      );
      const roleOf = () => rows.find((r) => r.workspaceId === ORG_ID)?.role;
      return { auth, prisma, rows, roleOf };
    }

    /** Ops-Center answers by bearer: the owner bearer says owner, the member bearer says member. */
    function fetchByBearer(roles: Record<string, string>) {
      return jest.spyOn(global, 'fetch').mockImplementation(async (_url: any, init: any) => {
        const bearer = String(init?.headers?.Authorization ?? '').replace(/^Bearer /, '');
        return entitlementResponse({
          org_id: ORG_ID,
          org_name: 'Fictional Acme Studio',
          tier: 'managed',
          role: roles[bearer] ?? 'member',
          entitlements: ['project_ops_access'],
        });
      });
    }

    it('first-ever login as an org owner creates the membership as OWNER', async () => {
      fetchByBearer({ [OWNER_BEARER]: 'owner' });
      const { auth, roleOf } = makeWithMemberships();
      await auth.validateJwtPayload(payload, OWNER_BEARER);
      expect(roleOf()).toBe(WorkspaceRole.OWNER);
    });

    it('a replayed bearer from before a demotion does not hand OWNER back', async () => {
      const fetchMock = fetchByBearer({ [OWNER_BEARER]: 'owner', [MEMBER_BEARER]: 'member' });
      const { auth, prisma, roleOf } = makeWithMemberships();

      // 1. Login with the owner bearer: created as OWNER, decision cached.
      await auth.validateJwtPayload(payload, OWNER_BEARER);
      expect(roleOf()).toBe(WorkspaceRole.OWNER);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 2. Ops-Center demoted the org role; a fresh login with a new bearer
      //    demotes the membership on a FRESH (uncached) answer.
      await auth.validateJwtPayload(payload, MEMBER_BEARER);
      expect(roleOf()).toBe(WorkspaceRole.MEMBER);
      // One lookup for the gate, one uncached re-check for the demotion.
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(prisma.membership.updateMany).toHaveBeenCalledTimes(1);

      // 3. Replay the earlier owner bearer (still cached as OWNER): the
      //    existing membership is never promoted. Stays MEMBER, no write.
      await auth.validateJwtPayload(payload, OWNER_BEARER);
      expect(roleOf()).toBe(WorkspaceRole.MEMBER);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(prisma.membership.updateMany).toHaveBeenCalledTimes(1);
    });

    it('a cached member answer does not demote an OWNER the fresh answer confirms', async () => {
      // The member bearer was cached as member; Ops-Center then made the
      // user owner again (recorded in-app). The re-check asks Ops-Center
      // afresh and keeps OWNER.
      const roles: Record<string, string> = { [MEMBER_BEARER]: 'member' };
      const fetchMock = fetchByBearer(roles);
      const { auth, rows, roleOf } = makeWithMemberships();
      rows.push({
        userKey: 'fictional-keycloak-sub',
        workspaceId: ORG_ID,
        role: WorkspaceRole.MEMBER,
        status: 'ACTIVE',
        isDefault: true,
      });
      await auth.validateJwtPayload(payload, MEMBER_BEARER);
      expect(roleOf()).toBe(WorkspaceRole.MEMBER);
      rows[0].role = WorkspaceRole.OWNER; // promoted in-app or by provisioning
      roles[MEMBER_BEARER] = 'owner'; // and Ops-Center agrees now
      await auth.validateJwtPayload(payload, MEMBER_BEARER);
      expect(roleOf()).toBe(WorkspaceRole.OWNER);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('refuses the login (403, try again) when the demotion write fails, OWNER unchanged', async () => {
      fetchByBearer({ [MEMBER_BEARER]: 'member' });
      const { auth, prisma, rows, roleOf } = makeWithMemberships();
      rows.push({
        userKey: 'fictional-keycloak-sub',
        workspaceId: ORG_ID,
        role: WorkspaceRole.OWNER,
        status: 'ACTIVE',
        isDefault: true,
      });
      prisma.membership.updateMany.mockRejectedValueOnce(new Error('connection reset'));
      const error = await auth.validateJwtPayload(payload, MEMBER_BEARER).then(
        () => null,
        (caught) => caught,
      );
      expect(error).toBeInstanceOf(OwnershipReconcileException);
      expect((error as OwnershipReconcileException).getStatus()).toBe(403);
      expect((error as OwnershipReconcileException).getResponse()).toMatchObject({
        error: 'ownership_reconcile_failed',
      });
      expect(roleOf()).toBe(WorkspaceRole.OWNER);
    });

    it('refuses the login when the fresh re-check is indeterminate, OWNER unchanged', async () => {
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(
          entitlementResponse({
            org_id: ORG_ID,
            tier: 'managed',
            role: 'member',
            entitlements: ['project_ops_access'],
          }),
        )
        .mockRejectedValueOnce(new Error('ECONNRESET'));
      const { auth, prisma, rows, roleOf } = makeWithMemberships();
      rows.push({
        userKey: 'fictional-keycloak-sub',
        workspaceId: ORG_ID,
        role: WorkspaceRole.OWNER,
        status: 'ACTIVE',
        isDefault: true,
      });
      await expect(auth.validateJwtPayload(payload, MEMBER_BEARER)).rejects.toBeInstanceOf(
        OwnershipReconcileException,
      );
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(prisma.membership.updateMany).not.toHaveBeenCalled();
      expect(roleOf()).toBe(WorkspaceRole.OWNER);
    });

    it('a fresh deny on the re-check refuses the login as no access', async () => {
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(
          entitlementResponse({
            org_id: ORG_ID,
            tier: 'managed',
            role: 'member',
            entitlements: ['project_ops_access'],
          }),
        )
        .mockResolvedValueOnce(
          entitlementResponse({ org_id: ORG_ID, tier: 'free', role: 'member', entitlements: [] }),
        );
      const { auth, prisma, rows, roleOf } = makeWithMemberships();
      rows.push({
        userKey: 'fictional-keycloak-sub',
        workspaceId: ORG_ID,
        role: WorkspaceRole.OWNER,
        status: 'ACTIVE',
        isDefault: true,
      });
      await expect(auth.validateJwtPayload(payload, MEMBER_BEARER)).rejects.toBeInstanceOf(
        NoWorkspaceAccessException,
      );
      expect(prisma.membership.updateMany).not.toHaveBeenCalled();
      expect(roleOf()).toBe(WorkspaceRole.OWNER);
    });
  });
});
