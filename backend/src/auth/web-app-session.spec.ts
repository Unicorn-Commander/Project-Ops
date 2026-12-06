import {
  classifyAuthenticatedRequest,
  requestContext,
  assertWebAppChange,
} from './web-app-session';

const config = {
  get: (key: string) =>
    ({
      KEYCLOAK_CLIENT_ID: 'project-ops',
      KEYCLOAK_URL: 'https://sso.example.com',
      KEYCLOAK_REALM: 'example',
    })[key],
} as any;

describe('FENCE0-PO-1 authenticated caller classification', () => {
  it('inherits the caller class in async work spawned by the request', async () => {
    const req = {
      verifiedJwt: {
        alg: 'RS256',
        payload: { iss: 'https://sso.example.com/realms/example', azp: 'project-ops', sid: 's' },
      },
    } as any;
    await requestContext.run({ request: req }, async () => {
      classifyAuthenticatedRequest(req, config);
      await new Promise<void>((resolve) =>
        setImmediate(() => {
          expect(() => assertWebAppChange()).not.toThrow();
          resolve();
        }),
      );
    });
  });
  const cases = [
    ['local login', { po_session: true }, 'H1'],
    ['forged shared-secret marker', { po_session: true, sharedSecret: true }, 'M'],
    ['legacy local login', {}, 'M'],
    ['Brigade-style HS256', { sub: 'user-1' }, 'M'],
  ] as const;
  it.each(cases)('%s is classified', (_name, claims, expected) => {
    const req = {
      headers: {},
      verifiedJwt: { alg: 'HS256', payload: { sub: 'user-1', ...claims } },
      localWebSessionVerified: expected === 'H1',
    } as any;
    requestContext.run({ request: req }, () => {
      expect(classifyAuthenticatedRequest(req, config)).toBe(expected);
      expect(req.callerClass).toBe(expected);
      if (expected === 'H1') expect(() => assertWebAppChange()).not.toThrow();
      else expect(() => assertWebAppChange()).toThrow('only allowed from the Project-Ops web app');
    });
  });
  it('classifies verified realm tokens by azp and human session', () => {
    for (const [azp, expected] of [
      ['project-ops', 'H1'],
      ['meeting-ops-prod', 'H-OTHER'],
      ['connector-example', 'H-OTHER'],
    ] as const) {
      const req = {
        verifiedJwt: {
          alg: 'RS256',
          payload: { iss: 'https://sso.example.com/realms/example', azp, sid: 'session-1' },
        },
      } as any;
      expect(classifyAuthenticatedRequest(req, config)).toBe(expected);
    }
  });
  it('PATs and provisioning control-plane are distinct', () => {
    expect(classifyAuthenticatedRequest({ pat: {}, headers: {} } as any, config)).toBe('P');
    expect(
      classifyAuthenticatedRequest({ provisioningServiceJwt: {}, headers: {} } as any, config),
    ).toBe('M');
  });
});
