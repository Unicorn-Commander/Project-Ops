import { equal } from "node:assert/strict";
import { test } from "node:test";
import { effectiveRole, isManagerOrAdmin } from "./effective-role.ts";

test("a workspace OWNER or ADMIN membership raises STAFF to ADMIN", () => {
  equal(effectiveRole("STAFF", "OWNER"), "ADMIN");
  equal(effectiveRole("STAFF", "ADMIN"), "ADMIN");
  equal(effectiveRole("MANAGER", "OWNER"), "ADMIN");
});

test("a MANAGER membership raises STAFF to MANAGER and never lowers a MANAGER", () => {
  equal(effectiveRole("STAFF", "MANAGER"), "MANAGER");
  equal(effectiveRole("MANAGER", "MEMBER"), "MANAGER");
});

test("MEMBER, VIEWER, GUEST and no membership keep the global role", () => {
  for (const ws of ["MEMBER", "VIEWER", "GUEST", null, undefined]) {
    equal(effectiveRole("STAFF", ws), "STAFF");
  }
});

test("a global ADMIN stays ADMIN and a CLIENT is never raised", () => {
  equal(effectiveRole("ADMIN", "MEMBER"), "ADMIN");
  equal(effectiveRole("ADMIN", null), "ADMIN");
  equal(effectiveRole("CLIENT", "OWNER"), "CLIENT");
});

test("an unknown or missing global role yields undefined", () => {
  equal(effectiveRole(undefined, "OWNER"), undefined);
  equal(effectiveRole("ROOT", "OWNER"), undefined);
  equal(isManagerOrAdmin(undefined), false);
  equal(isManagerOrAdmin("ADMIN"), true);
  equal(isManagerOrAdmin("MANAGER"), true);
  equal(isManagerOrAdmin("STAFF"), false);
});
