/**
 * PO-LOGOUT-PAGE-1 (Kit F228, seat CLFB-1208F-45 item 1): a front-channel-capable
 * sign-out page on the app's own origin, GET /logout.
 *
 * Keycloak's front-channel logout posts this URL (with sid/iss params) into a
 * hidden iframe on our origin. There is no server session to match here — the
 * session is a JWT in localStorage (frontend/lib/store.ts) — so the page just
 * clears the local session and reports "signed out". It must never redirect:
 * a redirect inside a hidden iframe would loop or leak the sign-in screen into
 * the embedding page's history, and a signed-out visitor who loads the page
 * top-level must simply see the confirmation, not be bounced to sign-in.
 *
 * The pure helpers below are split out so the behavior is testable with
 * `node --test` without a browser; app/logout/page.tsx is a thin wrapper.
 * (Turbopack refuses a page + route at the same path, so there is no route
 * handler: a non-browser GET of /logout simply gets the 200 HTML, which never
 * redirects — safe in a hidden iframe, and the signed-out confirmation is
 * still correct for a signed-out visitor.)
 */

/**
 * The localStorage keys useAuthStore.logout() clears, in order
 * (frontend/lib/store.ts). The /logout page removes exactly these three.
 */
export const LOGOUT_STORAGE_KEYS: readonly string[] = [
  "access_token",
  "refresh_token",
  "user",
];

/**
 * The localStorage key useAuthStore.logout() removes through
 * clearWorkspaceStorage() (frontend/lib/workspace.ts). It is not listed in
 * LOGOUT_STORAGE_KEYS on purpose: that list is asserted to equal the store's
 * explicit keys, and the workspace key is a second, named removal.
 */
export const WORKSPACE_STORAGE_KEY = "projectops.activeWorkspaceId";

/**
 * The defensive cookie clear that navigation-auth-redirect.ts already performs
 * on a refused sign-in navigation (backend/src/common/filters/
 * navigation-auth-redirect.ts: SESSION_COOKIES). Mirrored here so a front-
 * channel logout leaves the same footprint as an app-internal sign-out.
 *
 * The __Host- prefix guarantees Secure + Path=/ + no Domain attribute, so the
 * clear below never needs (or must never add) any other attribute.
 */
export const SESSION_COOKIE = "__Host-po_kc_state";

/** The defensive companion cookie (local web-session JWT) also cleared there. */
export const PO_SESSION_COOKIE = "po_session";

const COOKIE_EXPIRED = "Thu, 01 Jan 1970 00:00:00 GMT";



/**
 * Parse an ops-center origins env value into origins that may frame /logout.
 * Accepts a comma/space-separated list of origins or full URLs; each entry is
 * reduced to its http(s) origin, and invalid entries are dropped. Returns an
 * empty array when the variable is unset or nothing valid parses — the page
 * then sets no frame-allowing header at all (strictest default) rather than
 * widening access. Never returns "*".
 */
export function parseLogoutFrameOrigins(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(/[\s,]+/)) {
    const v = part.trim();
    if (!v) continue;
    try {
      const u = new URL(v);
      if (u.protocol !== "https:" && u.protocol !== "http:") continue;
      if (!out.includes(u.origin)) out.push(u.origin);
    } catch {
      continue;
    }
  }
  return out;
}

/**
 * The Content-Security-Policy header value that lets exactly the given origins
 * frame the page. Empty origins => null: emit no header, so the browser's
 * default (no X-Frame-Options anywhere in the stack) stays unchanged and
 * nothing is ever widened to "*".
 */
export function frameAncestorsPolicy(origins: string[]): string | null {
  if (origins.length === 0) return null;
  return `frame-ancestors ${origins.join(" ")}`;
}
