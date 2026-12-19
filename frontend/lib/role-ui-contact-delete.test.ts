import { equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { effectiveRole, isManagerOrAdmin } from "./effective-role.ts";
import { actionErrorCopy } from "./role-refusal.ts";

// PO-ROLE-UI-1 R5: DELETE /contacts/:id is ADMIN/MANAGER
// (contacts.controller.ts:114-115). An effective STAFF saw the Delete
// button and a raw "Forbidden" toast on confirm. The button must be hidden
// below effective MANAGER, and the toast must read as a sentence.

function axiosLike(status: number | undefined, message: string) {
  return {
    message,
    response: status === undefined ? undefined : { status, data: { message } },
  };
}

const contactsSource = readFileSync(
  fileURLToPath(new URL("../app/dashboard/contacts/page.tsx", import.meta.url)),
  "utf8",
);

test("effective STAFF loses Delete; effective MANAGER and ADMIN keep it", () => {
  equal(isManagerOrAdmin(effectiveRole("STAFF", "MEMBER")), false); // hidden
  equal(isManagerOrAdmin(effectiveRole("STAFF", "MANAGER")), true);
  equal(isManagerOrAdmin(effectiveRole("STAFF", "OWNER")), true); // buyer
});

test("the row Delete button sits behind the effective-role gate", () => {
  ok(contactsSource.includes("const canDelete = isManagerOrAdmin(role)"));
  const gate = contactsSource.indexOf(
    "{canDelete && (\n                            <Button",
  );
  ok(gate > -1, "Delete button must be wrapped in {canDelete && (...)}");
  ok(contactsSource.slice(gate, gate + 700).includes("handleDeleteClick"));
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
  ok(contactsSource.includes('actionErrorCopy(error, "Failed to delete contact")'));
});
