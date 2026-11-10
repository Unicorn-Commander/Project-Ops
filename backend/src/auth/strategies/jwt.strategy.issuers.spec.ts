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

  it('enforces audience even when the legacy escape hatch is disabled', async () => {
    const values: Record<string, string> = {
      JWT_SECRET: 'fictional-local-secret',
      OIDC_TRUSTED_ISSUERS: `${issuerA},${issuerB}`,
      KEYCLOAK_CLIENT_ID: 'project-ops',
      KEYCLOAK_ENFORCE_AUDIENCE: 'false',
      BRIGADE_TRUSTED_ISSUERS: '',
    };
    const config = { get: (key: string) => values[key] } as ConfigService;
    const enforced = new JwtStrategy(config, {
      validateJwtPayload: validate,
    } as unknown as AuthService);
    await expect(
      enforced.validate({
        iss: issuerB,
        sub: 'same-sub',
        azp: 'sibling',
        aud: 'account',
        iat: 1,
        exp: 2,
      } as any),
    ).rejects.toThrow();
    expect(validate).not.toHaveBeenCalled();
  });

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
