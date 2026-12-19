import { equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { effectiveRole, isManagerOrAdmin } from "./effective-role.ts";

// PO-ROLE-UI-1 R2: the Organizations page fetched GET /organizations and
// GET /organizations/stats in one Promise.all. Stats is ADMIN/MANAGER only
// (organizations.controller.ts:111-112), so for a STAFF caller the refused
// stats rejected the whole load and the STAFF-allowed list rendered empty.
// The page must load the list even when stats is refused, and STAFF must
// not request (or see) the stats cards at all.

const orgsSource = readFileSync(
  fileURLToPath(new URL("../app/dashboard/organizations/page.tsx", import.meta.url)),
  "utf8",
);

test("effective STAFF skips the stats call; effective ADMIN or MANAGER loads it", () => {
  equal(isManagerOrAdmin(effectiveRole("STAFF", "MEMBER")), false); // no stats request
  equal(isManagerOrAdmin(effectiveRole("STAFF", "MANAGER")), true);
  equal(isManagerOrAdmin(effectiveRole("STAFF", "OWNER")), true); // buyer
});

test("a refused stats load degrades to null instead of blanking the list", () => {
  // Stats is gated on the effective role and its rejection is swallowed,
  // so only the (STAFF-allowed) list call can fail the load.
  ok(orgsSource.includes("const canSeeStats = isManagerOrAdmin(role)"));
  const loadBody = orgsSource.slice(
    orgsSource.indexOf("async function loadData"),
    orgsSource.indexOf("function handleSearch"),
  );
  ok(loadBody.includes("canSeeStats"));
  ok(loadBody.includes("getOrganizationStats().catch(() => null)"));
  ok(loadBody.includes("getOrganizations(filters)"));
});
