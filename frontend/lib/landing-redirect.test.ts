import { equal } from "node:assert/strict";
import { test } from "node:test";
import { APP_DEFAULT_ROUTE, resolveLandingTarget } from "./landing-redirect.ts";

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
