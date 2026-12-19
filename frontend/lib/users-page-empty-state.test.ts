import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// PO-FIRST-RUN-BATCH-1 P1: on the Users page, the empty-state "Invite user"
// CTA opened the create-user modal, which builds a NON-SSO password account.
// Real team invites live in Settings > Workspaces (workspaces-card.tsx invite
// panel + workspace-invitations.tsx). The primary CTA must point at Settings;
// the password-account action stays as a clearly labelled secondary.
const source = readFileSync(
  fileURLToPath(new URL("../app/dashboard/users/page.tsx", import.meta.url)),
  "utf8",
);
const text = source
  .replace(/<[^>]+>/g, "")
  .replace(/\{" "\}/g, " ")
  .replace(/\s+/g, " ");

test("empty state offers the workspace invite path as the primary CTA", () => {
  ok(source.includes('href="/dashboard/settings"'), "links to Settings");
  ok(text.includes("Invite a teammate"), "names the teammate invite CTA");
  // The old modal-opening "Invite user" label is gone from this page.
  ok(!text.includes("Invite user"), "no modal-opening invite user CTA left");
});

test("password-account creation stays as a labelled secondary action", () => {
  ok(
    text.includes("Create a password account (no SSO)"),
    "secondary label names the non-SSO password account",
  );
  // Primary first, secondary after it (document order in the action row).
  const primary = text.indexOf("Invite a teammate");
  const secondary = text.indexOf("Create a password account (no SSO)");
  ok(primary !== -1 && secondary > primary, "primary precedes secondary");
  // The secondary keeps the create-user modal; the invite CTA is a Link.
  const secondaryBlock = source.slice(
    source.indexOf("Create a password account (no SSO)") - 400,
    source.indexOf("Create a password account (no SSO)"),
  );
  ok(
    secondaryBlock.includes("setIsCreateModalOpen(true)"),
    "secondary still opens the create-user modal",
  );
});
