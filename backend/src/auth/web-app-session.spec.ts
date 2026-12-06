import jwt from 'jsonwebtoken';
import { classifyAuthenticatedRequest, requestContext, assertWebAppChange } from './web-app-session';

const secret = 'fictional-test-secret';
const config = { get: (key: string) => ({ KEYCLOAK_CLIENT_ID: 'project-ops', KEYCLOAK_URL: 'https://sso.example.com', KEYCLOAK_REALM: 'example' })[key] } as any;

describe('FENCE0-PO-1 authenticated caller classification', () => {
  const cases = [
    ['local login', { po_session: true }, 'H1'],
    ['legacy local login', {}, 'M'],
    ['Brigade-style HS256', { sub: 'user-1' }, 'M'],
  ] as const;
  it.each(cases)('%s becomes %s', (_name, claims, expected) => {
    const token = jwt.sign({ sub: 'user-1', ...claims }, secret);
    const req = { headers: { authorization: `Bearer ${token}` }, verifiedJwt: { alg: 'HS256', payload: jwt.decode(token) } } as any;
    requestContext.run({ request: req }, () => {
      expect(classifyAuthenticatedRequest(req, config)).toBe(expected);
      expect(req.callerClass).toBe(expected);
      if (expected === 'H1') expect(() => assertWebAppChange()).not.toThrow();
      else expect(() => assertWebAppChange()).toThrow('only allowed from the Project-Ops web app');
    });
  });
  it('classifies verified realm tokens by azp and human session', () => {
    for (const [azp, expected] of [['project-ops', 'H1'], ['meeting-ops-prod', 'H-OTHER'], ['connector-example', 'H-OTHER']] as const) {
      const req = { verifiedJwt: { alg: 'RS256', payload: { iss: 'https://sso.example.com/realms/example', azp, sid: 'session-1' } } } as any;
      expect(classifyAuthenticatedRequest(req, config)).toBe(expected);
    }
  });
  it('PATs and provisioning control-plane are distinct', () => {
    expect(classifyAuthenticatedRequest({ pat: {}, headers: {} } as any, config)).toBe('P');
    expect(classifyAuthenticatedRequest({ provisioningServiceJwt: {}, headers: {} } as any, config)).toBe('M');
  });
});
