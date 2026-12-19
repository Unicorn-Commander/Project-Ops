import { equal, ok } from "node:assert/strict";
import { test } from "node:test";
import { effectiveRole, isManagerOrAdmin } from "./effective-role.ts";
import { isForbiddenError } from "./role-refusal.ts";

// PO-ROLE-UI-1 R6 (pure part): GET /reports/profitability is ADMIN/MANAGER
// only (reporting.controller.ts:39-40), so effective STAFF never sends the
// request, and a 403 classifies as a refusal (Lock state), not a
// connection failure.
// BEHAVIOR: role-ui-profitability-render.test.tsx renders the real
// <ProfitabilitySection> per role and outcome: STAFF sees the designed
// "No financial visibility" Lock state with no request sent; a manager sees
// the report; a late 403 lands in the Lock state; a network failure keeps
// the retry card.

function axiosLike(status: number | undefined, message: string) {
  return {
    message,
    response: status === undefined ? undefined : { status, data: { message } },
  };
}

test("an effective STAFF never sends the request; managers and admins do", () => {
  const staff = effectiveRole("STAFF", "MEMBER");
  equal(staff !== undefined && !isManagerOrAdmin(staff), true); // certain refusal: skip
  equal(effectiveRole("STAFF", "MANAGER") !== undefined && !isManagerOrAdmin(effectiveRole("STAFF", "MANAGER")), false);
  equal(effectiveRole("STAFF", "OWNER") !== undefined && !isManagerOrAdmin(effectiveRole("STAFF", "OWNER")), false);
});

test("a 403 classifies as a refusal, any other failure as a connection error", () => {
  ok(isForbiddenError(axiosLike(403, "Forbidden")));
  ok(!isForbiddenError(axiosLike(500, "Internal Server Error")));
  ok(!isForbiddenError({ message: "Network Error" }));
});
