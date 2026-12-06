import { ConfigService } from '@nestjs/config';
import { User, UserRole, WorkspaceRole } from '@prisma/client';
import { AuthService } from './auth.service';
import { MembershipService } from '../common/workspace/membership.service';
import { withWorkspaceLockDouble } from '../test-compat/workspace-lock-double';
import { OwnershipReconcileException } from '../common/workspace/ownership-reconcile.exception';
import { NoWorkspaceAccessException } from './no-workspace-access.exception';
import { __resetAccessListCacheForTests } from './access-list';
import { userinfoEndpointForIssuer } from './userinfo';
import { ProblemDocumentException } from '../common/http/problem-document';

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

/**
 * PO-231: SSO runs in ONE transaction behind the workspace lock set, with a
 * real MembershipService. This routes the transaction client's user reads and
 * creates to the usersService double (so its spies keep their meaning), reads
 * memberships from `rows`, and answers the lock statement (every planned
 * workspace is an open row unless the double has a `workspace.findUnique`).
 */
function ssoPrisma(prisma: any, users: any, rows: any[] = []) {
  const keyMatches = (where: any, userKey: string) =>
    typeof where.userKey === 'object' && where.userKey !== null
      ? where.userKey.in.includes(userKey)
      : where.userKey === userKey;
  const originalFindFirst = prisma.membership?.findFirst;
  prisma.user = {
    findMany: jest.fn().mockResolvedValue([]),
    ...prisma.user,
    findUnique: jest.fn(async ({ where }: any) =>
      where.keycloakId !== undefined ? users.findByKeycloakId(where.keycloakId) : null,
    ),
    create: jest.fn(async ({ data }: any) => users.create(data)),
    updateMany: jest.fn(async () => ({ count: 0 })),
  };
  prisma.membership = {
    ...prisma.membership,
    findMany: jest.fn(async ({ where }: any) =>
      rows.filter(
        (r) =>
          keyMatches(where, r.userKey) && (where.status === undefined || r.status === where.status),
      ),
    ),
    findFirst: jest.fn(async (args: any) => {
      const where = args.where;
      if (typeof where.userKey === 'object' && where.userKey !== null) {
        return (
          rows.find(
            (r) =>
              keyMatches(where, r.userKey) &&
              (where.workspaceId === undefined || r.workspaceId === where.workspaceId) &&
              (where.role === undefined || r.role === where.role),
          ) ?? null
        );
      }
      return originalFindFirst ? originalFindFirst(args) : null;
    }),
  };
  return withWorkspaceLockDouble(prisma);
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
  const rows: any[] = [];
  const prisma: any = ssoPrisma({}, users, rows);
  const cfg = config(overrides);
  const membership = new MembershipService(prisma, cfg);
  // The entitlement write itself is covered by entitled-workspace.spec and
  // the PostgreSQL suite; here it records the call and the membership.
  jest
    .spyOn(membership, 'ensureEntitledWorkspaceLocked')
    .mockImplementation(async (_tx, _locks, user, org, role) => {
      if (org !== membership.bootstrapWorkspaceId) {
        rows.push({
          userKey: MembershipService.membershipKey(user),
          workspaceId: org,
          role,
          status: 'ACTIVE',
          isDefault: true,
          createdAt: new Date(),
        });
      }
      return org;
    });
  const auth = new AuthService(users as any, {} as any, cfg, prisma, {} as any, membership);
  return { auth, createdUser, users, prisma, membership };
}

