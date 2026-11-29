import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// PO-DOS-L2 (1b-6): the /users list endpoint reads `limit` (users.controller.ts
// findAll), not `take`. getUserOptions sent `take: 200`, which the endpoint
// ignored, so the assignee picker silently received only the default 10 users.
// The request must use the parameter the endpoint actually honors.
const source = readFileSync(
  fileURLToPath(new URL("./time-tracking-api.ts", import.meta.url)),
  "utf8",
);

const getUserOptions = source.slice(
  source.indexOf("export const getUserOptions"),
  source.indexOf("export const getUserOptions") + 400,
);

test("getUserOptions requests /users with limit, not take", () => {
  ok(getUserOptions.includes("/users"), "still calls /users");
  ok(/limit:\s*200/.test(getUserOptions), "must send limit: 200");
  ok(!/take:\s*200/.test(getUserOptions), "must not send take: 200");
});
