import jsonwebtoken, { Algorithm, VerifyOptions } from 'jsonwebtoken';

/**
 * Ops-Center service JWT check for the provisioning API.
 *
 * Separate from the Keycloak audience list (lane H3). A token is accepted
 * only when its `alg` is HS256 (shared secret) or RS256 (PEM public key),
 * its `aud` matches the configured audience (default `project-ops`), and
 * `exp` is present and in the future. `none` and every other algorithm are
 * rejected. The issuer is checked only when PROVISIONING_JWT_ISSUER is set.
 */
export interface ProvisioningJwtConfig {
  secret?: string | null;
  publicKey?: string | null;
  audience: string;
  issuer?: string | null;
}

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

  const verifyOptions: VerifyOptions = {
    algorithms,
    audience,
    ignoreExpiration: false,
    clockTolerance: 0,
  };
  const issuer = blankToUndefined(config.issuer);
  if (issuer) verifyOptions.issuer = issuer;

  try {
    const verified = jsonwebtoken.verify(token, key, verifyOptions);
    if (!verified || typeof verified !== 'object') {
      return { ok: false, detail: 'The token is missing exp.' };
    }
    const payload = verified as jsonwebtoken.JwtPayload;
    if (typeof payload.exp !== 'number') {
      return { ok: false, detail: 'The token is missing exp.' };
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
