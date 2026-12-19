import { equal, ok } from "node:assert/strict";
import { test } from "node:test";
import { effectiveRole, isManagerOrAdmin } from "./effective-role.ts";
import { actionErrorCopy } from "./role-refusal.ts";

// PO-ROLE-UI-1 R5 (pure part): DELETE /contacts/:id is ADMIN/MANAGER
// (contacts.controller.ts), so Delete is hidden below effective MANAGER and
// the refusal maps to a sentence.
// BEHAVIOR: role-ui-contact-page.test.tsx renders the real ContactsPage per
// role (STAFF has no row Delete; MANAGER does) and drives the confirm dialog
// into a 403, asserting the toast reads "Only managers and admins can do
// this." and never the raw "Forbidden".

function axiosLike(status: number | undefined, message: string) {
  return {
    message,
    response: status === undefined ? undefined : { status, data: { message } },
  };
}

test("effective STAFF loses Delete; effective MANAGER and ADMIN keep it", () => {
  equal(isManagerOrAdmin(effectiveRole("STAFF", "MEMBER")), false); // hidden
  equal(isManagerOrAdmin(effectiveRole("STAFF", "MANAGER")), true);
  equal(isManagerOrAdmin(effectiveRole("STAFF", "OWNER")), true); // buyer
});

test("a 403 on delete becomes the role sentence; other failures unchanged", () => {
  const copy = actionErrorCopy(axiosLike(403, "Forbidden"), "Failed to delete contact");
  equal(copy, "Only managers and admins can do this.");
  ok(!copy.includes("Forbidden"));
  equal(
    actionErrorCopy(axiosLike(404, "Contact not found"), "Failed to delete contact"),
    "Contact not found",
  );
  equal(
    actionErrorCopy({ message: "Network Error" }, "Failed to delete contact"),
    "Failed to delete contact",
  );
});
