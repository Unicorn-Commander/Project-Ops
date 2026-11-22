import { equal } from "node:assert/strict";
import { test } from "node:test";

import { cleanWorkspaceName, shouldPromptWorkspaceName } from "./workspace-name-prompt.ts";

// AUD-PO-5: a workspace created without an organization name prompts its
// owner to rename it on the first screen.
test("prompts an OWNER or ADMIN of a placeholder-named workspace", () => {
  equal(shouldPromptWorkspaceName({ needsName: true, role: "OWNER" }), true);
  equal(shouldPromptWorkspaceName({ needsName: true, role: "ADMIN" }), true);
});

test("does not prompt someone who cannot rename it", () => {
  for (const role of ["MANAGER", "MEMBER", "VIEWER", "GUEST"]) {
    equal(shouldPromptWorkspaceName({ needsName: true, role }), false);
  }
});

test("does not prompt for a named workspace or an older cached entry", () => {
  equal(shouldPromptWorkspaceName({ needsName: false, role: "OWNER" }), false);
  equal(shouldPromptWorkspaceName({ role: "OWNER" }), false);
  equal(shouldPromptWorkspaceName(null), false);
});

test("cleans the typed name", () => {
  equal(cleanWorkspaceName("  Acme Studio "), "Acme Studio");
  equal(cleanWorkspaceName("   "), null);
  equal(cleanWorkspaceName("x".repeat(121)), null);
});
