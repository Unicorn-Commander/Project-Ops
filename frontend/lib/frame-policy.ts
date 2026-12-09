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
 * /logout and its sub-paths with a negative lookahead, and
 * lib/frame-policy.test.ts pins both halves (the app-wide coverage and the
 * /logout exclusion).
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
 * /logout and /logout/<anything>. The lookahead fails on both forms, so
 * #260's /logout entry stays the only frame policy on that route.
 */
export const APP_FRAME_HEADERS_SOURCE = "/((?!logout(?:/|$)).*)";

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