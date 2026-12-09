/**
 * PO-FRAME-1 (lane form of backlog PO ae650395, found by the opus review of
 * #260): every Project-Ops frontend route EXCEPT /logout carries
 * Content-Security-Policy `frame-ancestors 'self'` plus
 * X-Frame-Options: SAMEORIGIN for old browsers that ignore CSP, so no
 * third-party site can frame the app (clickjacking).
 *
 * /logout is the one exception: #260 (PO-LOGOUT-PAGE-1) gives it its own
 * frame allow-list (the Ops-Center and Keycloak origins, 'none' when
 * neither env yields an origin) because two front-channel logouts frame
 * that page on purpose. The two rules must never both apply to /logout:
 * Next.js applies EVERY matching headers() entry, so a second CSP there
 * could override the #260 allow-list. The source pattern below excludes
 * /logout and /logout/ (Next treats them the same, see the constant), and
 * lib/frame-policy.test.ts pins both
 * halves (the app-wide coverage and the /logout exclusion) by executing
 * the same matcher Next uses (PO-FRAME-LOWS-1).
 *
 * This file is imported by next.config.ts (the production build and
 * runtime), so it must stay dependency-free: plain constants and the
 * headers() entry only. The matcher that executes the policy lives in
 * lib/frame-policy.matcher.test-helper.ts and is imported by tests only
 * (PO-FRAME-LOWS-1, review finding 2).
 */

/** The CSP frame-ancestors value for every non-logout route: same origin only. */
export const APP_FRAME_ANCESTORS_POLICY = "frame-ancestors 'self'";

/** The legacy header for browsers that ignore CSP frame-ancestors. */
export const APP_X_FRAME_OPTIONS = {
  key: "X-Frame-Options",
  value: "SAMEORIGIN",
};

/**
 * The headers() source for the app-wide frame headers: every path EXCEPT
 * /logout and /logout/ (Next treats them the same: the /logout source compiles
 * to `^/logout(?:/)?$`). The lookahead (?!logout/?$) anchors on the end of the
 * path and excludes the bare path with or without a trailing slash, so
 * /logout/x, /logoutx and /logout-foo still get the app frame headers instead
 * of a bare 404, while #260's /logout entry stays the only frame policy on
 * that route (and /logout/), so no path ever gets two CSP values.
 */
export const APP_FRAME_HEADERS_SOURCE = "/((?!logout/?$).*)";

export interface FrameHeadersEntry {
  source: string;
  headers: Array<{ key: string; value: string }>;
}

/** next.config.ts headers() entries: anti-framing on every route but /logout. */
export function appFrameHeaders(): Array<{
  source: string;
  headers: Array<{ key: string; value: string }>;
}> {
  return [
    {
      source: APP_FRAME_HEADERS_SOURCE,
      headers: [
        { key: "Content-Security-Policy", value: APP_FRAME_ANCESTORS_POLICY },
        APP_X_FRAME_OPTIONS,
      ],
    },
  ];
}
