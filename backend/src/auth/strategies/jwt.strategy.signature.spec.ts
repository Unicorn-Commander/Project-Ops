import { generateKeyPairSync } from 'crypto';
import { ConfigService } from '@nestjs/config';
import jwt from 'jsonwebtoken';
import { AuthService } from '../auth.service';
import { JwtStrategy } from './jwt.strategy';
import { classifyAuthenticatedRequest } from '../web-app-session';
import { setJwksPublicKey } from '../../test-compat/jwks-rsa';

let jwksPublicKey = '';

const publicKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
jwksPublicKey = publicKeyPair.publicKey.export({ format: 'pem', type: 'spki' }).toString();
setJwksPublicKey(jwksPublicKey);

const REALM_ISSUER = 'https://auth.example.com/realms/uchub';
const LOCAL_SECRET = 'synthetic-local-secret-for-signature-tests';

function makeConfig(sessionSecret = 'separate-fictional-session-secret'): ConfigService {
  const values: Record<string, string> = {
    JWT_SECRET: LOCAL_SECRET,
    PO_SESSION_JWT_SECRET: sessionSecret,
    KEYCLOAK_URL: 'https://auth.example.com',
    KEYCLOAK_REALM: 'uchub',
    KEYCLOAK_CLIENT_ID: 'project-ops',
    BRIGADE_TRUSTED_ISSUERS: '',
  };
  return {
    get: <T>(key: string, fallback?: T) => (values[key] ?? fallback) as T,
  } as unknown as ConfigService;
}

function makeStrategy(
  validate = jest.fn(async () => ({ id: 'synthetic-user' }) as any),
  config = makeConfig(),
) {
  return {
    strategy: new JwtStrategy(config, {
      validateJwtPayload: validate,
    } as unknown as AuthService),
    validate,
  };
}

function signedRealmToken(overrides: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      sub: 'synthetic-user',
      iss: REALM_ISSUER,
      azp: 'project-ops',
      aud: 'account',
      iat: now - 10,
      exp: now + 300,
      ...overrides,
    },
    publicKeyPair.privateKey,
    { algorithm: 'RS256', keyid: 'test-jwks-key' },
  );
}

function authenticate(
  strategy: JwtStrategy,
  token: string,
): Promise<{
  kind: 'success' | 'fail' | 'error';
  value: unknown;
  request: any;
}> {
  return new Promise((resolve) => {
    const request = { headers: { authorization: `Bearer ${token}` } };
    const instance = strategy as any;
    instance.success = (user: unknown) => resolve({ kind: 'success', value: user, request });
    instance.fail = (info: unknown) => resolve({ kind: 'fail', value: info, request });
    instance.error = (error: unknown) => resolve({ kind: 'error', value: error, request });
    instance.authenticate(request);
  });
}

describe('JwtStrategy signed Keycloak verification', () => {
  it('only marks a token verified by the separate local web key as H1', async () => {
    const config = makeConfig();
    const { strategy } = makeStrategy(undefined, config);
    const web = await authenticate(
      strategy,
      jwt.sign({ sub: 'synthetic-user', po_session: true }, 'separate-fictional-session-secret'),
    );
    expect(web.kind).toBe('success');
    expect(
      classifyAuthenticatedRequest(
        { ...web.request, verifiedJwt: { alg: 'HS256', payload: { po_session: true } } },
        config,
      ),
    ).toBe('H1');
    const forged = await authenticate(
      strategy,
      jwt.sign({ sub: 'synthetic-user', po_session: true }, LOCAL_SECRET),
    );
    expect(forged.kind).toBe('success');
    expect(
      classifyAuthenticatedRequest(
        { ...forged.request, verifiedJwt: { alg: 'HS256', payload: { po_session: true } } },
        config,
      ),
    ).toBe('M');
    const unset = makeConfig('');
    const withoutKey = await authenticate(
      makeStrategy(undefined, unset).strategy,
      jwt.sign({ sub: 'synthetic-user', po_session: true }, LOCAL_SECRET),
    );
    expect(withoutKey.kind).toBe('success');
    expect(
      classifyAuthenticatedRequest(
        { ...withoutKey.request, verifiedJwt: { alg: 'HS256', payload: { po_session: true } } },
        unset,
      ),
    ).toBe('M');
  });
  it('accepts a signed RS256 realm token whose azp targets Project Ops', async () => {
    const { strategy, validate } = makeStrategy();
    const result = await authenticate(strategy, signedRealmToken());

    expect(result.kind).toBe('success');
    expect(validate).toHaveBeenCalledTimes(1);
  });

  it('rejects a signed realm token with a sibling audience after signature verification', async () => {
    const { strategy, validate } = makeStrategy();
    const result = await authenticate(strategy, signedRealmToken({ azp: 'sibling-app' }));

    expect(result.kind).toBe('error');
    expect(validate).not.toHaveBeenCalled();
  });

  it('rejects an expired signed realm token before user resolution', async () => {
    const { strategy, validate } = makeStrategy();
    const result = await authenticate(
      strategy,
      signedRealmToken({
        iat: Math.floor(Date.now() / 1000) - 600,
        exp: Math.floor(Date.now() / 1000) - 300,
      }),
    );

    expect(result.kind).toBe('fail');
    expect(validate).not.toHaveBeenCalled();
  });

  it('rejects an HS256 token that claims the Keycloak issuer', async () => {
    const { strategy, validate } = makeStrategy();
    const token = jwt.sign(
      { sub: 'synthetic-user', iss: REALM_ISSUER, azp: 'project-ops' },
      LOCAL_SECRET,
      { algorithm: 'HS256' },
    );
    const result = await authenticate(strategy, token);

    expect(result.kind).toBe('fail');
    expect(validate).not.toHaveBeenCalled();
  });

  it('keeps the separate local HS256 session path working', async () => {
    const { strategy, validate } = makeStrategy();
    const token = jwt.sign({ sub: 'synthetic-user' }, LOCAL_SECRET, { algorithm: 'HS256' });
    const result = await authenticate(strategy, token);

    expect(result.kind).toBe('success');
    expect(validate).toHaveBeenCalledTimes(1);
  });

  it('rejects a signed RS256 token from an unconfigured issuer', async () => {
    const { strategy, validate } = makeStrategy();
    const result = await authenticate(
      strategy,
      jwt.sign(
        { sub: 'synthetic-user', iss: 'https://other.example.com', azp: 'project-ops' },
        publicKeyPair.privateKey,
        { algorithm: 'RS256', keyid: 'test-jwks-key' },
      ),
    );

    expect(result.kind).toBe('fail');
    expect(validate).not.toHaveBeenCalled();
  });
});
