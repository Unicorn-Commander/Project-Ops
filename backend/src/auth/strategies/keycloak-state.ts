import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import * as cookie from 'cookie';

/**
 * Session-free state + PKCE store for the Keycloak OIDC strategy (PO-SSO-1).
 *
 * passport-oauth2's built-in stores ride on express-session; this app does not
 * run session middleware, so this store carries the (state, code_verifier)
 * pair in a SHORT-LIVED SIGNED COOKIE instead:
 *
 *   - a 24-char random handle (the `state` query param);
 *   - a 32-byte random PKCE S256 verifier (base64url, 43 chars);
 *   - an expiry (unix seconds, TTL below).
 *
 * The cookie is `__Host-po_kc_state`: Secure, HttpOnly, SameSite=Lax,
 * Path=/ and NO Domain (the __Host- prefix makes all of that mandatory and
 * unforgeable by subdomains), so an attacker cannot plant or read it. The
 * value is HMAC-SHA256 signed with a key derived from the existing JWT_SECRET
 * under a domain-separated label, and the signature is compared in constant
 * time, so a tampered cookie is refused rather than parsed.
 *
 * Single use: the handle is recorded as used in a per-process nonce set the
 * moment the cookie is presented for verification, BEFORE the code is
 * exchanged. There is NO Redis/token store in this app, so the fence is
 * process-local: it fully closes the login-CSRF replay window for the common
 * single-replica deployment, and in multi-replica setups a replay onto another
 * replica is still refused at Keycloak (each PKCE verifier is single-use at
 * the IdP). Every refusal clears the cookie.
 */

export const KEYCLOAK_STATE_COOKIE = '__Host-po_kc_state';
const STATE_TTL_SECONDS = 600;
const NONCE_PRUNE_INTERVAL_MS = 60_000;
const NONCE_MAX_ENTRIES = 10_000;
const HMAC_LABEL = 'project-ops/keycloak-oauth-state/v1';

function base64url(input: Buffer): string {
  return input.toString('base64url');
}

/** Derive the state HMAC key from the app secret with a domain-separated label. */
export function deriveStateKey(appSecret: string): Buffer {
  return createHmac('sha256', appSecret).update(HMAC_LABEL).digest();
}

/** Compare two short strings in constant time (length is public, content is not). */
export function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) {
    return false;
  }
  return timingSafeEqual(ab, bb);
}

function makeSignature(key: Buffer, handle: string, verifier: string, exp: number): string {
  return createHmac('sha256', key).update(`${handle}:${verifier}:${exp}`).digest('base64url');
}

function makeCookieValue(key: Buffer, handle: string, verifier: string, exp: number): string {
  return [handle, verifier, String(exp), makeSignature(key, handle, verifier, exp)].join(':');
}

/**
 * Parse and verify a raw `__Host-po_kc_state` cookie value. Returns
 * `{ handle, verifier, exp }` or null when the cookie is absent, malformed,
 * expired, or the HMAC does not verify. Never throws.
 */
export function verifyStateCookie(
  appSecret: string,
  rawValue: string | undefined,
  now: () => number = Date.now,
): { handle: string; verifier: string; exp: number } | null {
  if (typeof rawValue !== 'string' || rawValue.length === 0) {
    return null;
  }
  const parts = rawValue.split(':');
  if (parts.length !== 4) {
    return null;
  }
  const [handle, verifier, expRaw, sig] = parts;
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(handle) || !/^[A-Za-z0-9_-]{43,64}$/.test(verifier)) {
    return null;
  }
  const exp = Number(expRaw);
  if (!Number.isSafeInteger(exp) || now() >= exp * 1000) {
    return null;
  }
  const expected = makeSignature(deriveStateKey(appSecret), handle, verifier, exp);
  if (!constantTimeEqual(sig, expected)) {
    return null;
  }
  return { handle, verifier, exp };
}

/** PO152-R2-3: shared __Host- cookie attributes (Secure, HttpOnly, SameSite=Lax, Path=/, no Domain). */
export const STATE_COOKIE_OPTIONS: cookie.CookieSerializeOptions = {
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
  path: '/',
};

/** Serialize a fresh state cookie (used by the store and by tests). */
export function makeFreshStateCookie(
  appSecret: string,
  now: () => number = Date.now,
): { setCookie: string; handle: string; verifier: string; exp: number } {
  const key = deriveStateKey(appSecret);
  const handle = base64url(randomBytes(16));
  const verifier = base64url(randomBytes(32));
  const exp = Math.floor(now() / 1000) + STATE_TTL_SECONDS;
  return {
    setCookie: cookie.serialize(
      KEYCLOAK_STATE_COOKIE,
      makeCookieValue(key, handle, verifier, exp),
      { ...STATE_COOKIE_OPTIONS, maxAge: STATE_TTL_SECONDS },
    ),
    handle,
    verifier,
    exp,
  };
}

export class KeycloakStateStore {
  private readonly appSecret: string;
  private readonly key: Buffer;
  /** Process-local single-use fence (see module comment: no Redis in this app). */
  private readonly used = new Map<string, number>();
  private nextPruneAt = 0;

