import { deepEqual, ok } from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  APP_FRAME_ANCESTORS_POLICY,
  appFrameHeaders,
  frameEntriesForPath,
} from "./frame-policy.ts";
import { frameAncestorsPolicy, logoutFrameOrigins } from "./logout-page.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const read = (rel: string) => readFileSync(join(repo, rel), "utf8");
const readOrEmpty = (rel: string) =>
  existsSync(join(repo, rel)) ? read(rel) : "";

/**
 * PO-FRAME-1 (lane form of backlog PO ae650395): anti-framing on every
 * Project-Ops frontend route EXCEPT /logout, in the same mechanism #260
 * used (next.config.ts headers()).
 *
 * PO-FRAME-LOWS-1: these tests EXECUTE the policy. frameEntriesForPath
 * compiles each source string the way Next does (buildCustomRoute in
 * next/dist/lib/build-custom-route.js: pathToRegexp with strict: true,
 * sensitive: false, delimiter: /, then normalizeRouteRegex), so the
 * assertions pin real Next matcher output, not source text.
 */

const APP_HEADERS = appFrameHeaders();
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
const ALL_ENTRIES = [...LOGOUT_HEADERS, ...APP_HEADERS];

/** The headers emitted for a path: every matching entry's headers, in order. */
function emittedHeaders(path: string) {
  return frameEntriesForPath(ALL_ENTRIES, path).flatMap((e) => e.headers);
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

test("PO-FRAME-LOWS-1: no path gets two X-Frame-Options values", () => {
  for (const path of [
    "/",
    "/projects/x",
    "/logout",
    "/logout/x",
    "/logoutx",
    "/logout-foo",
    "/logout/",
    "/dashboard/projects/x",
    "/auth/login",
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
    "/logout/x",
    "/logoutx",
    "/logout-foo",
  ]) {
    const values = headerValues(path, "Content-Security-Policy");
    ok(
      values.length <= 1,
      `${path} has at most one CSP value, got ${JSON.stringify(values)}`,
    );
  }
});

test("PO-FRAME-1: a normal route carries frame-ancestors 'self' and X-Frame-Options SAMEORIGIN", () => {
  const policy = readOrEmpty("lib/frame-policy.ts");
  ok(
    policy.includes(`APP_FRAME_ANCESTORS_POLICY = "frame-ancestors 'self'"`),
    "the app-wide policy is exactly frame-ancestors 'self': same origin only, never a wildcard",
  );
  ok(
    policy.includes('key: "X-Frame-Options"') &&
      policy.includes('value: "SAMEORIGIN"'),
    "old browsers get X-Frame-Options: SAMEORIGIN next to the CSP",
  );
  ok(
    read("next.config.ts").includes("appFrameHeaders()"),
    "next.config.ts headers() composes the app-wide frame headers",
  );
});

test("PO-FRAME-1: /logout keeps exactly #260's allow-list and carries no X-Frame-Options", () => {
  const wired = read("next.config.ts");
  ok(wired.includes('"/logout"'), "#260's /logout headers entry is still wired");
  ok(
    wired.includes("frameAncestorsPolicy(logoutFrameOriginsEnv())"),
    "/logout's CSP is still the #260 allow-list (Ops-Center + Keycloak origins, 'none' when unset)",
  );
  ok(
    wired.includes('key: "Cache-Control", value: "no-store"'),
    "/logout keeps its Cache-Control: no-store",
  );
});
