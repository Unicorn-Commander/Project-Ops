import { generateKeyPairSync } from 'crypto';
import { ConfigService } from '@nestjs/config';
import jwt from 'jsonwebtoken';
import { AuthService } from '../auth.service';
import { JwtStrategy } from './jwt.strategy';
import { clearJwksKeysForUri, setJwksKeyForUri } from '../../test-compat/jwks-rsa';

const issuerA = 'https://a.example.com/realms/uchub';
const issuerB = 'https://b.example.com/realms/uchub';
const keyA = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyB = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwksA = 'https://a.example.com/realms/uchub/certs';
const jwksB = 'https://b.example.com/realms/uchub/certs';

function token(issuer: string, key: typeof keyA, kid: string, extra = {}): string {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      iss: issuer,
      sub: 'same-sub',
      aud: 'account',
      azp: 'project-ops',
      iat: now,
      exp: now + 300,
      ...extra,
    },
    key.privateKey,
    { algorithm: 'RS256', keyid: kid },
  );
}

function authenticate(strategy: JwtStrategy, bearer: string): Promise<string> {
  return new Promise((resolve) => {
    const instance = strategy as any;
    instance.success = () => resolve('success');
    instance.fail = () => resolve('fail');
    instance.error = () => resolve('error');
    instance.authenticate({ headers: { authorization: `Bearer ${bearer}` } });
  });
}

