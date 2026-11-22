import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// AUD-PO-4: the Users page explains which roles a new SSO user receives. It
// must match the backend: global role STAFF for every customer (ADMIN only for
// the owner of the operator org, entitlements.client.ts entitlementRoleFor),
// workspace OWNER for the org owner and MEMBER otherwise
// (mapEntitlementWorkspaceRole). This page edits the global role only, so it
// must not promise that the workspace role can be changed here.
const source = readFileSync(
  fileURLToPath(new URL("../app/dashboard/users/page.tsx", import.meta.url)),
  "utf8",
);
const text = source.replace(/<[^>]+>/g, "").replace(/\{" "\}/g, " ").replace(/\s+/g, " ");

test("names the roles SSO actually assigns", () => {
  ok(text.includes("New SSO users join as STAFF."), text);
  ok(text.includes("becomes the workspace Owner and everyone else joins as a Member"));
  ok(text.includes("The owner of the organization that runs this instance signs in as ADMIN."));
});

test("does not promise a workspace role change on this page", () => {
  ok(!text.includes("change their role here"));
  ok(text.includes("adjust their access here"));
  ok(!text.includes("land as CLIENT"));
});
