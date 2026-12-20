import { equal } from "node:assert/strict";
import { test } from "node:test";
import { effectiveRole, isManagerOrAdmin } from "./effective-role.ts";

// PO-ROLE-UI-1 R2 (pure part): GET /organizations/stats is ADMIN/MANAGER
// only (organizations.controller.ts:111-112), while GET /organizations also
// allows STAFF - so the stats call is gated on that rule and the list is
// never blanked by a refused stats load.
// BEHAVIOR: role-ui-organizations.test.tsx renders the real page, resolves
// the role AFTER first render (P1-b), and asserts who requests stats, who
// sees the cards, and that STAFF still gets the list.

test("effective STAFF skips the stats call; effective ADMIN or MANAGER loads it", () => {
  equal(isManagerOrAdmin(effectiveRole("STAFF", "MEMBER")), false); // no stats request
  equal(isManagerOrAdmin(effectiveRole("STAFF", "MANAGER")), true);
  equal(isManagerOrAdmin(effectiveRole("STAFF", "OWNER")), true); // buyer
});
