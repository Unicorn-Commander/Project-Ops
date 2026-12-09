import { equal, ok } from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// PO-FREE-WALK-1 F-1: CRM > Organizations crashed on EVERY load for a Free
// org. The page renders stats.byType.agency / .business / .individual with no
// guard (app/dashboard/organizations/page.tsx), and the backend stats endpoint
// counts ACTIVE orgs only — a brand-new Free workspace (or one whose only org
// is deactivated) answers byType WITHOUT any of the three keys, so
// `stats.byType.agency` is `undefined` inside a template literal and React
// throws "Something went wrong" on every load. The fix normalizes the stats
// response at the API boundary (getOrganizationStats) so byType always carries
// all four OrgType counts as numbers. The import chain here (axios + "@/..."
// aliases) cannot load under `node --test`, so the normalizer's behavior is
// pinned by its exact source and the call sites by source checks — the same
// technique as create-task-modal-params.test.ts.

const apiPath = fileURLToPath(new URL("./organizations-api.ts", import.meta.url));
const apiSource = readFileSync(apiPath, "utf8");

test("F-1: the API module exports a normalizeOrganizationStats boundary", () => {
  ok(
    apiSource.includes("export function normalizeOrganizationStats"),
    "organizations-api.ts must export normalizeOrganizationStats",
  );
  ok(
    /byType:\s*\{[\s\S]*?agency:\s*raw\?\.byType\?\.agency \?\? 0,/.test(apiSource),
    "byType.agency must default to 0 when absent",
  );
  ok(
    /business:\s*raw\?\.byType\?\.business \?\? 0,/.test(apiSource) &&
      /individual:\s*raw\?\.byType\?\.individual \?\? 0,/.test(apiSource),
    "byType.business and .individual must default to 0 when absent",
  );
  ok(
    /partner:\s*raw\?\.byType\?\.partner \?\? 0,/.test(apiSource),
    "byType.partner must default to 0 when absent (OrgType has four values)",
  );
  ok(
    /total:\s*raw\?\.total \?\? 0,/.test(apiSource),
    "total must default to 0 when absent",
  );
});

test("F-1: getOrganizationStats runs its response through the boundary", () => {
  ok(
    /export async function getOrganizationStats[\s\S]*?normalizeOrganizationStats\(response\.data\)[\s\S]*?\}/.test(
      apiSource,
    ),
    "getOrganizationStats must return the normalized shape",
  );
});

const pageSource = readFileSync(
  fileURLToPath(
    new URL("../app/dashboard/organizations/page.tsx", import.meta.url),
  ),
  "utf8",
);

test("F-1: the page reads byType fields straight (guaranteed by the boundary)", () => {
  ok(
    pageSource.includes("stats.byType.agency") &&
      pageSource.includes("stats.byType.business") &&
      pageSource.includes("stats.byType.individual"),
    "page still renders all three byType counts (safe now: boundary guarantees numbers)",
  );
  ok(
    /import \{[\s\S]*?getOrganizationStats[\s\S]*?\} from ['"]@\/lib\/organizations-api['"]/.test(
      pageSource,
    ),
    "page must keep using the API-boundary getOrganizationStats",
  );
});

const servicePath = fileURLToPath(
  new URL("../../backend/src/organizations/organizations.service.ts", import.meta.url),
);
const serviceSource = readFileSync(servicePath, "utf8");

test("F-1: the backend byType reduce guards against unknown groupBy keys", () => {
  ok(
    /if \(key in acc\) \{[\s\S]*?acc\[key\] = item\._count;[\s\S]*?\}/.test(serviceSource),
    "the getStats reduce must only write known OrgType keys (PO-FREE-WALK-1 F-1)",
  );
  ok(
    serviceSource.includes(
      "{ agency: 0, business: 0, individual: 0, partner: 0 }",
    ),
    "the getStats accumulator must carry all four OrgType counts",
  );
});