/** The entitlement write's (user, org, role, display-name hint) arguments. */
const provisionedWith = (membership: MembershipService) =>
  (membership.ensureEntitledWorkspaceLocked as jest.Mock).mock.calls.map((call: any[]) =>
    call.slice(2, 6),
  );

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
    expect(provisionedWith(membership)).toEqual([
      [createdUser, ORG_ID, WorkspaceRole.MEMBER, 'Fictional Acme Studio'],
    ]);
  });

  it('refuses a locked entitled workspace before any identity mutation', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(
      entitlementResponse({
        org_id: ORG_ID,
        tier: 'byok',
        role: 'member',
        entitlements: ['project_ops_access'],
      }),
    );
    const { auth, users, prisma, membership } = makeService();
    // The entitled workspace row the ONE lock statement returns is suspended.
    prisma.workspace = {
      findUnique: jest.fn(async ({ where }: any) => ({
        id: where.id,
        status: where.id === ORG_ID ? 'suspended' : 'active',
      })),
    };

    const refusal = await auth
      .validateKeycloakUser(
        'fictional-keycloak-sub',
        {
          email: 'owner@fictional.example',
          email_verified: true,
          preferred_username: 'fictional-owner',
        },
        FIXTURE_BEARER,
      )
      .then(
        () => null,
        (caught) => caught,
      );
    expect(refusal).toBeInstanceOf(ProblemDocumentException);
    expect(refusal.getResponse()).toMatchObject({
      code: 'workspace_suspended',
      workspace_id: ORG_ID,
    });
    expect(users.create).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(membership.ensureEntitledWorkspaceLocked).not.toHaveBeenCalled();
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

    expect(provisionedWith(membership)).toEqual([[createdUser, ORG_ID, WorkspaceRole.OWNER, null]]);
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
    expect(provisionedWith(membership)).toEqual([
      [createdUser, ORG_ID, WorkspaceRole.OWNER, 'Fictional Acme Studio'],
    ]);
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
    expect(membership.ensureEntitledWorkspaceLocked).not.toHaveBeenCalled();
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
    expect(membership.ensureEntitledWorkspaceLocked).not.toHaveBeenCalled();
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
      const { prisma: base, rows } = memoryMemberships();
      const prisma = ssoPrisma(base, users, rows);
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

/**
 * PO-REMOVE-2: a removed member stays removed. Removal tombstones the
 * membership as REVOKED (PO-REMOVE-1); the Ops-Center org entitlement still
 * entitles the person, so EVERY sign-in path — the browser callback
 * (validateKeycloakUser) and the MCP bearer path (validateJwtPayload,
 * including the PO-CONN-1 userinfo fallback for a no-email connector token) —
 * must leave the REVOKED row REVOKED and create no ACTIVE row for THAT
 * workspace. Their other workspaces are unaffected.
 */
describe('PO-REMOVE-2: sign-in never undoes a removal', () => {
  const REMOVED_BEARER = ['fictional', 'removed', 'bearer'].join('-');
  const OTHER_WS = '01924a3c-0000-7000-8000-000000000999';

  /** AuthService over a REAL MembershipService and an in-memory membership table. */
  function harness(overrides: Record<string, string | undefined> = {}) {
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
        // Where-aware (PO-REMOVE LOW-4 fidelity): honour workspaceId and the
        // status filter (a value, or { not }) so the `status: { not: REVOKED }`
        // hasAny read in ensureEntitledWorkspace is actually exercised.
        findFirst: jest.fn(async ({ where }: any) => {
          const statusOk = (r: { status: string }) => {
            if (typeof where.status === 'string') return r.status === where.status;
            if (where.status?.not !== undefined) return r.status !== where.status.not;
            return true;
          };
          return (
            rows.find(
              (r) =>
                r.userKey === where.userKey &&
                (where.workspaceId === undefined || r.workspaceId === where.workspaceId) &&
                statusOk(r),
            ) ?? null
          );
        }),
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
    const users = {
      findByKeycloakId: jest.fn().mockResolvedValue(existing),
      create: jest.fn().mockResolvedValue(existing),
    };
    ssoPrisma(prisma, users, rows);
    const cfg = config(overrides);
    const membership = new MembershipService(prisma as any, cfg);
    const auth = new AuthService(
      users as any,
      {} as any,
      cfg,
      prisma as any,
      {} as any,
      membership,
    );
    return { auth, prisma, rows, users };
  }

  const entitledBody = {
    org_id: ORG_ID,
    org_name: 'Fictional Acme Studio',
    tier: 'managed',
    role: 'member',
    entitlements: ['project_ops_access'],
  };

  beforeEach(() => {
    __resetAccessListCacheForTests();
    delete process.env.PROJECT_OPS_ACCESS_LIST;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    __resetAccessListCacheForTests();
    delete process.env.PROJECT_OPS_ACCESS_LIST;
  });

  it('validateKeycloakUser with an entitled org leaves the REVOKED row REVOKED and creates no ACTIVE row', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(entitlementResponse(entitledBody));
    const { auth, rows } = harness();
    rows.push({
      userKey: 'fictional-keycloak-sub',
      workspaceId: ORG_ID,
      role: WorkspaceRole.MEMBER,
      status: 'REVOKED',
      isDefault: false,
    });
    rows.push({
      userKey: 'fictional-keycloak-sub',
      workspaceId: OTHER_WS,
      role: WorkspaceRole.MEMBER,
      status: 'ACTIVE',
      isDefault: true,
    });

    await auth.validateKeycloakUser(
      'fictional-keycloak-sub',
      { email: 'owner@fictional.example', email_verified: true },
      REMOVED_BEARER,
    );

    const removed = rows.filter((r) => r.workspaceId === ORG_ID);
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({ status: 'REVOKED' });
    // Their other workspace is unaffected.
    expect(rows.find((r) => r.workspaceId === OTHER_WS)).toMatchObject({ status: 'ACTIVE' });
  });

  it('the MCP bearer path with the PO-CONN-1 userinfo fallback leaves the REVOKED row REVOKED', async () => {
    const userinfoUrl = userinfoEndpointForIssuer(REALM_ISSUER);
    jest.spyOn(global, 'fetch').mockImplementation((async (url: any) => {
      if (String(url) === userinfoUrl) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sub: 'fictional-keycloak-sub',
            email: 'owner@fictional.example',
            email_verified: true,
          }),
        } as Response;
      }
      return entitlementResponse(entitledBody);
    }) as unknown as typeof fetch);
    // A connector-shaped human session: NO email claim; the email comes back
    // only from the (stubbed) IdP userinfo endpoint.
    const connectorPayload = {
      iss: REALM_ISSUER,
      aud: ['uchub-connector', 'account'],
      sub: 'fictional-keycloak-sub',
      typ: 'Bearer',
      azp: 'uchub-connector',
      sid: 'fictional-sid-remove-2',
      scope: 'openid mcp offline_access',
      uc_uid: 'fictional-keycloak-sub',
      exp: 9999999999,
      iat: 1764267060,
      auth_time: 1764267060,
      jti: 'fictional-jti-remove-2',
    };
    const { auth, rows, users } = harness({
      KEYCLOAK_URL: 'https://auth.fictional.example',
      KEYCLOAK_REALM: 'fictional',
    });
    // Not yet linked by sub: the userinfo fallback must run (and it does —
    // the fetch mock above is what answers it).
    users.findByKeycloakId.mockResolvedValue(null);
    rows.push({
      userKey: 'fictional-keycloak-sub',
      workspaceId: ORG_ID,
      role: WorkspaceRole.MEMBER,
      status: 'REVOKED',
      isDefault: false,
    });

    const user = await auth.validateJwtPayload(connectorPayload, REMOVED_BEARER);

    expect(user).toBeDefined();
    const removed = rows.filter((r) => r.workspaceId === ORG_ID);
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({ status: 'REVOKED' });
  });
});

