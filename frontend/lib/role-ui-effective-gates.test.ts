import { equal } from "node:assert/strict";
import { test } from "node:test";
import { effectiveRole, isManagerOrAdmin } from "./effective-role.ts";

// PO-ROLE-UI-1 R1 (pure part): the Settings admin card and the project
// document upload/delete controls must gate on the EFFECTIVE workspace role,
// not the GLOBAL user.role. A buyer is STAFF globally but OWNER -> effective
// ADMIN, and the backend RolesGuard accepts their admin calls.
// BEHAVIOR lives in the render tests that mount the real components:
// role-ui-settings-admin-links.test.tsx (admin card + P1-a links) and
// role-ui-document-list.test.tsx (upload / delete per role).

test("a buyer (global STAFF + workspace OWNER = effective ADMIN) sees the gated features", () => {
  const role = effectiveRole("STAFF", "OWNER");
  equal(role, "ADMIN"); // Settings "Admin settings" card
  equal(isManagerOrAdmin(role), true); // document delete + upload
});

test("an effective STAFF keeps the admin card and document delete hidden", () => {
  const role = effectiveRole("STAFF", "MEMBER");
  equal(role === "ADMIN", false);
  equal(isManagerOrAdmin(role), false);
  // Upload stays open to STAFF (the backend allows it).
  equal(["ADMIN", "MANAGER", "STAFF"].includes(role as string), true);
});
