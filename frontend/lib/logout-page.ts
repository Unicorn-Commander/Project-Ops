/**
 * PO-LOGOUT-PAGE-1 (Kit F228, seat CLFB-1208F-45 item 1): a front-channel-capable
 * sign-out page on the app's own origin, GET /logout.
 *
 * TWO front-channel logouts frame this page (Kit FINISHER-230 ruling): the
 * Ops-Center's own Signed Out page (OC-SIGNOUT-GUARD-1), from the Ops-Center
 * origin(s) named by NEXT_PUBLIC_OPS_CENTER_URL, and real Keycloak front-
 * channel logout, from the Keycloak origin named by NEXT_PUBLIC_KEYCLOAK_URL.
 * Keycloak loads the URL (with sid/iss params) into a hidden iframe on our
 * origin. There is no server session to match here — the session is a JWT in
 * localStorage (frontend/lib/store.ts) — so the page just clears the local
 * session and reports "signed out". It must never redirect: a redirect inside
 * a hidden iframe would loop or leak the sign-in screen into the embedding
 * page's history, and a signed-out visitor who loads the page top-level must
 * simply see the confirmation, not be bounced to sign-in.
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
 * Parse one env value (comma/space-separated origins or full URLs) into
 * http(s) origins: each entry is reduced to its origin, invalid entries are
 * dropped, and duplicates are removed. Returns an empty array when the
 * variable is unset or nothing valid parses. Never returns "*".
 */
function parseOriginsFromEnv(raw: string | undefined | null): string[] {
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
 * H1 (Kit FINISHER-230): the origins that may frame /logout — the Ops-Center
 * origin(s) from the ops-center origins env (NEXT_PUBLIC_OPS_CENTER_URL, the
 * same env the suite uses to name its origins) PLUS the Keycloak origin from
 * NEXT_PUBLIC_KEYCLOAK_URL. Origins only: scheme://host[:port]. Never returns
 * "*".
 */
export function logoutFrameOrigins(
  opsCenterRaw: string | undefined | null,
  keycloakRaw: string | undefined | null,
): string[] {
  return [...parseOriginsFromEnv(opsCenterRaw), ...parseOriginsFromEnv(keycloakRaw)];
}

/**
 * H2: the Content-Security-Policy frame-ancestors header value for /logout.
 * FAILS CLOSED: zero origins => "frame-ancestors 'none'" — the page is never
 * left without a frame decision (a missing header would be governed by the
 * browser's defaults, which is NOT the strictest state). Never emits a
 * wildcard, so the allow-list is never widened.
 */
export function frameAncestorsPolicy(origins: string[]): string {
  if (origins.length === 0) return "frame-ancestors 'none'";
  return `frame-ancestors ${origins.join(" ")}`;
}
