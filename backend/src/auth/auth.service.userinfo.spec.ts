import { ConfigService } from '@nestjs/config';
import { UnauthorizedException } from '@nestjs/common';
import { User, UserRole } from '@prisma/client';
import { MembershipService } from '../common/workspace/membership.service';
import { withWorkspaceLockDouble } from '../test-compat/workspace-lock-double';
import { AuthService } from './auth.service';
import { NoWorkspaceAccessException } from './no-workspace-access.exception';
import { __resetAccessListCacheForTests, resolveUserAccess } from './access-list';
import { userinfoEndpointForIssuer } from './userinfo';

/**
 * PO-CONN-1 + PO-CONN-2a..2d: a web AI connector (a Claude-shaped public
 * client) signs in with a valid uchub token whose claims carry NO email
 * (exp/iat/auth_time/jti/iss/aud/sub/typ/azp/sid/scope/uc_uid). The JIT and
 * the email link need an email, so validateJwtPayload must recover the
 * standard claims from the IdP's own userinfo endpoint (trusted issuer only,
 * sub verified, 3 s timeout) and then continue through validateKeycloakUser
 * UNCHANGED.
 *
 * PO-CONN-2a: a token carrying act / client_id is a machine or delegated
 * credential — it NEVER triggers the fetch and its email_verified can never
 * drive an identity link (an unbound local user must not be linked from it).
 * PO-CONN-2b: EVERY test mocks global fetch and the suite fails if the real
 * fetch is ever reached (no test may hit the network).
 * PO-CONN-2c: the already-linked check looks up the issuer-NAMESPACED
 * keycloakId (oidc:<b64url(iss)>:<b64url(sub)> for secondary issuers), the
 * same key validateKeycloakUser stores — a linked secondary-issuer user pays
 * no userinfo call.
 * PO-CONN-2d: a first fetch per bearer (token digest, never the token) is
 * cached until the token's own exp (cap 900 s, 5,000 entries), INCLUDING
 * negative results, so a valid token costs exactly one fetch.
 *
 * PO-CONN-3: restores main's issuer-namespacing behaviour — an ADDITIONAL
 * trusted issuer ALWAYS namespaces (even a raw sub that itself starts with
 * `oidc:`), while a pre-namespaced sub arriving for the PRIMARY issuer is
 * refused; a userinfo result whose computed cache ttl <= 0 (no or past exp)
 * is never inserted into the per-bearer cache.
 */
