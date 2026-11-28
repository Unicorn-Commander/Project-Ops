import { test } from "node:test";
import assert from "node:assert/strict";
import {
  invitationLinkHref,
  IS_HOSTED_PROFILE,
} from "./invitation-link.ts";

// env is read at module load, so spawn is not needed: we only test the pure
// resolver against the process.env it saw. These assertions hold for any
// profile CI builds in (no NEXT_PUBLIC_* set).
test("invitationLinkHref is null without a configured site", () => {
  const href = invitationLinkHref();
  const siteRaw = (process.env.NEXT_PUBLIC_SITE_URL ?? "").trim();
  if (siteRaw && process.env.NEXT_PUBLIC_AUTH_MODE !== "local") {
    assert.equal(href, new URL(siteRaw).origin + "/signup");
  } else {
    assert.equal(href, null);
  }
});

test("IS_HOSTED_PROFILE mirrors the configured site URL", () => {
  assert.equal(
    IS_HOSTED_PROFILE,
    Boolean((process.env.NEXT_PUBLIC_SITE_URL ?? "").trim()),
  );
});