describe('OIDC issuer allowlist', () => {
  let discovery: jest.SpyInstance;
  let validate: jest.Mock;
  let strategy: JwtStrategy;

  beforeEach(() => {
    clearJwksKeysForUri();
    setJwksKeyForUri(
      jwksA,
      'kid-a',
      keyA.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    );
    setJwksKeyForUri(
      jwksB,
      'kid-b',
      keyB.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    );
    discovery = jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      const issuer = url.replace('/.well-known/openid-configuration', '');
      return {
        ok: true,
        json: async () => ({ issuer, jwks_uri: issuer === issuerA ? jwksA : jwksB }),
      } as Response;
    });
    const values: Record<string, string> = {
      JWT_SECRET: 'fictional-local-secret',
      KEYCLOAK_URL: 'https://a.example.com',
      KEYCLOAK_REALM: 'uchub',
      KEYCLOAK_CLIENT_ID: 'project-ops',
      OIDC_TRUSTED_ISSUERS: `${issuerA},${issuerB}`,
      BRIGADE_TRUSTED_ISSUERS: '',
    };
    const config = { get: (key: string) => values[key] } as ConfigService;
    validate = jest.fn(async () => ({ id: 'fictional-user' }));
    strategy = new JwtStrategy(config, { validateJwtPayload: validate } as unknown as AuthService);
  });

  afterEach(() => {
    discovery.mockRestore();
    clearJwksKeysForUri();
  });

  it('verifies each issuer against its own discovered JWKS and caches discovery', async () => {
    expect(await authenticate(strategy, token(issuerA, keyA, 'kid-a'))).toBe('success');
    expect(await authenticate(strategy, token(issuerB, keyB, 'kid-b'))).toBe('success');
    expect(await authenticate(strategy, token(issuerB, keyB, 'kid-b'))).toBe('success');
    expect(discovery.mock.calls.map(([url]) => url)).toEqual([
      `${issuerA}/.well-known/openid-configuration`,
      `${issuerB}/.well-known/openid-configuration`,
    ]);
  });

  it('rejects unknown and lookalike issuers without fetching discovery', async () => {
    expect(await authenticate(strategy, token(`${issuerA}/extra`, keyA, 'kid-a'))).toBe('fail');
    expect(await authenticate(strategy, token('https://unknown.example.com', keyA, 'kid-a'))).toBe(
      'fail',
    );
    expect(discovery).not.toHaveBeenCalled();
    expect(validate).not.toHaveBeenCalled();
  });

  it('rejects a token claiming A with a kid and signature only in B', async () => {
    expect(await authenticate(strategy, token(issuerA, keyB, 'kid-b'))).toBe('fail');
    expect(validate).not.toHaveBeenCalled();
  });

  it('keeps KEYCLOAK_ENFORCE_AUDIENCE as the switch with an allowlist', async () => {
    const values: Record<string, string> = {
      JWT_SECRET: 'fictional-local-secret',
      OIDC_TRUSTED_ISSUERS: `${issuerA},${issuerB}`,
      KEYCLOAK_CLIENT_ID: 'project-ops',
      KEYCLOAK_ENFORCE_AUDIENCE: 'false',
      BRIGADE_TRUSTED_ISSUERS: '',
    };
    const config = { get: (key: string) => values[key] } as ConfigService;
    const unenforced = new JwtStrategy(config, {
      validateJwtPayload: validate,
    } as unknown as AuthService);
    await expect(
      unenforced.validate({
        iss: issuerB,
        sub: 'same-sub',
        azp: 'sibling',
        aud: 'account',
        iat: 1,
        exp: 2,
      } as any),
    ).resolves.toMatchObject({ id: 'fictional-user' });
    expect(validate).toHaveBeenCalledTimes(1);
  });

  it('uses an optional exact-issuer audience list without changing the primary realm', async () => {
    const values: Record<string, string> = {
      JWT_SECRET: 'fictional-local-secret',
      KEYCLOAK_URL: 'https://a.example.com',
      KEYCLOAK_REALM: 'uchub',
      KEYCLOAK_CLIENT_ID: 'project-ops',
      OIDC_TRUSTED_ISSUERS: `${issuerA},${issuerB}`,
      OIDC_ISSUER_AUDIENCES: JSON.stringify({ [issuerB]: ['dev-project-ops'] }),
      BRIGADE_TRUSTED_ISSUERS: '',
    };
    const config = { get: (key: string) => values[key] } as ConfigService;
    const perIssuer = new JwtStrategy(config, {
      validateJwtPayload: validate,
    } as unknown as AuthService);
    expect(await authenticate(perIssuer, token(issuerA, keyA, 'kid-a'))).toBe('success');
    expect(
      await authenticate(perIssuer, token(issuerB, keyB, 'kid-b', { azp: 'dev-project-ops' })),
    ).toBe('success');
    expect(await authenticate(perIssuer, token(issuerB, keyB, 'kid-b'))).toBe('error');
    expect(validate).toHaveBeenCalledTimes(2);
  });

  it('keeps allow-listed Keycloak machine federation actors accepted', async () => {
    const values: Record<string, string> = {
      JWT_SECRET: 'fictional-local-secret',
      KEYCLOAK_URL: 'https://a.example.com',
      KEYCLOAK_REALM: 'uchub',
      KEYCLOAK_CLIENT_ID: 'project-ops',
      OIDC_TRUSTED_ISSUERS: `${issuerA},${issuerB}`,
      PROJECT_OPS_FEDERATION_ACTORS: 'meeting-ops',
      BRIGADE_TRUSTED_ISSUERS: '',
    };
    const config = { get: (key: string) => values[key] } as ConfigService;
    const auth = new AuthService({} as any, {} as any, config, {} as any, {} as any, {} as any);
    const resolvedActor = jest.spyOn(auth, 'validateJwtPayload');
    const withActor = new JwtStrategy(config, auth);
    expect(
      await authenticate(
        withActor,
        token(issuerA, keyA, 'kid-a', {
          azp: 'meeting-ops',
          preferred_username: 'service-account-meeting-ops',
        }),
      ),
    ).toBe('success');
    expect(resolvedActor).toHaveBeenCalledTimes(1);
    await expect(resolvedActor.mock.results[0].value).resolves.toMatchObject({
      id: 'federation:meeting-ops',
      __isFederationActor: true,
    });
  });

  it('keeps locally signed session and unrelated-issuer service JWTs accepted', async () => {
    const session = jwt.sign({ sub: 'fictional-user' }, 'fictional-local-secret', {
      algorithm: 'HS256',
    });
    const service = jwt.sign(
      { sub: 'fictional-service', iss: 'https://service.example.com' },
      'fictional-local-secret',
      { algorithm: 'HS256' },
    );
    const spoofedOidc = jwt.sign(
      { sub: 'fictional-user', iss: issuerB },
      'fictional-local-secret',
      { algorithm: 'HS256' },
    );
    expect(await authenticate(strategy, session)).toBe('success');
    expect(await authenticate(strategy, service)).toBe('success');
    expect(await authenticate(strategy, spoofedOidc)).toBe('fail');
    expect(validate).toHaveBeenCalledTimes(2);
  });

  it('F92-15: a hung OIDC discovery is time-boxed and the token is refused', async () => {
    discovery.mockImplementation(async (_input: any, init: any) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      // Stub the IdP as hung: never resolve until the caller's signal fires.
      await new Promise<void>((_, reject) => {
        init!.signal.addEventListener('abort', () => reject(init!.signal.reason), {
          once: true,
        });
      });
      throw new Error('unreachable');
    });
    // The discovery rejection propagates to Passport as a failed authentication
    // (the provider calls done(err), which Passport maps to fail, not error):
    // the token is refused and validate() is never consulted.
    expect(await authenticate(strategy, token(issuerA, keyA, 'kid-a'))).toBe('fail');
    expect(validate).not.toHaveBeenCalled();
  }, 10_000);

  it('ignores token-supplied key URLs and rejects future and wrong-audience tokens', async () => {
    expect(await authenticate(strategy, token(issuerA, keyB, 'kid-b', { jwks_uri: jwksB }))).toBe(
      'fail',
    );
    const headerUrlToken = jwt.sign(
      {
        iss: issuerA,
        sub: 'same-sub',
        azp: 'project-ops',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 300,
      },
      keyB.privateKey,
      { algorithm: 'RS256', header: { alg: 'RS256', kid: 'kid-b', jku: jwksB } },
    );
    expect(await authenticate(strategy, headerUrlToken)).toBe('fail');
    expect(
      await authenticate(
        strategy,
        token(issuerA, keyA, 'kid-a', { nbf: Math.floor(Date.now() / 1000) + 600 }),
      ),
    ).toBe('fail');
    expect(
      await authenticate(
        strategy,
        token(issuerA, keyA, 'kid-a', { azp: 'sibling', aud: 'account' }),
      ),
    ).toBe('error');
    expect(
      discovery.mock.calls.every(([url]) => url === `${issuerA}/.well-known/openid-configuration`),
    ).toBe(true);
  });
});
