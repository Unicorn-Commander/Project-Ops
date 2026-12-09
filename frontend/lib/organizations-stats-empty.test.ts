import { deepEqual, ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { normalizeOrganizationStats } from "./organization-stats.ts";

// PO-FREE-WALK-1 F-1 (send-back SB-2): CRM > Organizations crashed on EVERY
// load for a Free org with no CRM organizations. The page renders
// stats.byType.agency / .business / .individual with no guard
// (app/dashboard/organizations/page.tsx), and the backend stats endpoint
// counts ACTIVE orgs only — a brand-new Free workspace (or one whose only
// org is inactive) can answer a stats object missing some or all byType
// keys, so `stats.byType.agency` is `undefined` inside the render and React
// throws "Something went wrong". The real fix is the API-boundary
// normalizer: whatever the server sends in, all four byType counts (and the
// other fields) come out as numbers.
//
// Behaviour test: the normalizer is imported and called with empty/partial
// shapes. (organizations-api.ts also exports async functions over the axios
// instance, but importing the module under `node --test` + a loader works —
// the module's top level only creates an axios instance.)

const FULL = {
  total: 3,
  active: 2,
  byType: { agency: 1, business: 1, individual: 0, partner: 0 },
  withPortalAccess: 1,
  totalContacts: 4,
};

test("F-1: null/undefined stats -> all four byType keys out, all numbers", () => {
  for (const raw of [null, undefined]) {
    const stats = normalizeOrganizationStats(raw);
    deepEqual(stats, {
      total: 0,
      active: 0,
      byType: { agency: 0, business: 0, individual: 0, partner: 0 },
      withPortalAccess: 0,
      totalContacts: 0,
    });
    strictEqual(typeof stats.byType.agency, "number", "byType.agency must be a number");
    strictEqual(typeof stats.byType.business, "number", "byType.business must be a number");
    strictEqual(typeof stats.byType.individual, "number", "byType.individual must be a number");
    strictEqual(typeof stats.byType.partner, "number", "byType.partner must be a number");
  }
});

test("F-1: stats with NO byType at all (the empty Free org shape) -> all four keys out", () => {
  const stats = normalizeOrganizationStats({ total: 0, active: 0 });
  deepEqual(stats.byType, { agency: 0, business: 0, individual: 0, partner: 0 });
  strictEqual(stats.total, 0);
  strictEqual(stats.active, 0);
  strictEqual(stats.withPortalAccess, 0);
  strictEqual(stats.totalContacts, 0);
});

test("F-1: a PARTIAL byType (missing keys) -> the missing ones default to 0", () => {
  const stats = normalizeOrganizationStats({
    total: 1,
    active: 1,
    byType: { agency: 1, business: 0, individual: 0, partner: 0 },
  } as Parameters<typeof normalizeOrganizationStats>[0]);
  deepEqual(stats.byType, { agency: 1, business: 0, individual: 0, partner: 0 });
});

test("F-1: a FULL stats object passes through unchanged", () => {
  const stats = normalizeOrganizationStats(FULL);
  deepEqual(stats, FULL);
});

test("F-1: non-number junk in byType does not survive as undefined", () => {
  // A malformed server answer must not leak `undefined` into the render;
  // each key is coerced to a number default when absent.
  const stats = normalizeOrganizationStats({
    byType: { agency: "1" as unknown as number, business: 0, individual: 0, partner: 0 },
  });
  ok(stats.byType.agency !== undefined);
  deepEqual(stats.byType.business, 0);
  deepEqual(stats.byType.individual, 0);
  deepEqual(stats.byType.partner, 0);
});
