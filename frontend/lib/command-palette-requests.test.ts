import { equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import path from "node:path";

/**
 * R1 (PO-ROUTES-1): the command palette used to GET /tasks/me, a route the
 * backend has never had; the .catch fallback to GET /tasks?take=100 masked the
 * 404. The palette must request the fallback route directly.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(
  path.join(here, "../components/command-palette.tsx"),
  "utf8",
);

test("command palette requests GET /tasks?take=100 directly", () => {
  ok(
    source.includes('api.get("/tasks?take=100")'),
    "expected api.get(\"/tasks?take=100\") in command-palette.tsx",
  );
});

test("command palette never requests the dead /tasks/me route", () => {
  equal(source.includes("/tasks/me"), false);
});
