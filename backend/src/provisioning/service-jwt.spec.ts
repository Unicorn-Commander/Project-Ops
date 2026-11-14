import { generateKeyPairSync, randomUUID } from 'crypto';
import jsonwebtoken from 'jsonwebtoken';
import { verifyProvisioningServiceJwt } from './service-jwt';

const SECRET = 'fictional-provisioning-secret';

function signHs(options: jsonwebtoken.SignOptions = {}, payload: Record<string, unknown> = {}) {
  return jsonwebtoken.sign({ sub: 'ops-center', jti: randomUUID(), ...payload }, SECRET, {
    algorithm: 'HS256',
    audience: 'project-ops',
    issuer: 'ops-center',
    expiresIn: 60,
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
    const token = jsonwebtoken.sign({ sub: 'ops-center', jti: randomUUID() }, SECRET, {
      algorithm: 'HS256',
      audience: 'project-ops',
      issuer: 'ops-center',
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
    const token = jsonwebtoken.sign({ sub: 'ops-center', jti: randomUUID() }, privateKey, {
      algorithm: 'RS256',
      audience: 'project-ops',
      issuer: 'ops-center',
      expiresIn: 60,
    });
    const stored = publicKey.replace(/\n/g, '\\n');
    expect(
      verifyProvisioningServiceJwt(token, { publicKey: stored, audience: 'project-ops' }).ok,
    ).toBe(true);
    expect(verifyProvisioningServiceJwt(token, config).ok).toBe(false);
  });
  it('requires the issuer ops-center by default and lets the setting change only the value', () => {
    const wrong = verifyProvisioningServiceJwt(signHs({ issuer: 'someone-else' }), config);
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.detail).toMatch(/issuer/i);

    const noIssuer = jsonwebtoken.sign({ jti: randomUUID() }, SECRET, {
      algorithm: 'HS256',
      audience: 'project-ops',
      expiresIn: 60,
    });
    expect(verifyProvisioningServiceJwt(noIssuer, config).ok).toBe(false);
    // A blank setting falls back to the default; it never disables the check.
    expect(verifyProvisioningServiceJwt(noIssuer, { ...config, issuer: '  ' }).ok).toBe(false);

    const custom = signHs({ issuer: 'ops-center-staging' });
    expect(verifyProvisioningServiceJwt(custom, config).ok).toBe(false);
    expect(
      verifyProvisioningServiceJwt(custom, { ...config, issuer: 'ops-center-staging' }).ok,
    ).toBe(true);
  });

  it('rejects a lifetime over 60 seconds and accepts exactly 60', () => {
    const long = verifyProvisioningServiceJwt(signHs({ expiresIn: 61 }), config);
    expect(long.ok).toBe(false);
    if (!long.ok) expect(long.detail).toMatch(/lifetime/i);
    expect(verifyProvisioningServiceJwt(signHs({ expiresIn: 60 }), config).ok).toBe(true);
  });

  it('rejects a missing iat and an iat in the future', () => {
    const now = Math.floor(Date.now() / 1000);
    const raw = (payload: Record<string, unknown>, noTimestamp = false) =>
      jsonwebtoken.sign({ jti: randomUUID(), ...payload }, SECRET, {
        algorithm: 'HS256',
        audience: 'project-ops',
        issuer: 'ops-center',
        noTimestamp,
      });
    const noIat = raw({ exp: now + 30 }, true);
    const missing = verifyProvisioningServiceJwt(noIat, config);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.detail).toMatch(/iat/i);

    const future = raw({ iat: now + 30, exp: now + 60 });
    const ahead = verifyProvisioningServiceJwt(future, config);
    expect(ahead.ok).toBe(false);
    if (!ahead.ok) expect(ahead.detail).toMatch(/future/i);
  });

  it('rejects a missing or blank jti', () => {
    const noJti = jsonwebtoken.sign({ sub: 'ops-center' }, SECRET, {
      algorithm: 'HS256',
      audience: 'project-ops',
      issuer: 'ops-center',
      expiresIn: 60,
    });
    const missing = verifyProvisioningServiceJwt(noJti, config);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.detail).toMatch(/jti/i);
    expect(verifyProvisioningServiceJwt(signHs({}, { jti: ' ' }), config).ok).toBe(false);
  });
});
