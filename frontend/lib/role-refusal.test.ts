import { equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  FORBIDDEN_ACTION_MESSAGE,
  FORBIDDEN_ADMIN_ONLY_MESSAGE,
  actionErrorCopy,
  isForbiddenError,
} from "./role-refusal.ts";
import { effectiveRole, isManagerOrAdmin } from "./effective-role.ts";

// PO-ROLE-UI-1 R3: New Organization (POST /organizations is ADMIN/MANAGER
// only) must be hidden for effective roles below MANAGER, and a 403 must
// read as one plain sentence instead of the backend's raw "Forbidden".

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
const modalSource = readFileSync(
  fileURLToPath(new URL("../components/modals/create-organization-modal.tsx", import.meta.url)),
  "utf8",
);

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

test("a buyer (effective ADMIN) keeps the button; effective STAFF does not", () => {
  equal(isManagerOrAdmin(effectiveRole("STAFF", "OWNER")), true);
  equal(isManagerOrAdmin(effectiveRole("STAFF", "MANAGER")), true);
  equal(isManagerOrAdmin(effectiveRole("STAFF", "MEMBER")), false);
});

test("New Organization is behind the effective-role gate in both places", () => {
  ok(orgsSource.includes("const canManage = isManagerOrAdmin(role)"));
  const header = orgsSource.slice(
    orgsSource.indexOf('<div className="flex items-center gap-2">'),
    orgsSource.indexOf("{/* Statistics Cards */}"),
  );
  ok(header.includes("{canManage && ("));
  ok(header.includes("New Organization"));
  // The empty-state CTA is gated too.
  ok(orgsSource.includes(") : canManage ? ("));
});

test("the modal maps the refusal through the shared helper", () => {
  ok(modalSource.includes("actionErrorCopy(err, 'Failed to create organization')"));
  ok(!modalSource.includes("err.response?.data?.message || 'Failed to create organization'"));
});
