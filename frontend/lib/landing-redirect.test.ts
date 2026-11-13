import { equal, ok } from "node:assert/strict";
import { test } from "node:test";
import {
  APP_DEFAULT_ROUTE,
  isSafeReturnPath,
  isSsoAttemptBlocked,
  resolveLandingTarget,
  ssoLoginUrl,
} from "./landing-redirect.ts";

const signedIn = { hasToken: true, hasUser: true };
const signedOut = { hasToken: false, hasUser: false };

test("a signed-in visitor at the root lands on the app dashboard", () => {
  equal(resolveLandingTarget("/", signedIn), APP_DEFAULT_ROUTE);
  equal(resolveLandingTarget("/", signedIn), "/dashboard");
});

test("a signed-out visitor at the root stays on the marketing page", () => {
  equal(resolveLandingTarget("/", signedOut), null);
});

test("a half-formed session (token without user) is treated as signed out", () => {
  equal(resolveLandingTarget("/", { hasToken: true, hasUser: false }), null);
  equal(resolveLandingTarget("/", { hasToken: false, hasUser: true }), null);
});

test("a deep link with a valid session is left alone to open its own screen", () => {
  equal(resolveLandingTarget("/dashboard/my-tasks", signedIn), null);
});

test("a signed-out visitor with sso=1 is sent to the SSO sign-in target", () => {
  equal(
    resolveLandingTarget("/", signedOut, { requested: true, attempted: false }),
    ssoLoginUrl(),
  );
  equal(
    resolveLandingTarget("/dashboard", signedOut, {
      requested: true,
      attempted: false,
    }),
    ssoLoginUrl(),
  );
});

test("a second automatic SSO attempt in the same tab is not repeated", () => {
  equal(
    resolveLandingTarget("/", signedOut, { requested: true, attempted: true }),
    null,
  );
});

test("a signed-in visitor with sso=1 still lands on the dashboard, not SSO", () => {
  equal(
    resolveLandingTarget("/", signedIn, { requested: true, attempted: false }),
    APP_DEFAULT_ROUTE,
  );
});

test("without sso=1 a signed-out visitor is unchanged", () => {
  equal(
    resolveLandingTarget("/", signedOut, { requested: false, attempted: false }),
    null,
  );
});

test("isSafeReturnPath accepts a same-site absolute path", () => {
  ok(isSafeReturnPath("/dashboard/my-tasks"));
});

test("isSafeReturnPath rejects empty, relative and off-site values", () => {
  equal(isSafeReturnPath(null), false);
  equal(isSafeReturnPath(""), false);
  equal(isSafeReturnPath("dashboard"), false);
  equal(isSafeReturnPath("//evil.example.com"), false);
  equal(isSafeReturnPath("/\\evil"), false);
  equal(isSafeReturnPath("/\t/evil.example.com"), false);
  equal(isSafeReturnPath("/\n/x"), false);
  equal(isSafeReturnPath("https://evil.example.com"), false);
});

test("isSsoAttemptBlocked ignores absent and non-numeric markers", () => {
  const now = 1_700_000_000_000;
  equal(isSsoAttemptBlocked(null, now), false);
  equal(isSsoAttemptBlocked("abc", now), false);
});

test("isSsoAttemptBlocked is true inside the 2-minute window, false past it", () => {
  const now = 1_700_000_000_000;
  ok(isSsoAttemptBlocked(String(now - 1000), now));
  equal(isSsoAttemptBlocked(String(now - 2 * 60 * 1000), now), false);
});
