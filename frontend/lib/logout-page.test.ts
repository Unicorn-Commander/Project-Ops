import { deepEqual, equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  frameAncestorsPolicy,
  LOGOUT_STORAGE_KEYS,
  parseLogoutFrameOrigins,
  PO_SESSION_COOKIE,
  SESSION_COOKIE,
  WORKSPACE_STORAGE_KEY,
} from "./logout-page.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const read = (rel: string) => readFileSync(join(repo, rel), "utf8");

test("the cleared localStorage keys are exactly the three useAuthStore.logout() removes", () => {
  deepEqual([...LOGOUT_STORAGE_KEYS], ["access_token", "refresh_token", "user"]);
});

test("the workspace key is the one clearWorkspaceStorage() also drops", () => {
  const workspace = readFileSync(join(here, "workspace.ts"), "utf8");
  ok(
    workspace.includes(
      `WORKSPACE_STORAGE_KEY = "${WORKSPACE_STORAGE_KEY}"`,
    ),
    "workspace.ts must define the key the page clears",
  );
  ok(
    !LOGOUT_STORAGE_KEYS.includes(WORKSPACE_STORAGE_KEY as (typeof LOGOUT_STORAGE_KEYS)[number]),
    "the workspace key is a separate removal, not part of the store's three",
  );
});

test("the defensive cookie names mirror navigation-auth-redirect.ts SESSION_COOKIES", () => {
  equal(SESSION_COOKIE, "__Host-po_kc_state");
  equal(PO_SESSION_COOKIE, "po_session");
  const page = read("app/logout/page.tsx");
  ok(page.includes(`${SESSION_COOKIE}=; Path=/; Max-Age=0`), "page expires the __Host- cookie");
  ok(page.includes(`${PO_SESSION_COOKIE}=; Path=/; Max-Age=0`), "page expires po_session");
});

test("frame-ancestors policy lists only the configured origins, never *", () => {
  equal(frameAncestorsPolicy([]), null, "no origins: emit no header at all");
  equal(
    frameAncestorsPolicy(["https://ops-center.example.com"]),
    "frame-ancestors https://ops-center.example.com",
  );
  equal(
    frameAncestorsPolicy([
      "https://ops-center.example.com",
      "https://ops-staging.example.com",
    ]),
    "frame-ancestors https://ops-center.example.com https://ops-staging.example.com",
  );
});

test("origin parsing reduces URLs to origins, dedupes, drops invalid and non-http entries", () => {
  deepEqual(parseLogoutFrameOrigins(undefined), []);
  deepEqual(parseLogoutFrameOrigins(""), []);
  deepEqual(parseLogoutFrameOrigins("   ,  "), []);
  deepEqual(
    parseLogoutFrameOrigins(
      "https://ops-center.example.com:8443/base/path, http://ops-staging.example.com",
    ),
    ["https://ops-center.example.com:8443", "http://ops-staging.example.com"],
  );
  deepEqual(
    parseLogoutFrameOrigins(
      "https://ops.example.com, https://ops.example.com/, https://ops.example.com/anything, not-a-url, ftp://nope.example.com",
    ),
    ["https://ops.example.com"],
  );
  for (const value of ["*", "frame-ancestors *"]) {
    ok(!parseLogoutFrameOrigins(value).includes("*"), `never accepts ${value}`);
  }
});

test("the /logout page clears the store keys and never redirects", () => {
  const page = read("app/logout/page.tsx");
  for (const key of LOGOUT_STORAGE_KEYS) {
    ok(
      new RegExp(`removeItem\\(\\s*(?:${JSON.stringify(key)}|key)`).test(page),
      `page clears localStorage key ${key}`,
    );
  }
  ok(page.includes('"projectops.activeWorkspaceId"'), "page clears the workspace selection");
  ok(page.includes("po_session"), "page mirrors the defensive po_session clear");
  ok(page.includes("You are signed out of Project-Ops."), "confirmation line");
  ok(page.includes("/auth/login"), "sign-in link back to the login page");
  ok(!/router\.(push|replace)\(/.test(page), "the page never redirects");
  ok(!/location\.(assign|replace|href\s*=)/.test(page), "the page never navigates the window");
  ok(!/window\.open/.test(page), "the page never opens a window");
});

test("next.config.ts frames /logout only for the ops-center origins env, never *", () => {
  const config = read("next.config.ts");
  ok(config.includes("NEXT_PUBLIC_OPS_CENTER_URL"), "config reads the ops-center origins env");
  ok(config.includes("frameAncestorsPolicy"), "config builds the policy from the shared helper");
  ok(config.includes('"/logout"'), "the header applies to the /logout source");
  ok(!/["']\*["']/.test(config), "no wildcard origin is quoted anywhere in the config");
});

test("page and lib spell the same session cookies and workspace key", () => {
  for (const rel of ["app/logout/page.tsx", "lib/logout-page.ts"]) {
    ok(read(rel).includes("__Host-po_kc_state"), `${rel} names the __Host- cookie`);
    ok(read(rel).includes("po_session"), `${rel} names the po_session cookie`);
  }
  for (const rel of ["app/logout/page.tsx", "lib/logout-page.ts", "lib/workspace.ts"]) {
    ok(
      read(rel).includes('"projectops.activeWorkspaceId"'),
      `${rel} names the workspace key`,
    );
  }
});
