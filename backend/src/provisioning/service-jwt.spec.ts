import { generateKeyPairSync } from 'crypto';
import jsonwebtoken from 'jsonwebtoken';
import { verifyProvisioningServiceJwt } from './service-jwt';

const SECRET = 'fictional-provisioning-secret';

function signHs(options: jsonwebtoken.SignOptions = {}, payload: Record<string, unknown> = {}) {
  return jsonwebtoken.sign({ sub: 'ops-center', ...payload }, SECRET, {
    algorithm: 'HS256',
    audience: 'project-ops',
    expiresIn: '5m',
    ...options,
  });
}

describe('verifyProvisioningServiceJwt', () => {
  const config = { secret: SECRET, audience: 'project-ops' };

  it('accepts an HS256 token with the expected audience and exp', () => {
    const result = verifyProvisioningServiceJwt(signHs(), config);
    expect(result.ok).toBe(true);
  });

  it('rejects a token whose audience is not project-ops', () => {
    const result = verifyProvisioningServiceJwt(signHs({ audience: 'email-ops' }), config);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.detail).toMatch(/audience/i);
  });

  it('rejects an expired exp', () => {
    const token = jsonwebtoken.sign({ sub: 'ops-center' }, SECRET, {
      algorithm: 'HS256',
      audience: 'project-ops',
      expiresIn: -10,
    });
    const result = verifyProvisioningServiceJwt(token, config);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.detail).toMatch(/expired/i);
  });

  it('rejects a token with no exp', () => {
    const token = jsonwebtoken.sign({ sub: 'ops-center' }, SECRET, {
      algorithm: 'HS256',
      audience: 'project-ops',
      noTimestamp: true,
    });
    const result = verifyProvisioningServiceJwt(token, config);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.detail).toMatch(/exp/i);
  });

  it('rejects alg none and an HS256 token when only a public key is configured', () => {
    const none = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub: 'ops-center', aud: 'project-ops', exp: Math.floor(Date.now() / 1000) + 60 })).toString('base64url')}.`;
    expect(verifyProvisioningServiceJwt(none, config).ok).toBe(false);
    expect(
      verifyProvisioningServiceJwt(signHs(), { publicKey: 'not-used', audience: 'project-ops' }).ok,
    ).toBe(false);
  });

  it('accepts RS256 with the configured public key', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const token = jsonwebtoken.sign({ sub: 'ops-center' }, privateKey, {
      algorithm: 'RS256',
      audience: 'project-ops',
      expiresIn: '5m',
    });
    const stored = publicKey.replace(/\n/g, '\\n');
    expect(
      verifyProvisioningServiceJwt(token, { publicKey: stored, audience: 'project-ops' }).ok,
    ).toBe(true);
    expect(verifyProvisioningServiceJwt(token, config).ok).toBe(false);
  });
});
