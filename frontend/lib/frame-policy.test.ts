import { deepEqual, equal, ok } from "node:assert/strict";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  APP_FRAME_ANCESTORS_POLICY,
  APP_X_FRAME_OPTIONS,
  appFrameHeaders,
} from "./frame-policy.ts";
import {
  frameEntriesForPath,
  MATCHER_OPTIONS,
} from "./frame-policy.matcher.test-helper.ts";
import { frameAncestorsPolicy, logoutFrameOrigins } from "./logout-page.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const read = (rel: string) => readFileSync(join(repo, rel), "utf8");

/**
 * PO-FRAME-1 (lane form of backlog PO ae650395): anti-framing on every
 * Project-Ops frontend route EXCEPT /logout, in the same mechanism #260
 * used (next.config.ts headers()).
 *
 * PO-FRAME-LOWS-1: these tests EXECUTE the policy. frameEntriesForPath
 * (lib/frame-policy.matcher.test-helper.ts) compiles each source string the
 * way Next does (getPathMatch with strict/sensitive per the helper's
 * MATCHER_OPTIONS, then modifyRouteRegex), so the assertions pin real Next
 * matcher output, not source text.
 */

// The real /logout entry from next.config.ts, with the same env values the
// app-wide suite uses (Ops-Center + Keycloak). Mirrors next.config.ts
// logoutHeaders() exactly; the test at the bottom pins the wiring.
const LOGOUT_HEADERS = [
  {
    source: "/logout",
    headers: [
      {
        key: "Content-Security-Policy",
        value: frameAncestorsPolicy(
          logoutFrameOrigins(
            "https://ops-center.example.com",
            "https://auth.example.com",
          ),
        ),
      },
      { key: "Cache-Control", value: "no-store" },
    ],
  },
];
const ALL_ENTRIES = [...LOGOUT_HEADERS, ...appFrameHeaders()];

/**
 * The headers emitted for a path: every matching entry's headers, in order.
 * Next matches headers() sources against the request pathname and strips the
 * query before matching (the matcher only ever sees req.pathname), so the
 * query is stripped here the same way (PO-FRAME-LOWS-2 L4).
 */
function emittedHeaders(path: string) {
  const pathname = path.split("?")[0];
  return frameEntriesForPath(ALL_ENTRIES, pathname).flatMap((e) => e.headers);
}

/** The values of a named header across all matching entries. */
function headerValues(path: string, key: string) {
  return emittedHeaders(path).filter((h) => h.key === key).map((h) => h.value);
}

test("PO-FRAME-LOWS-1: app frame headers on /, /projects/x, /logoutx, /logout-foo, /logout/x", () => {
  deepEqual(
    headerValues("/", "X-Frame-Options"),
    ["SAMEORIGIN"],
    "root gets the app X-Frame-Options header",
  );
  deepEqual(
    headerValues("/", "Content-Security-Policy"),
    [APP_FRAME_ANCESTORS_POLICY],
    "root gets frame-ancestors self",
  );
  deepEqual(
    headerValues("/projects/x", "X-Frame-Options"),
    ["SAMEORIGIN"],
    "nested project route gets the app X-Frame-Options header",
  );
  deepEqual(
    headerValues("/logoutx", "X-Frame-Options"),
    ["SAMEORIGIN"],
    "logoutx is a lookalike path, not logout, so it gets the app header",
  );
  deepEqual(
    headerValues("/logout-foo", "X-Frame-Options"),
    ["SAMEORIGIN"],
    "logout-foo is a lookalike path, not logout, so it gets the app header",
  );
  deepEqual(
    headerValues("/logout/x", "X-Frame-Options"),
    ["SAMEORIGIN"],
    "logout/x gets the app header (PO-FRAME-LOWS-1 B)",
  );
});

test("PO-FRAME-LOWS-1: /logout gets only the logout entry, no app frame headers", () => {
  deepEqual(
    headerValues("/logout", "X-Frame-Options"),
    [],
    "logout gets no X-Frame-Options header",
  );
  deepEqual(
    headerValues("/logout", "Content-Security-Policy"),
    ["frame-ancestors https://ops-center.example.com https://auth.example.com"],
    "logout gets only the #260 allow-list CSP, not the app-wide one",
  );
  deepEqual(
    headerValues("/logout", "Cache-Control"),
    ["no-store"],
    "logout keeps its Cache-Control no-store",
  );
});

