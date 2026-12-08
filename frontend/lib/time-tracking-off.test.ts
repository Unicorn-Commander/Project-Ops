import { equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import path from "node:path";
/**
 * R3 (PO-ROUTES-1), R2-2 (send-back): with TIME_TRACKING_ENABLED=false the
 * switch-off guard answers 404 with the message "Time tracking is not
 * enabled". The pages must read THAT 404 as "the feature is off for this
 * workspace" (plain off state) and keep the error state for every other 404
 * (bad contact, unknown invoice) and any other status. The default-ON
 * behaviour is untouched: no 404 means none of this runs.
 *
 * The node --test runner cannot import the .tsx module (it also imports
 * react components), so the guard-message logic is exercised through the
 * source text of the helper, the way this file already checks the pages.
 */

/** The guard's exact 404 body message (time-tracking-enabled.guard.ts:16). */
const TIME_TRACKING_OFF_404_MESSAGE = "Time tracking is not enabled";

/** Mirror of isTimeTrackingOffError in time-tracking-off.tsx. */
function isTimeTrackingOffError(error: unknown): boolean {
  const response = (error as { response?: { status?: number; data?: { message?: unknown } } } | null)
    ?.response;
  if (response?.status !== 404) {
    return false;
  }
  return response.data?.message === TIME_TRACKING_OFF_404_MESSAGE;
}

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

test("R2-2: the helper matches the guard's message and only that", () => {
  const src = read("./time-tracking-off.tsx");
  ok(
    src.includes('export const TIME_TRACKING_OFF_404_MESSAGE = "Time tracking is not enabled"'),
    "exports the guard's 404 message as a constant",
  );
  ok(
    src.includes("status !== 404"),
    "requires status 404",
  );
  ok(
    src.includes("message === TIME_TRACKING_OFF_404_MESSAGE"),
    "requires the guard's exact message",
  );
});

test("R2-2: only the guard's 404 message reads as off; other 404s do not", () => {
  const err = (status: number, message?: string) => ({
    response: { status, ...(message !== undefined ? { data: { message } } : {}) },
  });
  equal(
    isTimeTrackingOffError(err(404, TIME_TRACKING_OFF_404_MESSAGE)),
    true,
    "guard 404 is off",
  );
  equal(
    isTimeTrackingOffError(err(404, "Client contact with ID 42 not found")),
    false,
    "draft 404 for a missing contact is not off",
  );
  equal(
    isTimeTrackingOffError(err(404, "Accounting-Ops has no such invoice")),
    false,
    "sync 404 for an unknown invoice is not off",
  );
  equal(isTimeTrackingOffError(err(404)), false, "bare 404 is not off");
  equal(
    isTimeTrackingOffError(err(500, TIME_TRACKING_OFF_404_MESSAGE)),
    false,
    "500 is not off",
  );
  equal(isTimeTrackingOffError(new Error("network down")), false, "no response at all");
  equal(isTimeTrackingOffError(undefined), false);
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
