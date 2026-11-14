import jsonwebtoken, { Algorithm, VerifyOptions } from 'jsonwebtoken';

/**
 * Ops-Center service JWT check for the provisioning API.
 *
 * Separate from the Keycloak audience list (lane H3). A token is accepted
 * only when its `alg` is HS256 (shared secret) or RS256 (PEM public key),
 * its `aud` matches the configured audience (default `project-ops`), its
 * `iss` matches the configured issuer (default `ops-center`; the setting can
 * change the value, never switch the check off), `iat` is present and not in
 * the future, `exp` is present, in the future and at most 60 seconds after
 * `iat`, and `jti` is a non-empty string. `none` and every other algorithm are
 * rejected. Single use of `jti` is enforced by the caller (JtiReplayStore).
 */
export interface ProvisioningJwtConfig {
  secret?: string | null;
  publicKey?: string | null;
  audience: string;
  issuer?: string | null;
  /** Seconds since the epoch; tests pass a fixed clock. */
  now?: number;
}

export const DEFAULT_PROVISIONING_ISSUER = 'ops-center';
/** Longest accepted exp - iat, in seconds. */
export const MAX_TOKEN_LIFETIME_SECONDS = 60;
/** Clock skew tolerated on iat, in seconds, so two hosts a moment apart still agree. */
export const IAT_FUTURE_LEEWAY_SECONDS = 5;

export type ServiceJwtResult =
  { ok: true; payload: Record<string, unknown> } | { ok: false; detail: string };

const INVALID = 'The token is not valid.';

function blankToUndefined(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function normalizePem(value: string | null | undefined): string | undefined {
  const trimmed = blankToUndefined(value);
  return trimmed ? trimmed.replace(/\\n/g, '\n') : undefined;
}

export function verifyProvisioningServiceJwt(
  token: string | undefined,
  config: ProvisioningJwtConfig,
): ServiceJwtResult {
  if (!token || !token.trim()) {
    return { ok: false, detail: INVALID };
  }

  const decoded = jsonwebtoken.decode(token, { complete: true });
  if (!decoded || typeof decoded === 'string' || !decoded.header) {
    return { ok: false, detail: INVALID };
  }

  const alg = decoded.header.alg;
  const secret = blankToUndefined(config.secret);
  const publicKey = normalizePem(config.publicKey);
  let key: string;
  let algorithms: Algorithm[];
  if (alg === 'HS256') {
    if (!secret) return { ok: false, detail: INVALID };
    key = secret;
    algorithms = ['HS256'];
  } else if (alg === 'RS256') {
    if (!publicKey) return { ok: false, detail: INVALID };
    key = publicKey;
    algorithms = ['RS256'];
  } else {
    return { ok: false, detail: INVALID };
  }

  const audience = config.audience.trim();
  if (!audience) return { ok: false, detail: INVALID };

  const now = config.now ?? Math.floor(Date.now() / 1000);
  const verifyOptions: VerifyOptions = {
    algorithms,
    audience,
    issuer: blankToUndefined(config.issuer) ?? DEFAULT_PROVISIONING_ISSUER,
    ignoreExpiration: false,
    clockTolerance: 0,
    clockTimestamp: now,
  };

  try {
    const verified = jsonwebtoken.verify(token, key, verifyOptions);
    if (!verified || typeof verified !== 'object') {
      return { ok: false, detail: 'The token is missing exp.' };
    }
    const payload = verified as jsonwebtoken.JwtPayload;
    if (typeof payload.exp !== 'number') {
      return { ok: false, detail: 'The token is missing exp.' };
    }
    if (typeof payload.iat !== 'number') {
      return { ok: false, detail: 'The token is missing iat.' };
    }
    if (payload.iat > now + IAT_FUTURE_LEEWAY_SECONDS) {
      return { ok: false, detail: 'The token iat is in the future.' };
    }
    if (payload.exp - payload.iat > MAX_TOKEN_LIFETIME_SECONDS) {
      return { ok: false, detail: 'The token lifetime is too long.' };
    }
    if (typeof payload.jti !== 'string' || !payload.jti.trim()) {
      return { ok: false, detail: 'The token is missing jti.' };
    }
    return { ok: true, payload: payload as Record<string, unknown> };
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'TokenExpiredError') {
      return { ok: false, detail: 'The token is expired.' };
    }
    const message = err instanceof Error ? err.message.toLowerCase() : '';
    if (message.includes('audience')) {
      return { ok: false, detail: 'The token audience is not accepted.' };
    }
    if (message.includes('issuer')) {
      return { ok: false, detail: 'The token issuer is not accepted.' };
    }
    return { ok: false, detail: INVALID };
  }
}