test("PO-FRAME-LOWS-1: /logout/ is excluded from the app entry (Next treats it like /logout)", () => {
  // Next's modifyRouteRegex appends (?:\/)?$ so "/logout/" matches the
  // "/logout" source, and the app-wide lookahead (?!logout/?$) excludes it
  // too, so /logout/ gets only the logout entry (no double CSP).
  deepEqual(
    headerValues("/logout/", "X-Frame-Options"),
    [],
    "logout/ gets no X-Frame-Options header (excluded from the app entry)",
  );
  deepEqual(
    headerValues("/logout/", "Content-Security-Policy"),
    ["frame-ancestors https://ops-center.example.com https://auth.example.com"],
    "logout/ gets only the #260 allow-list CSP, not the app-wide one",
  );
});

test("PO-FRAME-LOWS-2: /logout?x=1 gets only the logout entry (Next strips the query before matching)", () => {
  // Next matches headers() sources against the pathname: the query never
  // reaches the matcher, so /logout?x=1 behaves exactly like /logout: the
  // app-wide lookahead excludes its pathname and the #260 allow-list is the
  // only frame policy there.
  deepEqual(
    headerValues("/logout?x=1", "X-Frame-Options"),
    [],
    "logout?x=1 gets no X-Frame-Options header (still excluded from the app entry)",
  );
  deepEqual(
    headerValues("/logout?x=1", "Content-Security-Policy"),
    ["frame-ancestors https://ops-center.example.com https://auth.example.com"],
    "logout?x=1 gets only the #260 allow-list CSP, not the app-wide one",
  );
});

test("PO-FRAME-LOWS-1: case-insensitive matching (Next compiles with the i flag)", () => {
  // Next's getPathMatch compiles with sensitive:false, which yields the "i"
  // flag. The helper passes the compiled flags through, so /LOGOUT matches
  // the /logout source (case-insensitively) and /Logout/x does not match the
  // app-wide lookahead's "logout" literal.
  deepEqual(
    headerValues("/LOGOUT", "X-Frame-Options"),
    [],
    "/LOGOUT gets no X-Frame-Options header (matches /logout case-insensitively)",
  );
  deepEqual(
    headerValues("/LOGOUT", "Content-Security-Policy"),
    ["frame-ancestors https://ops-center.example.com https://auth.example.com"],
    "/LOGOUT gets the #260 allow-list CSP, not the app-wide one",
  );
  deepEqual(
    headerValues("/Logout/x", "X-Frame-Options"),
    ["SAMEORIGIN"],
    "/Logout/x gets the app header (the lookahead excludes /logout and /logout/ only, never a subpath)",
  );
});

test("PO-FRAME-LOWS-1: no path gets two X-Frame-Options values", () => {
  for (const path of [
    "/",
    "/projects/x",
    "/logout",
    "/logout/",
    "/logout?x=1",
    "/logout/x",
    "/logoutx",
    "/logout-foo",
    "/dashboard/projects/x",
    "/auth/login",
    "/LOGOUT",
    "/Logout/x",
  ]) {
    const values = headerValues(path, "X-Frame-Options");
    ok(
      values.length <= 1,
      `${path} has at most one X-Frame-Options value, got ${JSON.stringify(values)}`,
    );
  }
});

test("PO-FRAME-LOWS-1: no path gets two CSP values", () => {
  for (const path of [
    "/",
    "/projects/x",
    "/logout",
    "/logout/",
    "/logout?x=1",
    "/logout/x",
    "/logoutx",
    "/logout-foo",
    "/LOGOUT",
    "/Logout/x",
  ]) {
    const values = headerValues(path, "Content-Security-Policy");
    ok(
      values.length <= 1,
      `${path} has at most one CSP value, got ${JSON.stringify(values)}`,
    );
  }
});

test("PO-FRAME-1: a normal route carries frame-ancestors 'self' and X-Frame-Options SAMEORIGIN (behavioural)", () => {
  // Behavioural: execute the app entry's headers through the matcher on a
  // normal route, instead of reading the source text.
  const appEntry = appFrameHeaders();
  deepEqual(appEntry.length, 1, "appFrameHeaders emits exactly one entry");
  deepEqual(
    appEntry[0].headers,
    [
      { key: "Content-Security-Policy", value: APP_FRAME_ANCESTORS_POLICY },
      APP_X_FRAME_OPTIONS,
    ],
    "the app entry carries frame-ancestors 'self' and X-Frame-Options SAMEORIGIN",
  );
  deepEqual(
    appEntry[0].headers.find((h) => h.key === "Content-Security-Policy")?.value,
    "frame-ancestors 'self'",
    "the app-wide policy is exactly frame-ancestors 'self': same origin only, never a wildcard",
  );
  // And the entry actually matches a normal route via the real matcher.
  ok(
    frameEntriesForPath(appEntry, "/projects/x").length === 1,
    "the app entry matches a normal route via the real matcher",
  );
  // And next.config.ts still wires it in.
  ok(
    read("next.config.ts").includes("appFrameHeaders()"),
    "next.config.ts headers() composes the app-wide frame headers",
  );
});