  constructor(appSecret: string) {
    if (typeof appSecret !== 'string' || appSecret.length === 0) {
      // PO152-R2-2: an empty secret would make the derived HMAC key a PUBLIC
      // CONSTANT (empty-key HMAC-SHA256), so an attacker could forge the
      // __Host- state cookie and complete the victim's login flow in their own
      // account (login CSRF). Fail closed at boot instead.
      throw new Error('JWT_SECRET is required for the Keycloak OIDC state store');
    }
    this.appSecret = appSecret;
    this.key = deriveStateKey(appSecret);
  }

  /**
   * Generate the (state, PKCE verifier) pair for an outbound authorization
   * request and set the signed cookie. 5-argument form, so passport-oauth2
   * hands us the verifier it already computed for the code_challenge and we
   * persist exactly that.
   */
  store(
    req: any,
    verifier: string | undefined,
    _state: string | undefined,
    _meta: any,
    callback: (err: any, state?: string) => void,
  ): void {
    // Persist EXACTLY the verifier passport-oauth2 computed for the
    // code_challenge in the redirect (PKCE: the token exchange must send the
    // same value the IdP saw hashed). Never mint a second one here.
    if (typeof verifier !== 'string' || !/^[A-Za-z0-9_-]{43,64}$/.test(verifier)) {
      return callback(new Error('Missing PKCE code verifier'));
    }
    const handle = base64url(randomBytes(16));
    const exp = Math.floor(Date.now() / 1000) + STATE_TTL_SECONDS;
    const res = req?.res ?? req;
    try {
      res.appendHeader(
        'Set-Cookie',
        cookie.serialize(KEYCLOAK_STATE_COOKIE, makeCookieValue(this.key, handle, verifier, exp), {
          ...STATE_COOKIE_OPTIONS,
          maxAge: STATE_TTL_SECONDS,
        }),
      );
    } catch {
      // A res without appendHeader (some test harnesses) must not kill the
      // redirect; the cookie is the state carrier, so fail closed instead.
      return callback(new Error('Unable to set the SSO state cookie'));
    }
    this.prune();
    callback(null, handle);
  }

  /**
   * Verify the callback `state` against the cookie and return the PKCE
   * verifier. Refuses a missing/malformed/expired/tampered cookie and a
   * mismatched or already-used handle (replay), always BEFORE the code
   * exchange happens. Clears the cookie and drops the nonce on every outcome
   * so a refused callback cannot be retried. 3-argument form: the request
   * pipeline makes exactly one store() call per login, so the nonce set is
   * the single-use authority (the cookie alone would let a captured
   * cookie+state pair be replayed in its TTL window).
   */
  verify(
    req: any,
    providedState: any,
    callback: (err: any, ok: boolean | string, info?: any) => void,
  ): void {
    const res = req?.res ?? req;
    const clearCookie = (): void => {
      try {
        res.appendHeader(
          'Set-Cookie',
          cookie.serialize(KEYCLOAK_STATE_COOKIE, '', { ...STATE_COOKIE_OPTIONS, maxAge: 0 }),
        );
      } catch {
        // Header already sent or no res: the in-memory nonce still blocks replay.
      }
    };
    const refuse = (message: string): void => {
      clearCookie();
      callback(null, false, { message });
    };

    // PO152-R2-1: this app mounts NO cookie middleware (src/main.ts runs only
    // helmet, compression, json, urlencoded and the MCP CORS middleware), so
    // req.cookies is never populated. Parse the RAW Cookie header ourselves;
    // a request with a cookie but no cookie-parser must still authenticate.
    const rawHeader =
      typeof (req as any)?.headers?.cookie === 'string' ? (req as any).headers.cookie : undefined;
    const parsed = verifyStateCookie(
      this.appSecret,
      cookie.parse(rawHeader ?? '')[KEYCLOAK_STATE_COOKIE],
    );
    if (!parsed) {
      refuse('Unable to verify authorization request state.');
      return;
    }
    if (typeof providedState !== 'string' || providedState.length === 0) {
      refuse('Unable to verify authorization request state.');
      return;
    }
    if (!constantTimeEqual(parsed.handle, providedState)) {
      // The cookie was presented: consume it so the (cookie, state) pair can
      // never be re-verified later in the TTL window, but do NOT record the
      // handle as used. A foreign state must not burn the legitimate handle:
      // the victim's own pending callback must still complete.
      refuse('Invalid authorization request state.');
      return;
    }
    if (this.used.has(parsed.handle)) {
      refuse('Invalid authorization request state.');
      return;
    }
    this.used.set(parsed.handle, Date.now());
    this.prune();
    clearCookie();
    callback(null, parsed.verifier, parsed.handle);
  }

  /** Test hook: drop the recorded single-use handles. */
  reset(): void {
    this.used.clear();
  }

  private prune(): void {
    const now = Date.now();
    if (now < this.nextPruneAt) {
      return;
    }
    this.nextPruneAt = now + NONCE_PRUNE_INTERVAL_MS;
    for (const [handle, at] of this.used) {
      if (now - at > STATE_TTL_SECONDS * 1000) {
        this.used.delete(handle);
      }
    }
    if (this.used.size <= NONCE_MAX_ENTRIES) {
      return;
    }
    const excess = this.used.size - NONCE_MAX_ENTRIES;
    let dropped = 0;
    for (const handle of this.used.keys()) {
      if (dropped >= excess) {
        break;
      }
      this.used.delete(handle);
      dropped += 1;
    }
  }
}
