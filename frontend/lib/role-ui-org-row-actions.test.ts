import { equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { effectiveRole, isManagerOrAdmin } from "./effective-role.ts";
import { actionErrorCopy } from "./role-refusal.ts";

// PO-ROLE-UI-1 R4: on the Organizations page, Edit needs ADMIN/MANAGER and
// Delete needs ADMIN (organizations.controller.ts:178-179, :207-208). The
// row buttons and the bulk Activate / Deactivate / Delete actions must be
// hidden when the EFFECTIVE role cannot perform them, and the delete alert
// must map a 403 to the role sentence instead of a retry prompt.

function axiosLike(status: number | undefined, message: string) {
  return {
    message,
    response: status === undefined ? undefined : { status, data: { message } },
  };
}

const orgsSource = readFileSync(
  fileURLToPath(new URL("../app/dashboard/organizations/page.tsx", import.meta.url)),
  "utf8",
);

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

function roleGatesIn(region: string): string[] {
  return [...region.matchAll(/\{(can[A-Za-z]+) && \(/g)].map((m) => m[1]);
}

test("row Edit is gated on canManage and row Delete on canDeleteAdmin", () => {
  ok(orgsSource.includes("const canDeleteAdmin = role === 'ADMIN'"));
  const table = orgsSource.slice(
    orgsSource.indexOf("{/* Organizations Table */}"),
    orgsSource.indexOf("{/* Modals */}"),
  );
  // In order: Edit behind canManage, Delete behind canDeleteAdmin.
  ok(roleGatesIn(table).join(",") === "canManage,canDeleteAdmin", roleGatesIn(table).join(","));
});

test("bulk Activate / Deactivate need MANAGER, bulk Delete needs ADMIN", () => {
  const bulk = orgsSource.slice(
    orgsSource.indexOf("<BulkActionBar"),
    orgsSource.indexOf("</BulkActionBar>"),
  );
  ok(roleGatesIn(bulk).join(",") === "canManage,canManage,canDeleteAdmin", roleGatesIn(bulk).join(","));
});

test("a 403 on delete reads as the role sentence with no retry prompt", () => {
  const copy = actionErrorCopy(
    axiosLike(403, "Forbidden"),
    "Failed to delete organization. Please try again.",
  );
  equal(copy, "Only managers and admins can do this.");
  ok(!copy.toLowerCase().includes("try again"));
  // A genuine failure keeps the retry sentence (server message or fallback).
  equal(
    actionErrorCopy({ message: "Network Error" }, "Failed to delete organization. Please try again."),
    "Failed to delete organization. Please try again.",
  );
  ok(orgsSource.includes("actionErrorCopy(err, 'Failed to delete organization. Please try again.')"));
});