describe('AuthService no-email connector sign-in (PO-CONN-1, PO-CONN-2a..2d)', () => {
  const ISSUER = 'https://auth.fictional.example/realms/uchub';
  const USERINFO_URL = userinfoEndpointForIssuer(ISSUER);
  const UNTRUSTED_ISSUER = 'https://rogue.fictional.example/realms/uchub';
  const SECONDARY_ISSUER = 'https://sso.fictional.example/realms/uchub';
  const SECONDARY_SUB = '2e4d8b3f-0000-7000-8000-0000000000c2';
  const SUB = '1f3c9a2e-0000-7000-8000-0000000000c1';
  const EMAIL = 'connector-person@fictional.example';

  // A connector-shaped human session: NO email claim, human markers present
  // (sid + azp), the MCP scope set. This is the measured production shape.
  const connectorPayload = {
    iss: ISSUER,
    aud: ['uchub-connector', 'account'],
    sub: SUB,
    typ: 'Bearer',
    azp: 'uchub-connector',
    sid: 'fictional-sid-1',
    scope: 'openid mcp offline_access',
    uc_uid: SUB,
    exp: 9999999999,
    iat: 1764267060,
    auth_time: 1764267060,
    jti: 'fictional-jti',
  };

  const userinfoResponse = (body: unknown, status = 200) =>
    ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    }) as Response;

  function makeService(users: Record<string, any>) {
    const usersService = {
      findByKeycloakId: jest.fn(async (id: string) => users[id] ?? null),
      findOne: jest.fn(async (id: string) => users[id] ?? null),
      create: jest.fn(async (input: any) => ({
        ...input,
        id: `created-${users.size + 1}`,
        isActive: true,
        tokenVersion: 0,
      })),
    };
    const config = {
      get: (key: string, fallback?: unknown) => process.env[key] ?? fallback,
    } as unknown as ConfigService;
    // PO-231: SSO runs in one transaction behind the workspace lock set, so
    // the double backs the user reads/writes on the transaction client with
    // the same `users` map; there are no memberships or invitations.
    const byId = (id: string) => Object.values(users).find((u: any) => u.id === id) ?? null;
    const prisma: any = withWorkspaceLockDouble({
      user: {
        findUnique: jest.fn(async ({ where }: any) =>
          where.keycloakId !== undefined ? (users[where.keycloakId] ?? null) : byId(where.id),
        ),
        findUniqueOrThrow: jest.fn(async ({ where }: any) => byId(where.id)),
        findMany: jest.fn().mockResolvedValue([]),
        // Like the usersService double before it, a created row is not stored:
        // every request in these tests is a first sign-in.
        create: jest.fn(async ({ data }: any) => ({
          ...data,
          id: `created-${Object.keys(users).length + 1}`,
          isActive: true,
          tokenVersion: 0,
        })),
        updateMany: jest.fn(async () => ({ count: 0 })),
      },
      membership: { findMany: jest.fn().mockResolvedValue([]) },
      workspaceInvitation: { findMany: jest.fn().mockResolvedValue([]) },
    });
    const auth = new AuthService(
      usersService as any,
      {} as any,
      config,
      prisma,
      {} as any,
      new MembershipService(prisma, config),
    );
    return { auth, usersService };
  }

  const originalAccessList = process.env.PROJECT_OPS_ACCESS_LIST;
  const originalTrusted = process.env.OIDC_TRUSTED_ISSUERS;
  const originalKeycloakUrl = process.env.KEYCLOAK_URL;
  const originalKeycloakRealm = process.env.KEYCLOAK_REALM;

  // PO-CONN-2b: the real network fetch is replaced with a hard-failing
  // stand-in for the WHOLE suite; each test then mocks the spy itself. If a
  // test forgets to mock, the call throws the sentinel above and the test
  // fails loudly instead of hitting the wire.
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    __resetAccessListCacheForTests();
    process.env.PROJECT_OPS_ACCESS_LIST = `${EMAIL}:STAFF`;
    process.env.OIDC_TRUSTED_ISSUERS = ISSUER;
    process.env.KEYCLOAK_URL = 'https://auth.fictional.example';
    process.env.KEYCLOAK_REALM = 'uchub';
    fetchSpy = jest.spyOn(global, 'fetch');
    fetchSpy.mockImplementation((() => {
      throw new Error('REAL FETCH REACHED IN TEST — mock global.fetch in this test');
    }) as unknown as typeof fetch);
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    jest.restoreAllMocks();
    __resetAccessListCacheForTests();
    if (originalAccessList === undefined) delete process.env.PROJECT_OPS_ACCESS_LIST;
    else process.env.PROJECT_OPS_ACCESS_LIST = originalAccessList;
    if (originalTrusted === undefined) delete process.env.OIDC_TRUSTED_ISSUERS;
    else process.env.OIDC_TRUSTED_ISSUERS = originalTrusted;
    if (originalKeycloakUrl === undefined) delete process.env.KEYCLOAK_URL;
    else process.env.KEYCLOAK_URL = originalKeycloakUrl;
    if (originalKeycloakRealm === undefined) delete process.env.KEYCLOAK_REALM;
    else process.env.KEYCLOAK_REALM = originalKeycloakRealm;
  });

  it('provisions an entitled no-email human connector exactly like the email-claim path (test 1)', async () => {
    // Sanity: the email the IdP will return is ENTITLED by the same gate.
    expect(resolveUserAccess(EMAIL)).toMatchObject({ allowed: true, role: UserRole.STAFF });

    fetchSpy.mockResolvedValue(
      userinfoResponse({
        sub: SUB,
        email: EMAIL,
        email_verified: true,
        given_name: 'Connector',
        family_name: 'Person',
        preferred_username: 'connector-person',
      }),
    );
    const { auth, usersService } = makeService({});
    const access = await auth.validateJwtPayload({ ...connectorPayload }, 'fictional-access-token');

    expect(access.email).toBe(EMAIL);
    expect(access.keycloakId).toBe(SUB);
    expect(access.role).toBe(UserRole.STAFF);
    expect(usersService.findByKeycloakId).toHaveBeenCalledWith(SUB);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      USERINFO_URL,
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'Bearer fictional-access-token' }),
      }),
    );
  });

  it('keeps the unchanged gate: an unentitled no-email connector gets NoWorkspaceAccessException (test 2)', async () => {
    process.env.PROJECT_OPS_ACCESS_LIST = 'other@fictional.example:STAFF';
    __resetAccessListCacheForTests();
    fetchSpy.mockResolvedValue(
      userinfoResponse({
        sub: SUB,
        email: 'non-entitled@fictional.example',
        email_verified: true,
      }),
    );
    const { auth } = makeService({});
    const error = await auth
      .validateJwtPayload({ ...connectorPayload }, 'fictional-access-token')
      .then(
        () => null,
        (caught) => caught,
      );

    expect(error).toBeInstanceOf(NoWorkspaceAccessException);
    expect((error as NoWorkspaceAccessException).getStatus()).toBe(403);
    // The connector-shaped bearer did cost its one userinfo fetch.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect((auth as any).prisma.user.create).not.toHaveBeenCalled();
  });

  it('refuses a userinfo whose sub does not match the token, creating no user (test 3)', async () => {
    // The IdP answers for a DIFFERENT subject than the token claims: that is a
    // forged/misrouted token and must be refused exactly as today (no email,
    // no sub-as-email -> the gate denies), with no user created.
    fetchSpy.mockResolvedValue(
      userinfoResponse({
        sub: 'aaaa-bbbb-cccc',
        email: 'other@fictional.example',
        email_verified: true,
      }),
    );
    const { auth } = makeService({});
    const error = await auth
      .validateJwtPayload({ ...connectorPayload }, 'fictional-access-token')
      .then(
        () => null,
        (caught) => caught,
      );

    expect(error).toBeInstanceOf(NoWorkspaceAccessException);
    expect((auth as any).prisma.user.create).not.toHaveBeenCalled();
  });

  it('behaves as today when the userinfo endpoint errors (test 4)', async () => {
    fetchSpy.mockRejectedValue(new Error('ECONNRESET'));
    const { auth } = makeService({});
    const error = await auth
      .validateJwtPayload({ ...connectorPayload }, 'fictional-access-token')
      .then(
        () => null,
        (caught) => caught,
      );

    expect(error).toBeInstanceOf(NoWorkspaceAccessException);
    expect((auth as any).prisma.user.create).not.toHaveBeenCalled();
  });

  it('never calls userinfo when the sub is already linked by keycloakId (test 5)', async () => {
    const existing = {
      id: 'linked-local-id',
      email: EMAIL,
      username: 'connector-person',
      role: UserRole.STAFF,
      isActive: true,
      keycloakId: SUB,
      tokenVersion: 0,
    } as User;
    fetchSpy.mockResolvedValue(userinfoResponse({ sub: SUB, email: EMAIL, email_verified: true }));
    const { auth } = makeService({ [SUB]: existing });

    await expect(
      auth.validateJwtPayload({ ...connectorPayload }, 'fictional-access-token'),
    ).resolves.toMatchObject({
      id: 'linked-local-id',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('never fetches userinfo for a token whose iss is not trusted (test 6)', async () => {
    fetchSpy.mockResolvedValue(userinfoResponse({ sub: SUB, email: EMAIL, email_verified: true }));
    const { auth } = makeService({});
    const error = await auth
      .validateJwtPayload({ ...connectorPayload, iss: UNTRUSTED_ISSUER }, 'fictional-access-token')
      .then(
        () => null,
        (caught) => caught,
      );

    expect(fetchSpy).not.toHaveBeenCalled();
    // Not a trusted realm token for us: the sub-as-email fallback cannot apply
    // (the sub is an opaque id, no local user), so it is refused as today.
    expect(error).toBeInstanceOf(UnauthorizedException);
  });

  it('never fetches userinfo for a federation/machine token (client credentials, azp markers) (test 7)', async () => {
    fetchSpy.mockResolvedValue(userinfoResponse({ sub: SUB, email: EMAIL, email_verified: true }));
    const { auth } = makeService({});
    const principal = (await auth.validateJwtPayload(
      {
        iss: ISSUER,
        aud: 'account',
        sub: 'b3b1f0a2-0000-7000-8000-000000000009',
        azp: 'uchub-connector',
        preferred_username: 'service-account-uchub-connector',
      } as any,
      'fictional-access-token',
    )) as any;

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(principal.__isFederationActor).toBe(true);
    expect(principal.id).toBe('federation:uchub-connector');
  });

  it('never fetches userinfo for a non-human session, even when the sub is email-shaped (test 8)', async () => {
    // A realm token with a non-human session shape (no sid/session_state, no
    // email claim) whose sub happens to be email-shaped: the sub-as-email
    // fallback still governs (and is refused by the gate, as today), but the
    // PO-CONN-1 fetch is for HUMAN sessions only — nothing is fetched.
    process.env.PROJECT_OPS_ACCESS_LIST = 'other@fictional.example:STAFF';
    __resetAccessListCacheForTests();
    fetchSpy.mockResolvedValue(userinfoResponse({ sub: SUB, email: EMAIL, email_verified: true }));
    const { auth } = makeService({});
    await expect(
      auth.validateJwtPayload(
        { iss: ISSUER, aud: 'account', sub: 'someone@fictional.example' },
        'fictional-access-token',
      ),
    ).rejects.toBeInstanceOf(NoWorkspaceAccessException);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // PO-CONN-2a: a token with act.client_id / client_id never fetches, and its
  // email_verified can never link an unbound local user.
  it('a sid + act.client_id + email_verified token never fetches and does not link an unbound user (PO-CONN-2a)', async () => {
    process.env.OIDC_TRUSTED_ISSUERS = `${ISSUER},${SECONDARY_ISSUER}`;
    const unbound = {
      id: 'unbound-local-id',
      email: EMAIL,
      username: 'connector-person',
      role: UserRole.STAFF,
      isActive: true,
      keycloakId: null,
      password: 'hashed-not-real',
      localLoginAllowed: false,
      tokenVersion: 0,
    } as unknown as User;
    fetchSpy.mockResolvedValue(userinfoResponse({ sub: SUB, email: EMAIL, email_verified: true }));
    const { auth } = makeService({});
    // Seed the unbound row so the email-link path WOULD find it if it ran —
    // the point is to prove it never does (no link, no rekey, no create).
    const prisma = (auth as any).prisma as {
      user: { findMany: jest.Mock };
    };
    prisma.user.findMany.mockResolvedValue([unbound]);

    const error = await auth
      .validateJwtPayload(
        {
          ...connectorPayload,
          act: { sub: 'on-behalf-actor', client_id: 'uchub-connector' },
        },
        'fictional-access-token',
      )
      .then(
        () => null,
        (caught) => caught,
      );

    expect(error).toBeInstanceOf(NoWorkspaceAccessException);
    expect(fetchSpy).not.toHaveBeenCalled();
    // The unbound row must stay unlinked (no keycloakId, no rekey, no create).
    expect(prisma.user.findMany).not.toHaveBeenCalled();
    expect((auth as any).prisma.user.create).not.toHaveBeenCalled();
  });

  it('a sid + client_id + email_verified token never fetches and does not link an unbound user (PO-CONN-2a)', async () => {
    const unbound = {
      id: 'unbound-local-id-2',
      email: EMAIL,
      username: 'connector-person',
      role: UserRole.STAFF,
      isActive: true,
      keycloakId: null,
      password: 'hashed-not-real',
      localLoginAllowed: false,
      tokenVersion: 0,
    } as unknown as User;
    fetchSpy.mockResolvedValue(userinfoResponse({ sub: SUB, email: EMAIL, email_verified: true }));
    const { auth } = makeService({});
    const prisma = (auth as any).prisma as {
      user: { findMany: jest.Mock };
    };
    prisma.user.findMany.mockResolvedValue([unbound]);

    const error = await auth
      .validateJwtPayload(
        { ...connectorPayload, client_id: 'uchub-connector' },
        'fictional-access-token',
      )
      .then(
        () => null,
        (caught) => caught,
      );

    expect(error).toBeInstanceOf(NoWorkspaceAccessException);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(prisma.user.findMany).not.toHaveBeenCalled();
    expect((auth as any).prisma.user.create).not.toHaveBeenCalled();
  });

  // PO-CONN-2c: the already-linked check must look up the SAME key
  // validateKeycloakUser stores (keycloakIdForIssuer). ISSUERS CONFIGURED,
  // secondary issuer: the row is stored under
  // oidc:<b64url(iss)>:<b64url(sub)> (validateKeycloakUser namespaces a fresh
  // raw-sub token for a secondary issuer). The check must compute the SAME key
  // — a raw-sub lookup would miss the stored row and fall through to the
  // fetch, re-paying the IdP call for an already-linked user on every request.
  it('a linked secondary-issuer user makes no userinfo call (PO-CONN-2c)', async () => {
    process.env.OIDC_TRUSTED_ISSUERS = `${ISSUER},${SECONDARY_ISSUER}`;
    const namespacedKey = `oidc:${Buffer.from(SECONDARY_ISSUER).toString(
      'base64url',
    )}:${Buffer.from(SECONDARY_SUB).toString('base64url')}`;
    const existing = {
      id: 'linked-secondary-id',
      email: EMAIL,
      username: EMAIL,
      role: UserRole.STAFF,
      isActive: true,
      keycloakId: namespacedKey,
      tokenVersion: 0,
    } as User;
    fetchSpy.mockResolvedValue(
      userinfoResponse({ sub: SECONDARY_SUB, email: EMAIL, email_verified: true }),
    );
    const { auth, usersService } = makeService({ [namespacedKey]: existing });

    await expect(
      auth.validateJwtPayload(
        {
          ...connectorPayload,
          iss: SECONDARY_ISSUER,
          sub: SECONDARY_SUB,
          sid: 'fictional-sid-2',
          azp: 'uchub-connector',
          uc_uid: SECONDARY_SUB,
        },
        'fictional-access-token',
      ),
    ).resolves.toMatchObject({ id: 'linked-secondary-id' });
    expect(usersService.findByKeycloakId).toHaveBeenCalledWith(namespacedKey);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // PO-CONN-3 / P2-1: an ADDITIONAL trusted issuer ALWAYS namespaces — even a
  // raw sub that itself starts with `oidc:` (main wrapped it; the head's early
  // return used to leave it unchanged and then refuse it). The row is stored
  // under the double-wrapped key, and a steady-state token with the same
  // issuer and sub resolves to exactly that row.
  it('an additional-issuer oidc:-prefixed raw sub is accepted and namespaced (PO-CONN-3 P2-1)', async () => {
    process.env.OIDC_TRUSTED_ISSUERS = `${ISSUER},${SECONDARY_ISSUER}`;
    const secondaryOidcSub = 'oidc:cross-app-raw-sub';
    const namespacedKey = `oidc:${Buffer.from(SECONDARY_ISSUER).toString(
      'base64url',
    )}:${Buffer.from(secondaryOidcSub).toString('base64url')}`;
    const existing = {
      id: 'linked-secondary-oidc-id',
      email: EMAIL,
      username: EMAIL,
      role: UserRole.STAFF,
      isActive: true,
      keycloakId: namespacedKey,
      tokenVersion: 0,
    } as User;
    fetchSpy.mockResolvedValue(
      userinfoResponse({ sub: secondaryOidcSub, email: EMAIL, email_verified: true }),
    );
    const { auth, usersService } = makeService({ [namespacedKey]: existing });

    await expect(
      auth.validateJwtPayload(
        {
          ...connectorPayload,
          iss: SECONDARY_ISSUER,
          sub: secondaryOidcSub,
          sid: 'fictional-sid-3',
          azp: 'uchub-connector',
          uc_uid: secondaryOidcSub,
        },
        'fictional-access-token',
      ),
    ).resolves.toMatchObject({ id: 'linked-secondary-oidc-id' });
    // The SAME namespaced key the row was stored under:
    expect(usersService.findByKeycloakId).toHaveBeenCalledWith(namespacedKey);
  });

  // PO-CONN-3 / P2-1 (refusal side): a pre-namespaced (oidc:...) sub arriving
  // for the PRIMARY issuer with issuers configured is a malformed or cross-app
  // subject and is refused — main's refusal, kept exactly. (The userinfo fetch
  // is attempted first, before validateKeycloakUser runs; the point is that the
  // refused subject still gets NO user.)
  it('a primary-issuer oidc:-prefixed sub is refused (PO-CONN-3 P2-1)', async () => {
    fetchSpy.mockResolvedValue(
      userinfoResponse({ sub: 'oidc:stolen-sub', email: EMAIL, email_verified: true }),
    );
    const { auth } = makeService({});
    await expect(
      auth.validateJwtPayload(
        { ...connectorPayload, sub: 'oidc:stolen-sub', uc_uid: 'oidc:stolen-sub' },
        'fictional-access-token',
      ),
    ).rejects.toThrow('Invalid subject for primary identity');
    expect((auth as any).prisma.user.create).not.toHaveBeenCalled();
  });

  // PO-CONN-3 / P3-1: a userinfo result for a token with no `exp` (computed
  // ttl <= 0) is used for THIS request but never inserted into the per-bearer
  // cache: a zero/never-live entry would only evict a live one without ever
  // being served.
  it('does not insert a cache entry when the token has no exp (ttl <= 0) (PO-CONN-3 P3-1)', async () => {
    fetchSpy.mockResolvedValue(userinfoResponse({ sub: SUB, email: EMAIL, email_verified: true }));
    const { auth } = makeService({});
    const token = 'fictional-access-token-p31';

    await auth.validateJwtPayload({ ...connectorPayload, exp: undefined }, token);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect((auth as any).cachedUserInfoFor(token)).toBeUndefined();
    expect((auth as any).userInfoCache.size).toBe(0);

    // Second request with the same bearer: no cached entry to reuse, so the
    // (already-allowed) result is re-fetched — one fetch per REQUEST for a
    // token that cannot be cached, by design.
    await auth.validateJwtPayload({ ...connectorPayload, exp: undefined }, token);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect((auth as any).cachedUserInfoFor(token)).toBeUndefined();
  });

  // PO-CONN-2d: the first fetch per bearer (positive OR negative) is cached
  // until the token's own exp, so a second request with the same token pays
  // nothing.
  it('caches a positive userinfo result per bearer until the token exp (PO-CONN-2d)', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = nowSec + 300;
    fetchSpy.mockResolvedValue(userinfoResponse({ sub: SUB, email: EMAIL, email_verified: true }));
    const { auth } = makeService({});
    const token = 'fictional-access-token-2d';
    const payload = { ...connectorPayload, exp };

    await auth.validateJwtPayload(payload, token);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect((auth as any).cachedUserInfoFor(token)).toBeDefined();
    expect((auth as any).cachedUserInfoFor(token).result?.email).toBe(EMAIL);

    // Same bearer again: cache hit, NO second fetch.
    await auth.validateJwtPayload(payload, token);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('bounds the per-bearer userinfo cache (5,000 entries, oldest evicted) (PO-CONN-2d)', async () => {
    // The map is bounded: one entry per distinct bearer, evicting the oldest
    // once the cap is passed. The production cap is 5,000 (asserted via the
    // service's own constant); to exercise the eviction path in a bounded
    // test time, the cap getter is driven to 3 for this test only.
    fetchSpy.mockResolvedValue(userinfoResponse({ sub: SUB, email: EMAIL, email_verified: true }));
    const { auth } = makeService({});
    const nowSec = Math.floor(Date.now() / 1000);
    // The production cap, straight from the service:
    expect((auth as any).userInfoCacheSizeCap()).toBe(5_000);
    // Drive the cap getter to 3 so the eviction path runs in a small loop:
    Object.defineProperty(auth, 'userInfoCacheSizeCap', {
      value: () => 3,
      configurable: true,
    });
    for (let i = 0; i < 4; i += 1) {
      await auth.validateJwtPayload(
        { ...connectorPayload, exp: nowSec + 300, jti: `jti-${i}` },
        `fictional-token-${i}`,
      );
    }
    // One slot past the cap of 3: the oldest (first) entry was evicted, and
    // the newest is still present.
    expect((auth as any).userInfoCache.size).toBe(3);
    expect((auth as any).cachedUserInfoFor('fictional-token-3')?.result?.email).toBe(EMAIL);
    expect((auth as any).cachedUserInfoFor('fictional-token-0')).toBeUndefined();
  });

  it('caches a NEGATIVE (null) userinfo result per bearer, one fetch total (PO-CONN-2d)', async () => {
    // A non-200 answer is a negative result: it is cached exactly like a
    // positive one, so an unentitled valid token pays ONE fetch per token, not
    // per request.
    fetchSpy.mockResolvedValue(userinfoResponse(null, 500));
    const { auth } = makeService({});
    const token = 'fictional-access-token-2d-negative';

    await expect(auth.validateJwtPayload({ ...connectorPayload }, token)).rejects.toBeInstanceOf(
      NoWorkspaceAccessException,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const cached = (auth as any).cachedUserInfoFor(token);
    expect(cached).toBeDefined();
    expect(cached.result).toBeNull();

    // Second request with the same bearer: the cached null is reused, no fetch.
    await expect(auth.validateJwtPayload({ ...connectorPayload }, token)).rejects.toBeInstanceOf(
      NoWorkspaceAccessException,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
