import { equal, ok } from "node:assert/strict";
import { test } from "node:test";
import { effectiveRole, isManagerOrAdmin } from "./effective-role.ts";
import { actionErrorCopy } from "./role-refusal.ts";

// PO-ROLE-UI-1 R4 (pure part): on the Organizations page, Edit needs
// ADMIN/MANAGER and Delete needs ADMIN (organizations.controller.ts:178-179,
// :207-208), so the row buttons and the bulk actions are hidden when the
// EFFECTIVE role cannot perform them.
// BEHAVIOR: role-ui-organizations.test.tsx renders the real page per role
// (row Edit/Delete + New Organization visibility, STAFF selection/bulk bar
// hidden per P3-a) and drives row Delete into a 403, asserting the alert
// says "Only admins can do this." (P2) with no retry prompt.

test("effective STAFF sees no row Edit or Delete; effective MANAGER sees Edit only", () => {
  const staff = effectiveRole("STAFF", "MEMBER");
  equal(isManagerOrAdmin(staff), false); // Edit hidden
  equal(staff === "ADMIN", false); // Delete hidden

  const manager = effectiveRole("STAFF", "MANAGER");
  equal(isManagerOrAdmin(manager), true); // Edit shown
  equal(manager === "ADMIN", false); // Delete hidden

  const buyer = effectiveRole("STAFF", "OWNER");
  equal(isManagerOrAdmin(buyer), true); // Edit shown
  equal(buyer === "ADMIN", true); // Delete shown
});

test("a 403 on delete reads as a role sentence with no retry prompt", () => {
  const copy = actionErrorCopy(
    axiosLike(403, "Forbidden"),
    "Failed to delete organization. Please try again.",
  );
  ok(!copy.toLowerCase().includes("try again"));
  // A genuine failure keeps the retry sentence (server message or fallback).
  equal(
    actionErrorCopy({ message: "Network Error" }, "Failed to delete organization. Please try again."),
    "Failed to delete organization. Please try again.",
  );
});

function axiosLike(status: number | undefined, message: string) {
  return {
    message,
    response: status === undefined ? undefined : { status, data: { message } },
  };
}