test("PO-FRAME-1: /logout keeps exactly #260's allow-list and carries no X-Frame-Options (behavioural)", () => {
  // Behavioural: execute the real /logout entry through the matcher on
  // /logout, instead of reading the source text.
  deepEqual(
    LOGOUT_HEADERS.length,
    1,
    "the /logout entry is present",
  );
  deepEqual(
    LOGOUT_HEADERS[0].source,
    "/logout",
    "the /logout entry's source is exactly /logout",
  );
  deepEqual(
    LOGOUT_HEADERS[0].headers.find((h) => h.key === "Cache-Control")?.value,
    "no-store",
    "/logout keeps its Cache-Control no-store",
  );
  deepEqual(
    LOGOUT_HEADERS[0].headers.find((h) => h.key === "Content-Security-Policy")?.value,
    frameAncestorsPolicy(
      logoutFrameOrigins(
        "https://ops-center.example.com",
        "https://auth.example.com",
      ),
    ),
    "/logout's CSP is the #260 allow-list (Ops-Center + Keycloak origins)",
  );
  // And the real /logout entry matches /logout via the matcher, while the app
  // entry does not.
  deepEqual(
    frameEntriesForPath(LOGOUT_HEADERS, "/logout").length,
    1,
    "the /logout entry matches /logout via the real matcher",
  );
  deepEqual(
    frameEntriesForPath(appFrameHeaders(), "/logout").length,
    0,
    "the app entry does NOT match /logout via the real matcher",
  );
  // And next.config.ts still wires the real allow-list helpers in.
  const wired = read("next.config.ts");
  ok(wired.includes('"/logout"'), "next.config.ts still has the /logout source");
  ok(
    wired.includes("frameAncestorsPolicy(logoutFrameOriginsEnv())"),
    "/logout's CSP is still the #260 allow-list (Ops-Center + Keycloak origins, 'none' when unset)",
  );
});

test("PO-FRAME-LOWS-1: the matcher options match Next's buildCustomRoute (pin next/dist)", () => {
  // Read the actual Next buildCustomRoute options from node_modules so a Next
  // upgrade that changes strict or delimiter is noticed (review finding 5).
  const src = read("node_modules/next/dist/lib/build-custom-route.js");
  const strictM = /strict:\s*(true|false)/.exec(src);
  const sensitiveM = /sensitive:\s*(true|false)/.exec(src);
  const delimiterM = /delimiter:\s*['"]([^'"]+)['"]/.exec(src);
  ok(strictM, "buildCustomRoute sets strict");
  ok(sensitiveM, "buildCustomRoute sets sensitive");
  ok(delimiterM, "buildCustomRoute sets delimiter");
  deepEqual(
    { strict: strictM![1] === "true", sensitive: sensitiveM![1] === "true" },
    { strict: MATCHER_OPTIONS.strict, sensitive: MATCHER_OPTIONS.sensitive },
    "helper MATCHER_OPTIONS.strict/sensitive match Next buildCustomRoute",
  );
  equal(
    delimiterM![1],
    MATCHER_OPTIONS.delimiter,
    "Next buildCustomRoute delimiter matches MATCHER_OPTIONS.delimiter (PO-FRAME-LOWS-2 L2)",
  );
  // The runtime matcher for headers() is the router buildCustomRoute in
  // server/lib/router-utils/filesystem.js, which feeds getPathMatch; pin the
  // removeUnnamedParams it sets against the helper too.
  const fsSrc = read(
    "node_modules/next/dist/server/lib/router-utils/filesystem.js",
  );
  const unnamedM = /removeUnnamedParams:\s*(true|false)/.exec(fsSrc);
  ok(unnamedM, "filesystem buildCustomRoute sets removeUnnamedParams");
  equal(
    unnamedM![1] === "true",
    MATCHER_OPTIONS.removeUnnamedParams,
    "helper MATCHER_OPTIONS.removeUnnamedParams matches Next's filesystem buildCustomRoute (PO-FRAME-LOWS-2 L2)",
  );
  // getPathMatch compiles with its own hard-coded delimiter and ignores any
  // delimiter passed through MATCHER_OPTIONS, so the "/" MATCHER_OPTIONS
  // declares must be the one getPathMatch actually compiles with.
  const pmSrc = read(
    "node_modules/next/dist/shared/lib/router/utils/path-match.js",
  );
  const pmDelimiterM = /delimiter:\s*['"]([^'"]+)['"]/.exec(pmSrc);
  ok(pmDelimiterM, "getPathMatch hard-codes a compile delimiter");
  equal(
    pmDelimiterM![1],
    MATCHER_OPTIONS.delimiter,
    "the delimiter getPathMatch compiles with is the one MATCHER_OPTIONS declares (PO-FRAME-LOWS-2 L2)",
  );
});
