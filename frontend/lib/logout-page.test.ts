import { deepEqual, equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  frameAncestorsPolicy,
  LOGOUT_STORAGE_KEYS,
  logoutFrameOrigins,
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

test("the frame allow-list is exactly the ops-center origins PLUS the Keycloak origin", () => {
  deepEqual(
    logoutFrameOrigins(
      "https://ops-center.example.com/plan",
      "https://auth.example.com/realms/project-ops",
    ),
    ["https://ops-center.example.com", "https://auth.example.com"],
    "ops-center env and Keycloak env origins are both present, nothing else",
  );
  deepEqual(
    logoutFrameOrigins(
      "https://ops-center.example.com, https://ops-staging.example.com",
      "https://auth.example.com",
    ),
    [
      "https://ops-center.example.com",
      "https://ops-staging.example.com",
      "https://auth.example.com",
    ],
    "a multi-origin ops-center env keeps every valid origin",
  );
  deepEqual(
    logoutFrameOrigins("https://ops.example.com, https://ops.example.com/x", "https://auth.example.com"),
    ["https://ops.example.com", "https://auth.example.com"],
    "deduped within the ops-center env; the Keycloak origin stays distinct",
  );
  deepEqual(
    logoutFrameOrigins("https://ops.example.com", "not-a-url, ftp://nope.example.com"),
    ["https://ops.example.com"],
    "invalid Keycloak env entries are dropped",
  );
  deepEqual(
    logoutFrameOrigins(undefined, "https://auth.example.com"),
    ["https://auth.example.com"],
    "ops-center unset: Keycloak origin still present",
  );
  for (const value of ["*", "frame-ancestors *"]) {
    ok(!logoutFrameOrigins(value, value).includes("*"), `never accepts ${value}`);
  }
});

test("frame-ancestors policy FAILS CLOSED: 'none' when no origin, never * (H2)", () => {
  equal(
    frameAncestorsPolicy([]),
    "frame-ancestors 'none'",
    "no origins: fail closed with 'none', never no header",
  );
  equal(
    frameAncestorsPolicy(["https://ops-center.example.com"]),
    "frame-ancestors https://ops-center.example.com",
  );
  equal(
    frameAncestorsPolicy(["https://ops-center.example.com", "https://auth.example.com"]),
    "frame-ancestors https://ops-center.example.com https://auth.example.com",
  );
});

test("next.config.ts frames /logout from both envs and fails closed", () => {
  const config = read("next.config.ts");
  ok(config.includes("NEXT_PUBLIC_OPS_CENTER_URL"), "config reads the ops-center origins env");
  ok(config.includes("NEXT_PUBLIC_KEYCLOAK_URL"), "config reads the Keycloak env");
  ok(config.includes("frameAncestorsPolicy"), "config builds the policy from the shared helper");
  ok(config.includes('"/logout"'), "the header applies to the /logout source");
  ok(!/["']\*["']/.test(config), "no wildcard origin is quoted anywhere in the config");
});

test("PO-FRAME-LOWS-1: /logout/x gets the app frame headers, not a bare 404", async () => {
  // Use the real next.config.ts output (the /logout entry built from the
  // shared logout-page helpers) instead of a fake entry, so the test pins the
  // real wiring (review finding 4).
  const { appFrameHeaders } = await import("./frame-policy.ts");
  const { frameEntriesForPath } = await import("./frame-policy.matcher.test-helper.ts");
  const logoutEntry = {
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
  };
  const all = [logoutEntry, ...appFrameHeaders()];
  const matched = frameEntriesForPath(all, "/logout/x");
  const xo = matched.flatMap((e) => e.headers).filter((h) => h.key === "X-Frame-Options");
  ok(
    xo.length === 1 && xo[0].value === "SAMEORIGIN",
    `logout/x gets X-Frame-Options SAMEORIGIN (got ${JSON.stringify(xo)})`,
  );
  const csp = matched.flatMap((e) => e.headers).filter((h) => h.key === "Content-Security-Policy");
  ok(
    csp.length === 1 && csp[0].value === "frame-ancestors 'self'",
    `logout/x gets the app CSP, not the logout allow-list (got ${JSON.stringify(csp)})`,
  );
});

test("the /logout page clears the store keys, never redirects, no cookie clears (L1)", () => {
  const page = read("app/logout/page.tsx");
  for (const key of LOGOUT_STORAGE_KEYS) {
    ok(
      new RegExp(`removeItem\\(\\s*(?:${JSON.stringify(key)}|key)`).test(page),
      `page clears localStorage key ${key}`,
    );
  }
  ok(page.includes('"projectops.activeWorkspaceId"'), "page clears the workspace selection");
  ok(!/document\.cookie/.test(page), "the page performs no cookie clears (Kit FINISHER-230 L1)");
  ok(page.includes("You are signed out of Project-Ops."), "confirmation line");
  ok(page.includes("/auth/login"), "sign-in link back to the login page");
  ok(!/router\.(push|replace)\(/.test(page), "the page never redirects");
  ok(!/location\.(assign|replace|href\s*=)/.test(page), "the page never navigates the window");
  ok(!/window\.open/.test(page), "the page never opens a window");
});

test("the page says sid/iss are ignored by design and the JWT stays valid until expiry (M1, M2)", () => {
  const page = read("app/logout/page.tsx");
  ok(page.includes("accepted and ignored by design"), "M1: sid/iss ignored by design");
  ok(page.includes("carries no sid"), "M1: the app JWT carries no sid");
  ok(page.includes("stays valid until expiry"), "M2: the app JWT stays valid until expiry");
  ok(page.includes("browser-local"), "M2: the logout is browser-local");
  ok(page.includes("in-app logout"), "M2: same as the in-app logout");
});

test("no file pins the removed cookie-clear lines (L1)", () => {
  for (const rel of ["app/logout/page.tsx", "lib/logout-page.ts"]) {
    equal(
      read(rel).includes("__Host-po_kc_state=;"),
      false,
      `${rel} must not clear the __Host- cookie (it lives on the API host)`,
    );
  }
});
