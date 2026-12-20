import { equal, ok } from "node:assert/strict";
import { test } from "node:test";
import {
  FORBIDDEN_ACTION_MESSAGE,
  FORBIDDEN_ADMIN_ONLY_MESSAGE,
  actionErrorCopy,
  isForbiddenError,
} from "./role-refusal.ts";

// PO-ROLE-UI-1 R3 + P2 (pure part): a 403 body is the bare
// { statusCode: 403, message: "Forbidden" } and must read as one plain
// sentence - the manager/admin sentence by default, the admin-only variant
// for ADMIN-only actions.
// BEHAVIOR: role-ui-organizations.test.tsx (row Delete alert says "Only
// admins can do this." on a 403; the create modal shows the sentence, never
// "Forbidden") and role-ui-contact-page.test.tsx (delete toast sentence).

function axiosLike(status: number | undefined, message: string) {
  return {
    message,
    response: status === undefined ? undefined : { status, data: { message } },
  };
}

test("a 403 reads as the role sentence, never the raw Forbidden", () => {
  const copy = actionErrorCopy(axiosLike(403, "Forbidden"), "Failed to create organization");
  equal(copy, FORBIDDEN_ACTION_MESSAGE);
  equal(copy, "Only managers and admins can do this.");
  ok(isForbiddenError(axiosLike(403, "Forbidden")));
});

test("P2: an ADMIN-only action says only admins; the default stays managers and admins", () => {
  // DELETE /organizations/:id is ADMIN only: the refusal names admins.
  equal(FORBIDDEN_ADMIN_ONLY_MESSAGE, "Only admins can do this.");
  equal(
    actionErrorCopy(
      axiosLike(403, "Forbidden"),
      "Failed to delete organization. Please try again.",
      FORBIDDEN_ADMIN_ONLY_MESSAGE,
    ),
    "Only admins can do this.",
  );
  // ADMIN/MANAGER actions keep the existing sentence by default.
  equal(
    actionErrorCopy(axiosLike(403, "Forbidden"), "Failed to create organization"),
    "Only managers and admins can do this.",
  );
  // The admin variant only ever replaces the copy on a 403.
  equal(
    actionErrorCopy(
      axiosLike(404, "Organization not found"),
      "Failed to delete organization",
      FORBIDDEN_ADMIN_ONLY_MESSAGE,
    ),
    "Organization not found",
  );
});

test("other failures keep the server message or the fallback, unchanged", () => {
  equal(
    actionErrorCopy(axiosLike(400, "Organization name is required"), "Failed to create organization"),
    "Organization name is required",
  );
  equal(actionErrorCopy(axiosLike(500, "Internal Server Error"), "Failed to create organization"), "Internal Server Error");
  equal(actionErrorCopy({ message: "Network Error" }, "Failed to create organization"), "Failed to create organization");
  ok(!isForbiddenError(axiosLike(500, "Internal Server Error")));
  ok(!isForbiddenError(undefined));
});
