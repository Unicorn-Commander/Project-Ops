import { ConfigService } from '@nestjs/config';
import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { createHash } from 'crypto';
import passport from 'passport';
import { Request } from 'express';
import { AuthService } from '../auth.service';
import { KEYCLOAK_STATE_COOKIE } from './keycloak-state';
import { KeycloakStrategy } from './keycloak.strategy';

const SECRET = 'fictional-test-secret-0123456789abcdef';
const KEYCLOAK_URL = 'https://sso.example.com';
const TOKEN_URL = `${KEYCLOAK_URL}/realms/uchub/protocol/openid-connect/token`;

describe('Keycloak strategy in local mode', () => {
  it('boots without OIDC credentials and refuses redirects/network authentication', () => {
    const config = new ConfigService({ PROJECT_OPS_AUTH_MODE: 'local', JWT_SECRET: SECRET });
    const strategy = new KeycloakStrategy(config, {} as AuthService);
    expect(() => strategy.authenticate({} as Request)).toThrow(ServiceUnavailableException);
  });

  it('PO152-R2-2: constructing without a JWT_SECRET throws (fail closed)', () => {
    const keycloakConfig = (jwtSecret: unknown) =>
      new ConfigService({
        PROJECT_OPS_AUTH_MODE: 'keycloak',
        KEYCLOAK_URL,
        KEYCLOAK_REALM: 'uchub',
        KEYCLOAK_CLIENT_ID: 'po-backend',
        KEYCLOAK_CLIENT_SECRET: 'fictional-client-secret',
        KEYCLOAK_CALLBACK_URL: '/api/v1/auth/keycloak/callback',
        ...(jwtSecret === undefined ? {} : { JWT_SECRET: jwtSecret }),
      });
    expect(() => new KeycloakStrategy(keycloakConfig(undefined), {} as AuthService)).toThrow(
      /JWT_SECRET/,
    );
    expect(() => new KeycloakStrategy(keycloakConfig(''), {} as AuthService)).toThrow(/JWT_SECRET/);
  });
});

/**
 * PO-SSO-1: state + PKCE. Drives the REAL passport-oauth2 authenticate() flow
 * through passport.authenticate (the same wiring Nest's AuthGuard uses) with a
 * stubbed token endpoint, and asserts that EVERY refused callback produces zero
 * token endpoint calls.
 */
