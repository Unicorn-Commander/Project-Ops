import { deepEqual, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { fetchKanbanFilterData } from "./kanban-filter-fetch.ts";

// PO-FIRST-RUN-BATCH-1 P3: GET /users is manager-only on the backend, so a
// STAFF member always gets a 403 there. The kanban page used to fetch
// /projects and /users in one try/catch and empty BOTH lists in the shared
// catch, killing the project filter for every STAFF member. Each fetch must
// fail on its own.

function httpError(status: number): Error {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status },
  });
}

test("users 403 keeps the project list", async () => {
  const get = async (path: string) => {
    if (path.startsWith("/projects")) {
      return { data: { projects: [{ id: "p1", title: "Acme rollout" }] } };
    }
    throw httpError(403);
  };
  const result = await fetchKanbanFilterData(get);
  deepEqual(result.projects, [{ id: "p1", title: "Acme rollout" }]);
  deepEqual(result.users, []);
  ok(!result.projectsFailed, "project fetch did not fail");
  ok(result.usersFailed, "users failure is reported, not swallowed");
});

test("projects failure does not touch the users list", async () => {
  const get = async (path: string) => {
    if (path.startsWith("/projects")) throw httpError(500);
    return { data: { data: [{ id: "u1" }] } };
  };
  const result = await fetchKanbanFilterData(get);
  deepEqual(result.projects, []);
  deepEqual(result.users, [{ id: "u1" }]);
  ok(result.projectsFailed);
  ok(!result.usersFailed);
});

test("both failing yields two empty lists and two failure flags", async () => {
  const get = async () => {
    throw httpError(500);
  };
  const result = await fetchKanbanFilterData(get);
  deepEqual(result.projects, []);
  deepEqual(result.users, []);
  ok(result.projectsFailed && result.usersFailed);
});

test("response shapes match what the page accepted before", async () => {
  const get = async (path: string) => {
    if (path.startsWith("/projects")) return { data: [{ id: "p2" }] };
    return { data: { data: [{ id: "u2" }] } };
  };
  const result = await fetchKanbanFilterData(get);
  deepEqual(result.projects, [{ id: "p2" }]);
  deepEqual(result.users, [{ id: "u2" }]);
});

test("the kanban page fetches through the split-catch helper", () => {
  const source = readFileSync(
    fileURLToPath(new URL("../app/dashboard/kanban/page.tsx", import.meta.url)),
    "utf8",
  );
  ok(source.includes("fetchKanbanFilterData"), "page uses the helper");
  // The old combined catch (both setters emptying in one block) is gone.
  ok(
    !/catch\s*\([^)]*\)\s*\{[^}]*setProjects\(\[\]\)[^}]*setUsers\(\[\]\)/.test(source),
    "no combined catch empties both lists",
  );
});
