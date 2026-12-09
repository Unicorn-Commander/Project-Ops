import { ok } from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const read = (rel: string) => readFileSync(join(repo, rel), "utf8");
const readOrEmpty = (rel: string) =>
  existsSync(join(repo, rel)) ? read(rel) : "";

/**
 * PO-FRAME-1 (lane form of backlog PO ae650395): anti-framing on every
 * Project-Ops frontend route EXCEPT /logout, in the same mechanism #260
 * used (next.config.ts headers()). These tests pin the wiring by source
 * inspection, the way #260's own config test does; the real emission on a
 * running server is proven by the next start + curl dump in the task report.
 * /logout itself is #260's territory (PO-LOGOUT-PAGE-1): its allow-list is
 * asserted here only to stay wired and free of X-Frame-Options.
 */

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
  ok(
    !wired.includes("X-Frame-Options"),
    "next.config.ts emits no X-Frame-Options anywhere, so /logout gets none",
  );
});

test("PO-FRAME-1: the app-wide source covers nested routes and never /logout or its sub-paths", () => {
  const policy = readOrEmpty("lib/frame-policy.ts");
  ok(
    policy.includes(
      `APP_FRAME_HEADERS_SOURCE = "/((?!logout(?:/|$)).*)"`,
    ),
    "the source is the catch-all with the /logout exclusion lookahead: it covers /dashboard/projects/x and every other nested route, and excludes /logout plus /logout/<anything> so the two rules cannot both apply there",
  );
});