/**
 * POREM-R4-14: the JIT sign-in gate that consults a pending invitation must
 * ignore an invitation that predates a removal — the same rule the accept
 * fence enforces. Tenancy on, entitlements off, no allowlist: a pending
 * invitation is the only way a brand-new SSO subject gets in.
 */
describe('POREM-R4-14: the JIT invitation gate respects a removal', () => {
  const SUB = 'idp-sub-removed-no-user';
  const EMAIL = 'dana@fictional.example';

  const OTHER_WS = 'workspace-that-also-invited-dana';

  // `others`: further pending invitations for the same email (POREM-FU-B).
  // One with `revokedAt` set (or null) sits behind a tombstone in its own
  // workspace; one without has none.
  function jitHarness(
    invitationCreatedAt: Date,
    tombstone: { revokedAt: Date | null } | null,
    others: Array<{ workspaceId: string; createdAt: Date; revokedAt?: Date | null }> = [],
  ) {
    const created: User[] = [];
    const tombstones = new Map<string, { revokedAt: Date | null }>();
    if (tombstone) tombstones.set(ORG_ID, tombstone);
    for (const o of others)
      if (o.revokedAt !== undefined) tombstones.set(o.workspaceId, { revokedAt: o.revokedAt });
    const users = {
      findByKeycloakId: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (data: any) => {
        const u = { id: 'u-new', isActive: true, ...data } as User;
        created.push(u);
        return u;
      }),
    };
    const prisma = {
      user: { findMany: jest.fn().mockResolvedValue([]) },
      workspaceInvitation: {
        // Every pending invitation for the email, newest first (the order
        // the query asks for): the gate must look past the first one.
        findMany: jest.fn(async () =>
          [
            { id: 'inv-1', workspaceId: ORG_ID, createdAt: invitationCreatedAt },
            ...others.map((o, i) => ({
              id: `inv-other-${i}`,
              workspaceId: o.workspaceId,
              createdAt: o.createdAt,
            })),
          ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
        ),
      },
      membership: {
        findFirst: jest.fn(async ({ where }: any) => {
          const tombstone = tombstones.get(where.workspaceId);
          if (!tombstone) return null;
          if (where.userKey !== SUB) return null;
          if (where.status !== 'REVOKED') return null;
          // Honour OR: [{ revokedAt: null }, { revokedAt: { gte: createdAt } }].
          const blocked = where.OR.some((clause: any) =>
            clause.revokedAt === null
              ? tombstone.revokedAt === null
              : tombstone.revokedAt !== null && tombstone.revokedAt >= clause.revokedAt.gte,
          );
          return blocked ? { userKey: SUB } : null;
        }),
      },
    };
    const cfg = config({
      PROJECT_OPS_ENTITLEMENTS_ENABLED: 'false',
      PROJECT_OPS_TENANCY_ENABLED: 'true',
    });
    ssoPrisma(prisma, users);
    const auth = new AuthService(
      users as any,
      {} as any,
      cfg,
      prisma as any,
      {} as any,
      new MembershipService(prisma as any, cfg),
    );
    return { auth, users, created };
  }

  const signIn = (auth: AuthService) =>
    auth.validateKeycloakUser(SUB, { email: EMAIL, email_verified: true }, 'no-bearer');

  it('refuses a JIT sign-in whose only invitation predates the removal', async () => {
    const { auth, users } = jitHarness(new Date(Date.now() - 900_000), {
      revokedAt: new Date(Date.now() - 600_000),
    });
    await expect(signIn(auth)).rejects.toThrow(NoWorkspaceAccessException);
    expect(users.create).not.toHaveBeenCalled();
  });

  it('refuses when the tombstone has no stamp (fails closed)', async () => {
    const { auth, users } = jitHarness(new Date(Date.now() - 900_000), { revokedAt: null });
    await expect(signIn(auth)).rejects.toThrow(NoWorkspaceAccessException);
    expect(users.create).not.toHaveBeenCalled();
  });

  it('admits a JIT sign-in whose invitation postdates the removal', async () => {
    const { auth, users } = jitHarness(new Date(Date.now() - 60_000), {
      revokedAt: new Date(Date.now() - 600_000),
    });
    await expect(signIn(auth)).resolves.toBeDefined();
    expect(users.create).toHaveBeenCalled();
  });

  it('POREM-FU-B: a good older invitation to another workspace admits, although the NEWEST invitation predates a removal', async () => {
    const { auth, users } = jitHarness(
      new Date(Date.now() - 300_000),
      { revokedAt: new Date(Date.now() - 60_000) },
      [{ workspaceId: OTHER_WS, createdAt: new Date(Date.now() - 900_000) }],
    );
    await expect(signIn(auth)).resolves.toBeDefined();
    expect(users.create).toHaveBeenCalledTimes(1);
  });

  it('POREM-FU-B: refuses when EVERY pending invitation predates a removal in its workspace', async () => {
    const { auth, users } = jitHarness(
      new Date(Date.now() - 300_000),
      { revokedAt: new Date(Date.now() - 60_000) },
      [
        {
          workspaceId: OTHER_WS,
          createdAt: new Date(Date.now() - 900_000),
          revokedAt: new Date(Date.now() - 600_000),
        },
        { workspaceId: 'workspace-with-a-null-stamp', createdAt: new Date(), revokedAt: null },
      ],
    );
    await expect(signIn(auth)).rejects.toThrow(NoWorkspaceAccessException);
    expect(users.create).not.toHaveBeenCalled();
  });
});