describe('Keycloak strategy SSO state + PKCE (PO-SSO-1)', () => {
  let tokenCalls: { url: string; body: string }[];
  let userFromValidate: any;

  function makeStrategy(): any {
    tokenCalls = [];
    userFromValidate = { id: 'u-1', email: 'alice@example.com' };
    const strategyInstance: any = new KeycloakStrategy(
      new ConfigService({
        PROJECT_OPS_AUTH_MODE: 'keycloak',
        KEYCLOAK_URL,
        KEYCLOAK_REALM: 'uchub',
        KEYCLOAK_CLIENT_ID: 'po-backend',
        KEYCLOAK_CLIENT_SECRET: 'fictional-client-secret',
        KEYCLOAK_CALLBACK_URL: '/api/v1/auth/keycloak/callback',
        JWT_SECRET: SECRET,
      }),
      {
        validateKeycloakUser: jest.fn().mockResolvedValue(userFromValidate),
      } as unknown as AuthService,
    );
    // Stub the token endpoint (no network in tests): record the exchange and
    // answer with a JWT access token.
    (strategyInstance as any)._oauth2.getOAuthAccessToken = (
      code: string,
      params: Record<string, string>,
      cb: (err: any, accessToken?: string) => void,
    ) => {
      // passport-oauth2 passes the authorization code as the first arg and the
      // remaining params (grant_type, redirect_uri, code_verifier) separately.
      const body = new URLSearchParams({ code, ...params });
      tokenCalls.push({
        url: (strategyInstance as any)._oauth2._accessTokenUrl,
        body: body.toString(),
      });
      cb(null, 'eyJhbGciOiJub25lIn0.fictional-access-token');
    };
    passport.use(strategyInstance);
    return strategyInstance;
  }

  function makeContext(req: any, res: any): any {
    return {
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => res,
        getArgByIndex: (i: number) => (i === 0 ? req : res),
      }),
    };
  }

  /**
   * Run the outbound (redirect) leg through the real guard. The redirect leg
   * ends the response synchronously (passport calls res.end) and never settles
   * the guard promise, so we fire it and read the Location + Set-Cookie that
   * were written synchronously. Returns the state handle + raw cookie value.
   */
  async function beginLogin(): Promise<{ state: string; cookieRaw: string }> {
    const setCookies: string[] = [];
    const location: string[] = [];
    const res: any = {
      statusCode: undefined,
      getHeader: () => undefined,
      appendHeader: (name: string, value: string) => {
        if (name === 'Set-Cookie') setCookies.push(value);
      },
      setHeader: (name: string, value: string) => {
        if (name === 'Location') location.push(value);
      },
      end: jest.fn(),
    };
    const req: any = {
      headers: { host: 'projectops.example.com', 'x-forwarded-proto': 'https' },
      url: '/api/v1/auth/keycloak',
      connection: { encrypted: true },
      app: { get: () => false },
      res,
    };
    const guard: any = new (AuthGuard('keycloak') as any)();
    void guard.canActivate(makeContext(req, res));
    // The redirect leg runs inside the guard's async body; wait for it to
    // write Location + Set-Cookie before reading them.
    await new Promise((resolve) => setImmediate(resolve));
    expect(location).toHaveLength(1);
    const url = new URL(location[0]);
    expect(url.origin + url.pathname).toBe(
      `${KEYCLOAK_URL}/realms/uchub/protocol/openid-connect/auth`,
    );
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    const state = url.searchParams.get('state') ?? '';
    expect(state).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    const cookieRaw = setCookies
      .map((c) => c.split(';')[0])
      .find((c) => c.startsWith(`${KEYCLOAK_STATE_COOKIE}=`))
      ?.slice(KEYCLOAK_STATE_COOKIE.length + 1);
    expect(cookieRaw).toBeTruthy();
    // The challenge is the S256 hash of the verifier persisted in the cookie.
    const [handle, verifier] = decodeURIComponent(cookieRaw!).split(':');
    expect(handle).toBe(state);
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(
      url.searchParams.get('code_challenge'),
    );
    return { state, cookieRaw: cookieRaw! };
  }

  /**
   * Run the callback leg through the real guard. Resolves to the request on the
   * happy path (so the caller can read req.user) or rejects with
   * UnauthorizedException on refusal (the guard drops the strategy's custom
   * challenge message, so the refusal reason is asserted via the 0 token calls).
   */
  async function callbackWith(opts: {
    cookieRaw?: string;
    state?: string;
    code?: string;
  }): Promise<any> {
    const headers: Record<string, string> = {
      host: 'projectops.example.com',
      'x-forwarded-proto': 'https',
    };
    if (opts.cookieRaw) {
      // The browser sends the cookie value exactly as Set-Cookie stored it
      // (already percent-encoded); cookie.parse decodes it back.
      headers.cookie = `${KEYCLOAK_STATE_COOKIE}=${opts.cookieRaw}`;
    }
    // PO152-R2-1: the request carries ONLY the raw Cookie header, exactly as
    // the browser sends it. The app mounts no cookie middleware, so there is
    // no req.cookies for the store to read; it must parse the header itself.
    // (Round 1 hand-built req.cookies here, which masked the outage: in the
    // real app req.cookies is never populated, so every callback was refused.)
    const req: any = {
      headers,
      url: '/api/v1/auth/keycloak/callback',
      connection: { encrypted: true },
      query: {
        code: opts.code ?? 'AUTH-CODE',
        ...(opts.state !== undefined ? { state: opts.state } : {}),
      },
    };
    const res: any = {
      statusCode: undefined,
      getHeader: () => undefined,
      appendHeader: () => {},
      setHeader: () => {},
      end: jest.fn(),
    };
    req.res = res;
    const guard: any = new (AuthGuard('keycloak') as any)();
    await guard.canActivate(makeContext(req, res));
    return req;
  }

  it('normal login end to end: S256 verifier is sent to the token endpoint and the user is returned', async () => {
    makeStrategy();
    const { state, cookieRaw } = await beginLogin();
    const req = await callbackWith({ cookieRaw, state });

    expect(req.user).toEqual(userFromValidate);
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0].url).toBe(TOKEN_URL);
    const params = new URLSearchParams(tokenCalls[0].body);
    expect(params.get('grant_type')).toBe('authorization_code');
    expect(params.get('code')).toBe('AUTH-CODE');
    expect(params.get('redirect_uri')).toBe(
      'https://projectops.example.com/api/v1/auth/keycloak/callback',
    );
    expect(params.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The verifier the IdP accepted is the one carried in the signed cookie.
    const [, verifier] = decodeURIComponent(cookieRaw).split(':');
    expect(params.get('code_verifier')).toBe(verifier);
  });

  it('replayed state: second callback with the same cookie+state is refused, 0 further token calls', async () => {
    makeStrategy();
    const { state, cookieRaw } = await beginLogin();
    await callbackWith({ cookieRaw, state });
    expect(tokenCalls).toHaveLength(1);

    await expect(callbackWith({ cookieRaw, state })).rejects.toBeInstanceOf(UnauthorizedException);
    expect(tokenCalls).toHaveLength(1);
  });

  it('missing cookie: callback without the state cookie is refused, 0 token calls', async () => {
    makeStrategy();
    const { state } = await beginLogin();
    await expect(callbackWith({ state })).rejects.toBeInstanceOf(UnauthorizedException);
    expect(tokenCalls).toHaveLength(0);
  });

  it('missing state param: cookie present but ?state= absent is refused, 0 token calls', async () => {
    makeStrategy();
    const { cookieRaw } = await beginLogin();
    await expect(callbackWith({ cookieRaw, state: undefined })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(tokenCalls).toHaveLength(0);
  });

  it('foreign state: valid cookie but a state that was never issued is refused, 0 token calls', async () => {
    makeStrategy();
    const { cookieRaw } = await beginLogin();
    await expect(callbackWith({ cookieRaw, state: 'F'.repeat(22) })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(tokenCalls).toHaveLength(0);
  });

  it('tampered cookie: one changed character fails the HMAC, 0 token calls', async () => {
    makeStrategy();
    const { state, cookieRaw } = await beginLogin();
    const [h, v, e, s] = decodeURIComponent(cookieRaw).split(':');
    const tampered = [h, v, e, s.replace(/.$/, s.endsWith('A') ? 'B' : 'A')].join(':');
    await expect(callbackWith({ cookieRaw: tampered, state })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(tokenCalls).toHaveLength(0);
  });

  it('F92-15: userinfo fetch is time-boxed and a timeout takes the network-failure path', async () => {
    makeStrategy();
    const { state, cookieRaw } = await beginLogin();
    // Stub the IdP as hung: never resolve until the caller's signal aborts.
    // If validate() stopped passing an AbortSignal this would hang to the
    // test timeout, so the test pins the signal as well as the error path.
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input: unknown, init: any) => {
        expect(String(input)).toBe(`${KEYCLOAK_URL}/realms/uchub/protocol/openid-connect/userinfo`);
        expect(init.signal).toBeInstanceOf(AbortSignal);
        return new Promise((_resolve: unknown, reject: (e?: unknown) => void) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), {
            once: true,
          });
        });
      });
    try {
      const req = await callbackWith({ cookieRaw, state });
      // The catch in validate() logs and falls back to the callback profile,
      // so the login still completes (no new refusal), exactly like any
      // other userinfo network error.
      expect(req.user).toEqual(userFromValidate);
      expect(tokenCalls).toHaveLength(1);
    } finally {
      fetchMock.mockRestore();
    }
  }, 10_000);

  it('expired cookie: a state past its 600 s lifetime is refused, 0 token calls', async () => {
    makeStrategy();
    // Mint the state on the real clock (exp = now + 600 s), then run the
    // callback with a clock 601 s later so the signed exp is in the past.
    const { state, cookieRaw } = await beginLogin();
    const realNow = Date.now.bind(Date);
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + 601_000);
    try {
      await expect(callbackWith({ cookieRaw, state })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    } finally {
      nowSpy.mockRestore();
    }
    expect(tokenCalls).toHaveLength(0);
  });
});
