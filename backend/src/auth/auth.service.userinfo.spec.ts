import { ConfigService } from '@nestjs/config';
import { UnauthorizedException } from '@nestjs/common';
import { User, UserRole } from '@prisma/client';
import { AuthService } from './auth.service';
import { NoWorkspaceAccessException } from './no-workspace-access.exception';
import { __resetAccessListCacheForTests, resolveUserAccess } from './access-list';
import { userinfoEndpointForIssuer } from './userinfo';

/**
 * PO-CONN-1: a web AI connector (a Claude-shaped public client) signs in with a
 * valid uchub token whose claims carry NO email (exp/iat/auth_time/jti/iss/
 * aud/sub/typ/azp/sid/scope/uc_uid). The JIT and the email link need an email,
 * so validateJwtPayload must recover the standard claims from the IdP's own
 * userinfo endpoint (trusted issuer only, sub verified, 3 s timeout) and then
 * continue through validateKeycloakUser UNCHANGED.
 */
describe('AuthService no-email connector sign-in (PO-CONN-1)', () => {
  const ISSUER = 'https://auth.fictional.example/realms/uchub';
  const USERINFO_URL = userinfoEndpointForIssuer(ISSUER);
  const UNTRUSTED_ISSUER = 'https://rogue.fictional.example/realms/uchub';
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
    const config = { get: (key: string) => process.env[key] } as unknown as ConfigService;
    const prisma = {
      user: { findMany: jest.fn().mockResolvedValue([]) },
      workspaceInvitation: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const auth = new AuthService(
      usersService as any,
      {} as any,
      config,
      prisma as any,
      {} as any,
      {} as any,
    );
    return { auth, usersService };
  }

  const originalAccessList = process.env.PROJECT_OPS_ACCESS_LIST;
  const originalTrusted = process.env.OIDC_TRUSTED_ISSUERS;
  const originalKeycloakUrl = process.env.KEYCLOAK_URL;
  const originalKeycloakRealm = process.env.KEYCLOAK_REALM;

  beforeEach(() => {
    __resetAccessListCacheForTests();
    process.env.PROJECT_OPS_ACCESS_LIST = `${EMAIL}:STAFF`;
    process.env.OIDC_TRUSTED_ISSUERS = ISSUER;
    process.env.KEYCLOAK_URL = 'https://auth.fictional.example';
    process.env.KEYCLOAK_REALM = 'uchub';
  });

  afterEach(() => {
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

    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(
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
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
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
    const { auth, usersService } = makeService({});
    const error = await auth
      .validateJwtPayload({ ...connectorPayload }, 'fictional-access-token')
      .then(
        () => null,
        (caught) => caught,
      );

    expect(error).toBeInstanceOf(NoWorkspaceAccessException);
    expect((error as NoWorkspaceAccessException).getStatus()).toBe(403);
    expect(usersService.create).not.toHaveBeenCalled();
  });

  it('refuses a userinfo whose sub does not match the token, creating no user (test 3)', async () => {
    // The IdP answers for a DIFFERENT subject than the token claims: that is a
    // forged/misrouted token and must be refused exactly as today (no email,
    // no sub-as-email -> the gate denies), with no user created.
    jest.spyOn(global, 'fetch').mockResolvedValue(
      userinfoResponse({
        sub: 'aaaa-bbbb-cccc',
        email: 'other@fictional.example',
        email_verified: true,
      }),
    );
    const { auth, usersService } = makeService({});
    const error = await auth
      .validateJwtPayload({ ...connectorPayload }, 'fictional-access-token')
      .then(
        () => null,
        (caught) => caught,
      );

    expect(error).toBeInstanceOf(NoWorkspaceAccessException);
    expect(usersService.create).not.toHaveBeenCalled();
  });

  it('behaves as today when the userinfo endpoint errors (test 4)', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    const { auth, usersService } = makeService({});
    const error = await auth
      .validateJwtPayload({ ...connectorPayload }, 'fictional-access-token')
      .then(
        () => null,
        (caught) => caught,
      );

    expect(error).toBeInstanceOf(NoWorkspaceAccessException);
    expect(usersService.create).not.toHaveBeenCalled();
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
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(userinfoResponse({ sub: SUB, email: EMAIL, email_verified: true }));
    const { auth } = makeService({ [SUB]: existing });

    await expect(
      auth.validateJwtPayload({ ...connectorPayload }, 'fictional-access-token'),
    ).resolves.toMatchObject({
      id: 'linked-local-id',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never fetches userinfo for a token whose iss is not trusted (test 6)', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(userinfoResponse({ sub: SUB, email: EMAIL, email_verified: true }));
    const { auth } = makeService({});
    const error = await auth
      .validateJwtPayload({ ...connectorPayload, iss: UNTRUSTED_ISSUER }, 'fictional-access-token')
      .then(
        () => null,
        (caught) => caught,
      );

    expect(fetchMock).not.toHaveBeenCalled();
    // Not a trusted realm token for us: the sub-as-email fallback cannot apply
    // (the sub is an opaque id, no local user), so it is refused as today.
    expect(error).toBeInstanceOf(UnauthorizedException);
  });

  it('never fetches userinfo for a federation/machine token (client credentials, azp markers) (test 7)', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(userinfoResponse({ sub: SUB, email: EMAIL, email_verified: true }));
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

    expect(fetchMock).not.toHaveBeenCalled();
    expect(principal.__isFederationActor).toBe(true);
    expect(principal.id).toBe('federation:uchub-connector');
  });

  it('never fetches userinfo for a non-human session, even when the sub is email-shaped', async () => {
    // A realm token with a non-human session shape (no sid/session_state, no
    // email claim) whose sub happens to be email-shaped: the sub-as-email
    // fallback still governs (and is refused by the gate, as today), but the
    // PO-CONN-1 fetch is for HUMAN sessions only — nothing is fetched.
    process.env.PROJECT_OPS_ACCESS_LIST = 'other@fictional.example:STAFF';
    __resetAccessListCacheForTests();
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(userinfoResponse({ sub: SUB, email: EMAIL, email_verified: true }));
    const { auth } = makeService({});
    await expect(
      auth.validateJwtPayload(
        { iss: ISSUER, aud: 'account', sub: 'someone@fictional.example' },
        'fictional-access-token',
      ),
    ).rejects.toBeInstanceOf(NoWorkspaceAccessException);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
