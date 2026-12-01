import { ok } from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// PO-SILENT-1 (F163), round 2: the dashboard's fetchDashboardData must keep
// widget isolation (each call inside Promise.all carries its own catch so one
// failing widget can't blank the whole dashboard) AND must not hide a failure
// as empty data. The original main code failed the second half: its inner
// catches returned bare empty payloads (`{ data: { data: [] } }`), so an API
// outage rendered as zero KPIs and empty lists with no toast. Round 1 failed
// the first half: it deleted the inner catches, so one rejected call threw
// away the other call's data. The fixed shape: each catch returns a
// LOAD_FAILED marker, the successful parts still render, and every failed
// part triggers the existing error toast once, naming what failed.
// No network and no DOM: we read the source, like the other lib tests.

const pagePath = fileURLToPath(
  new URL("../app/dashboard/page.tsx", import.meta.url),
);
const source = readFileSync(pagePath, "utf8");

// Pull the Promise.all([...]) array literal out of fetchDashboardData.
function promiseAllBody(): string {
  const start = source.indexOf("await Promise.all([");
  ok(start !== -1, "expected a Promise.all([...]) fetch in the dashboard");
  const end = source.indexOf("]);", start);
  ok(end !== -1, "unterminated Promise.all in the dashboard");
  return source.slice(start, end);
}

function fetchFnBody(): string {
  const start = source.indexOf("const fetchDashboardData");
  ok(start !== -1, "expected fetchDashboardData in the dashboard");
  return source.slice(start);
}

test("dashboard keeps widget isolation: each call carries its own catch", () => {
  const body = promiseAllBody();
  ok(
    body.includes('api.get("/projects') ||
      body.includes('.get("/projects'),
    "expected the /projects call inside Promise.all",
  );
  ok(body.includes("getMyTasks("), "expected getMyTasks inside Promise.all");
  const projectsPart = body.slice(0, body.indexOf("getMyTasks("));
  const tasksPart = body.slice(body.indexOf("getMyTasks("));
  ok(
    projectsPart.includes(".catch("),
    "the /projects call must keep its own catch: one failing widget must " +
      "not blank the whole dashboard (isolation)",
  );
  ok(
    tasksPart.includes(".catch("),
    "getMyTasks must keep its own catch: one failing widget must not " +
      "blank the whole dashboard (isolation)",
  );
});

test("a failed part is marked, never returned as a bare empty data shape", () => {
  const body = promiseAllBody();
  const catches = body.match(/\.catch\(\(\)\s*=>\s*[^)]*\)/g) ?? [];
  ok(
    catches.length === 2,
    `expected exactly two inner catches inside Promise.all, found ${catches.length}`,
  );
  for (const one of catches) {
    ok(
      one.includes("LOAD_FAILED"),
      "an inner catch must return the LOAD_FAILED marker, not fake an " +
        `empty result (PO-SILENT-1); found: ${one}`,
    );
  }
  ok(
    !body.includes("{ data: { data: [] } }"),
    "a catch must not fake an empty projects payload (PO-SILENT-1)",
  );
});

test("every failed part reaches the existing error toast in plain words", () => {
  const fn = fetchFnBody();
  ok(
    fn.includes("Couldn't load your projects."),
    "a failed projects fetch must name itself in the toast",
  );
  ok(
    fn.includes("Couldn't load your tasks."),
    "a failed tasks fetch must name itself in the toast",
  );
  const failedIdx = fn.indexOf("failedParts");
  ok(failedIdx !== -1, "expected a failed-parts list in fetchDashboardData");
  const toastBlock = fn.slice(failedIdx, fn.indexOf("setLoading(false)"));
  ok(
    /if \(failedParts\.length > 0\)[\s\S]*toast\(\{[\s\S]*variant: "destructive"/.test(
      toastBlock,
    ),
    "the failed-parts list must drive one destructive toast call",
  );
});

test("dashboard keeps the outer error toast for unexpected failures", () => {
  const handler = fetchFnBody();
  ok(
    handler.includes('title: "Error"') &&
      handler.includes("Failed to load dashboard data"),
    "the existing error toast must stay wired to the outer catch",
  );
});
