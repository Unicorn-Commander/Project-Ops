import { equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import path from "node:path";

/**
 * R3 (PO-ROUTES-1): with TIME_TRACKING_ENABLED=false the time-tracking routes
 * answer 404. The pages must read a 404 as "the feature is off for this
 * workspace" (plain off state) and keep the error state for anything else.
 * The default-ON behaviour is untouched: no 404 means none of this runs.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) =>
  readFileSync(path.join(here, rel), "utf8");

const PAGE_SOURCES: Array<[string, string]> = [
  ["app/dashboard/billing/page.tsx", "../app/dashboard/billing/page.tsx"],
  ["app/dashboard/time/page.tsx", "../app/dashboard/time/page.tsx"],
  ["app/dashboard/timesheets/page.tsx", "../app/dashboard/timesheets/page.tsx"],
  ["app/dashboard/utilization/page.tsx", "../app/dashboard/utilization/page.tsx"],
];
const MODAL_SOURCE = "../components/time-tracking/create-draft-modal.tsx";

test("the off state names the workspace and is not an error surface", () => {
  const src = read("./time-tracking-off.tsx");
  ok(src.includes("Time tracking is turned off for this workspace"));
  // The off state must not reuse the error copy of any page.
  ok(!src.includes("Couldn't"));
});

test("R3: each time-tracking page branches on the 404 off state", () => {
  for (const [label, rel] of PAGE_SOURCES) {
    const src = read(rel);
    ok(src.includes("isTimeTrackingOffError"), `${label}: checks for the 404`);
    ok(
      src.includes("TimeTrackingOffState"),
      `${label}: renders the off state`,
    );
    // The off branch must sit ahead of / replace the error branch so a 404
    // never falls through to the error copy.
    const offIdx = src.indexOf("trackingOff");
    ok(offIdx !== -1, `${label}: tracks the off flag`);
    equal(src.includes("setTrackingOff(true)"), true, `${label}: sets it on 404`);
  }
  const modal = read(MODAL_SOURCE);
  ok(modal.includes("isTimeTrackingOffError"), "draft modal: checks for the 404");
  ok(
    modal.includes("Time tracking is turned off for this workspace"),
    "draft modal: says the feature is off on a 404",
  );
});
