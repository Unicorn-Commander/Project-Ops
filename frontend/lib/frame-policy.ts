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
 * only the exact /logout path, and lib/frame-policy.test.ts pins both
 * halves (the app-wide coverage and the /logout exclusion) by executing
 * the same matcher Next uses (PO-FRAME-LOWS-1).
 */

// @ts-expect-error -- no .d.ts for the compiled path-to-regexp bundle
import * as pathToRegexpModule from "next/dist/compiled/path-to-regexp/index.js";
import { normalizeRouteRegex } from "next/dist/lib/load-custom-routes.js";

/** The CSP frame-ancestors value for every non-logout route: same origin only. */
export const APP_FRAME_ANCESTORS_POLICY = "frame-ancestors 'self'";

/** The legacy header for browsers that ignore CSP frame-ancestors. */
export const APP_X_FRAME_OPTIONS = {
  key: "X-Frame-Options",
  value: "SAMEORIGIN",
};

/**
 * The headers() source for the app-wide frame headers: every path EXCEPT the
 * exact /logout. The lookahead (?!logout$) anchors on the end of the path,
 * so /logout/x, /logoutx and /logout-foo still get the app frame headers
 * instead of a bare 404, while #260's /logout entry stays the only frame
 * policy on that route.
 */
export const APP_FRAME_HEADERS_SOURCE = "/((?!logout$).*)";

export interface FrameHeadersEntry {
  source: string;
  headers: Array<{ key: string; value: string }>;
}

/**
 * PO-FRAME-LOWS-1: compile each `source` the way Next does for custom
 * headers (buildCustomRoute in next/dist/lib/build-custom-route.js:
 * pathToRegexp with strict: true, sensitive: false, delimiter: '/', then
 * normalizeRouteRegex) and return the entries whose compiled regex matches
 * the path. The test calls this with the same source strings next.config.ts
 * exports, so the assertions pin real Next matcher output.
 */
export function frameEntriesForPath(
  entries: FrameHeadersEntry[],
  path: string,
): FrameHeadersEntry[] {
  const mod = pathToRegexpModule as unknown as {
    default?: { pathToRegexp: (p: string, params: unknown[], opts: object) => RegExp };
    pathToRegexp?: (p: string, params: unknown[], opts: object) => RegExp;
  };
  const pathToRegexp = mod.default?.pathToRegexp ?? mod.pathToRegexp;
  if (!pathToRegexp) throw new Error("pathToRegexp not found in next/dist/compiled/path-to-regexp");
  return entries.filter((entry) => {
    const compiled = pathToRegexp(entry.source, [], {
      strict: true,
      sensitive: false,
      delimiter: "/",
    });
    const regex = new RegExp(normalizeRouteRegex(compiled.source));
    return regex.test(path);
  });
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
