/**
 * PO-CONN-1: the OIDC userinfo fetch for connector sign-in WITHOUT an email
 * claim. A web AI connector (Claude-shaped public client) signs in with a
 * valid uchub token whose claims carry NO email (exp/iat/auth_time/jti/iss/
 * aud/sub/typ/azp/sid/scope/uc_uid), so the JIT + email link in
 * `validateKeycloakUser` cannot run and the MCP door answers 403
 * no_workspace_access. Fetching the IdP's own userinfo endpoint with the
 * caller's access token recovers the standard claims and lets the sign-in
 * continue through `validateKeycloakUser` UNCHANGED (same access gate, same
 * entitlements, same verified-email link rule).
 *
 * TRUST MODEL: the fetch target is ALWAYS `<verified iss>/protocol/
 * openid-connect/userinfo`, and `iss` must be one of the trusted issuers the
 * auth service already accepts (the primary Keycloak realm issuer or the
 * OIDC_TRUSTED_ISSUERS list). Never a URL from the token or a request header.
 * `sub` is verified against the token's `sub` by the caller, exactly like the
 * email claim is verified against the row. 3 s timeout.
 *
 * NEVER log the token or the email: the token is only a header value here and
 * the email is only returned to the caller (which logs it with the same
 * `(no email)` guard as the rest of the SSO path).
 */

/** Default userinfo request timeout (ms). */
export const USERINFO_TIMEOUT_MS = 3_000;

/**
 * The standard profile claims the IdP userinfo endpoint returns (the
 * `sub`/`email`/`email_verified`/`given_name`/`family_name`/
 * `preferred_username` of the bearer). The resolved value is null on any
 * fetch failure (transport error, timeout, non-200, non-JSON body, or a body
 * without a `sub`) — the caller then behaves exactly as it does today for a
 * no-email token.
 */
export type OidcUserInfoResult = {
  sub: string;
  email: string | null;
  emailVerified: boolean;
  givenName: string | null;
  familyName: string | null;
  preferredUsername: string | null;
} | null;

/**
 * The userinfo endpoint for a VERIFIED issuer. The issuer shape depends on
 * how it was configured:
 *  - primary Keycloak realm: `<KEYCLOAK_URL>/realms/<realm>` -> the endpoint
 *    is `<KEYCLOAK_URL>/realms/<realm>/protocol/openid-connect/userinfo`;
 *  - OIDC_TRUSTED_ISSUERS entry ending in `/realms/<realm>`: same layout;
 *  - any other trusted issuer (generic OIDC): the issuer IS the server root,
 *    so the endpoint is `<iss>/protocol/openid-connect/userinfo` (Keycloak's
 *    root-level layout, where the issuer would be `<iss>/realms/<realm>`).
 */
export function userinfoEndpointForIssuer(issuer: string): string {
  return `${issuer.replace(/\/+$/, '')}/protocol/openid-connect/userinfo`;
}

/**
 * The trusted issuer set: the primary Keycloak realm issuer (derived from
 * KEYCLOAK_URL + KEYCLOAK_REALM, exactly as `validateKeycloakUser` does) plus
 * every OIDC_TRUSTED_ISSUERS entry. This is the ONLY input that may be used
 * to build a userinfo URL; a token's `iss` is accepted iff it equals one of
 * these (the same predicate `validateJwtPayload` uses for realm trust).
 */
export function trustedIssuerSet(configService: { get: (key: string) => unknown }): Set<string> {
  const out = new Set<string>();
  const base = (String(configService.get('KEYCLOAK_URL') ?? '') || '').replace(/\/+$/, '');
  const realm = String(configService.get('KEYCLOAK_REALM') ?? '');
  if (base && realm) out.add(`${base}/realms/${realm}`);
  const raw = String(configService.get('OIDC_TRUSTED_ISSUERS') ?? '').trim();
  if (raw) {
    for (const entry of raw.split(',')) {
      const t = entry.trim();
      if (t) out.add(t);
    }
  }
  return out;
}

/** A trimmed string claim from the userinfo body; null when absent. */
function strClaim(body: unknown, key: string): string | null {
  const v = (body as Record<string, unknown> | null | undefined)?.[key];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/**
 * Fetch the IdP userinfo for `accessToken` from the VERIFIED `issuer` and
 * return the standard profile claims. The issuer is already known to be in
 * the trusted set by the caller — this function only accepts an https URL as
 * a second line of defense (an http issuer would be a configuration error we
 * must not fetch).
 *
 * Failure policy: any transport error, timeout, non-200, non-JSON body, or a
 * response without a `sub` resolves to null — the caller then behaves exactly
 * as it does today for a no-email token (the gate refuses: no email, no sub-as-email).
 */
export async function fetchOidcUserInfo(
  issuer: string,
  accessToken: string,
  opts?: { timeoutMs?: number; fetchImpl?: typeof fetch },
): Promise<OidcUserInfoResult> {
  const endpoint = userinfoEndpointForIssuer(issuer);
  if (!/^https:/i.test(endpoint)) return null;
  const doFetch = opts?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? USERINFO_TIMEOUT_MS);
  let res: Response;
  try {
    res = await doFetch(endpoint, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      // A fixed, config-derived trusted endpoint must never redirect: an
      // unexpected 3xx would either drop the bearer or move the request off
      // the trusted issuer, so fail it (non-ok -> null) instead of following.
      redirect: 'error',
      signal: controller.signal,
    });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) return null;
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return null;
  }
  const sub = strClaim(body, 'sub');
  if (!sub) return null;
  return {
    sub,
    email: strClaim(body, 'email'),
    emailVerified: (body as Record<string, unknown>)?.email_verified === true,
    givenName: strClaim(body, 'given_name'),
    familyName: strClaim(body, 'family_name'),
    preferredUsername: strClaim(body, 'preferred_username'),
  };
}
