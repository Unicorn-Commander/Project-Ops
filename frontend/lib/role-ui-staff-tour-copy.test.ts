import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// PO-ROLE-UI-1 R7: the staff welcome tour opens for ADMIN, MANAGER and
// STAFF alike (StaffOnboarding is the staff surface), but its first slide
// promised "billing clients", which STAFF cannot do. The slide must promise
// only what STAFF can do, reusing wording the app already ships; no new
// feature claims.

const source = readFileSync(
  fileURLToPath(new URL("../components/onboarding/staff-onboarding.tsx", import.meta.url)),
  "utf8",
);
const tour = source.slice(
  source.indexOf("const WELCOME_TOUR_STEPS"),
  source.indexOf("export interface StaffOnboardingProps"),
);
const slide1 = tour.slice(tour.indexOf("title: \"Welcome to Project Ops\""), tour.indexOf("title: \"Three views"));
const body1 = slide1.match(/body: "([^"]*)"/)?.[1] ?? "";

test("the tour no longer promises billing clients to STAFF", () => {
  ok(body1.length > 0, slide1);
  ok(!body1.toLowerCase().includes("bill"), body1);
});

test("the reworded slide uses existing app wording for what STAFF can do", () => {
  ok(body1.includes("Your workspace for planning work and tracking time."));
  ok(body1.includes("Projects, tasks, the schedule, and your CRM all live in one place"));
});

test("the other two slides are untouched", () => {
  ok(tour.includes("See your projects as a list, drag tasks across the Kanban board"));
  ok(tour.includes("Press \u2318K (Ctrl K on Windows / Linux) anywhere"));
});
