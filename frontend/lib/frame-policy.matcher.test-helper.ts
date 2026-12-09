/**
 * PO-FRAME-LOWS-1: test-only matcher helper. It compiles a headers() `source`
 * the way Next.js does for custom headers at request time, so the tests pin
 * real Next matcher output instead of source text.
 *
 * Imported only by tests (frame-policy.test.ts, logout-page.test.ts); nothing
 * in the production build or runtime imports this file. next.config.ts keeps
 * only the plain constants from lib/frame-policy.ts and must not import
 * anything from next/dist.
 *
 * The pipeline mirrors server/lib/router-utils/filesystem.js (Next 15.5.x):
 *   - getPathMatch (dist/shared/lib/router/utils/path-match.js) compiles the
 *     source with the bundled path-to-regexp: delimiter "/", strict true,
 *     sensitive false (case-insensitive).
 *   - regexModifier runs modifyRouteRegex (dist/lib/redirect-status.js), the
 *     same post-processing buildCustomRoute (dist/lib/build-custom-route.js)
 *     applies to a non-internal, non-redirect custom route: it appends
 *     `(?:\/)?$` so "/logout/" matches the "/logout" source.
 *   - the matcher is rebuilt as `new RegExp(regex, compiled.flags)`. The flags
 *     come from the path-to-regexp compile (sensitive false yields "i"), the
 *     same flags Next's getPathMatch uses. Dropping the flags would match
 *     case-sensitively, so /LOGOUT would go to the app entry instead of the
 *     logout entry.
 */
import { getPathMatch } from "next/dist/shared/lib/router/utils/path-match.js";
import { modifyRouteRegex } from "next/dist/lib/redirect-status.js";

import type { FrameHeadersEntry } from "./frame-policy.ts";

/**
 * The matcher options Next uses for a headers() entry (see
 * server/lib/router-utils/filesystem.js buildCustomRoute): strict true,
 * sensitive false (case-insensitive unless caseSensitiveRoutes is set),
 * unnamed params removed (headers carry no named params anyway), and the
 * "/" path delimiter (getPathMatch hard-codes it when compiling; spelled out
 * here too so a drift between the two has a value to fail against). The
 * test "the matcher options match Next's buildCustomRoute (pin next/dist)"
 * pins these against the options Next ships in
 * node_modules/next/dist/lib/build-custom-route.js, the removeUnnamedParams
 * of filesystem.js buildCustomRoute and the delimiter of path-match.js.
 */
export const MATCHER_OPTIONS = {
  strict: true,
  sensitive: false,
  removeUnnamedParams: true,
  delimiter: "/",
} as const;

/**
 * The headers() entries whose source matches `path`, in the order the entries
 * were given (next.config.ts order). Each match is checked with the real
 * Next matcher for that entry's source.
 */
export function frameEntriesForPath(
  entries: FrameHeadersEntry[],
  path: string,
): FrameHeadersEntry[] {
  return entries.filter((entry) => {
    let builtRegex = "";
    const match = getPathMatch(entry.source, {
      ...MATCHER_OPTIONS,
      regexModifier: (regex) => {
        builtRegex = modifyRouteRegex(regex, undefined);
        return builtRegex;
      },
    });
    // getPathMatch rebuilds the regex with the compiled flags ("i" for
    // case-insensitive matching); the captured regex string is only used for
    // pinning the source text in tests.
    return match(path) !== false;
  });
}
