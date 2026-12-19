import { equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { effectiveRole, isManagerOrAdmin } from "./effective-role.ts";
import { isForbiddenError } from "./role-refusal.ts";

// PO-ROLE-UI-1 R6: GET /reports/profitability is ADMIN/MANAGER only
// (reporting.controller.ts:39-40). For an effective STAFF the 403 made the
// Profitability tab shout "Couldn't load profitability ... Check your
// connection". STAFF must get the designed "No financial visibility" Lock
// state; a real connection failure keeps the retry copy.

function axiosLike(status: number | undefined, message: string) {
  return {
    message,
    response: status === undefined ? undefined : { status, data: { message } },
  };
}

const section = readFileSync(
  fileURLToPath(new URL("../components/reporting/profitability-section.tsx", import.meta.url)),
  "utf8",
);

test("an effective STAFF never sends the request; managers and admins do", () => {
  const staff = effectiveRole("STAFF", "MEMBER");
  equal(staff !== undefined && !isManagerOrAdmin(staff), true); // certain refusal: skip
  equal(effectiveRole("STAFF", "MANAGER") !== undefined && !isManagerOrAdmin(effectiveRole("STAFF", "MANAGER")), false);
  equal(effectiveRole("STAFF", "OWNER") !== undefined && !isManagerOrAdmin(effectiveRole("STAFF", "OWNER")), false);
  ok(section.includes("if (role !== undefined && !isManagerOrAdmin(role))"));
});

test("a 403 lands in the Lock state, not the connection error", () => {
  ok(isForbiddenError(axiosLike(403, "Forbidden")));
  ok(!isForbiddenError(axiosLike(500, "Internal Server Error")));
  const fetchBody = section.slice(
    section.indexOf("const fetchData = useCallback"),
    section.indexOf("useEffect(() => {"),
  );
  ok(fetchBody.includes("if (isForbiddenError(err)) {"));
  ok(fetchBody.includes("setForbidden(true)"));
  // The Lock branch renders before the connection-error branch.
  const lockIdx = section.indexOf("if (forbidden) {");
  const errIdx = section.indexOf("if (error) {");
  ok(lockIdx > -1 && errIdx > -1 && lockIdx < errIdx);
});

test("the Lock state is the one designed card, reused in both paths", () => {
  const copies = section.match(/No financial visibility/g) ?? [];
  equal(copies.length, 1); // a single MoneyLockedCard, no duplicated copy
  ok(section.includes("<MoneyLockedCard />"));
  ok(section.includes("Profitability figures are limited to managers and admins"));
  // A genuine failure still offers the connection-error retry.
  ok(section.includes("Check your connection and try again"));
});
