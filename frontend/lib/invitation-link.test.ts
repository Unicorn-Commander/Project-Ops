import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { invitationLinkHref } from "./invitation-link.ts";

// The resolver reads the variable at call time, so the test drives both cases
// by setting it itself and never depends on what CI happens to build with.
const VAR = "NEXT_PUBLIC_STOREFRONT_SIGNUP_URL";
const saved = process.env[VAR];
afterEach(() => {
  if (saved === undefined) delete process.env[VAR];
  else process.env[VAR] = saved;
});

test("link is the configured storefront URL, used as is", () => {
  process.env[VAR] = "https://account.example.com/signup";
  assert.equal(invitationLinkHref(), "https://account.example.com/signup");
});

test("no link when the storefront URL is unset", () => {
  delete process.env[VAR];
  assert.equal(invitationLinkHref(), null);
});

test("no link for a non-https or malformed storefront URL", () => {
  process.env[VAR] = "http://account.example.com/signup";
  assert.equal(invitationLinkHref(), null);
  process.env[VAR] = "account.example.com/signup";
  assert.equal(invitationLinkHref(), null);
});
