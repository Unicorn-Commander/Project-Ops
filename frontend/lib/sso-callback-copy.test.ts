import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// PO-FIRST-SEEN-BATCH-1: the SSO callback is seen by ANY member signing in.
// When the sign-in handoff carries no token it must say that sign-in did not
// complete and offer a retry — never an operator/dev detail about the token.
// No network and no DOM: we read the source, like the other lib tests.

const source = readFileSync(
  fileURLToPath(new URL("../app/auth/sso-callback/page.tsx", import.meta.url)),
  "utf8",
);
const text = source
  .replace(/<[^>]+>/g, "")
  .replace(/\{" "\}/g, " ")
  .replace(/\s+/g, " ");

test("says sign-in did not complete when the handoff has no token", () => {
  ok(
    text.includes("Sign-in did not complete. Please try again."),
    "the no-token branch must carry the plain retry copy; page text: " + text,
  );
});

test("no operator/dev token detail reaches the member", () => {
  ok(
    !text.includes("No authentication token"),
    "the raw 'No authentication token returned from SSO.' must not render",
  );
  ok(!text.includes("SSO."), "no SSO plumbing detail in the member-facing copy");
});

test("offers a retry back to sign in", () => {
  ok(text.includes("Back to sign in"), "the error branch must offer the retry");
  // The retry button routes through the login page's SSO error handler.
  ok(
    source.includes("ssoErrorHref("),
    "the retry must go through the existing ssoErrorHref login bounce",
  );
});
