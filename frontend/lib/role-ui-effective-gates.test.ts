import { equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { effectiveRole, isManagerOrAdmin } from "./effective-role.ts";

// PO-ROLE-UI-1 R1: the Settings admin card and the project document
// upload/delete controls used to gate on the GLOBAL user.role (document-list
// read it straight out of localStorage), so a buyer - STAFF globally,
// workspace OWNER and therefore effective ADMIN - was hidden features the
// backend grants them (roles.guard.ts judges by the effective role). Both
// pages must gate on useEffectiveRole() instead.

const settingsSource = readFileSync(
  fileURLToPath(new URL("../app/dashboard/settings/page.tsx", import.meta.url)),
  "utf8",
);
const documentListSource = readFileSync(
  fileURLToPath(new URL("../components/documents/document-list.tsx", import.meta.url)),
  "utf8",
);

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

test("the Settings page gates the admin card on the effective role", () => {
  ok(settingsSource.includes("useEffectiveRole"));
  ok(!settingsSource.includes('user?.role === "ADMIN"'));
});

test("document-list gates on the effective role, not the localStorage global role", () => {
  ok(documentListSource.includes("useEffectiveRole"));
  ok(!documentListSource.includes("getItem('userRole')"));
  ok(documentListSource.includes("isManagerOrAdmin(role)"));
});
