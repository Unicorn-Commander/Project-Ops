import { ok } from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// PO-SILENT-1 (F163): the dashboard's fetchDashboardData wrapped BOTH calls
// inside Promise.all with inner `.catch(...)` fallbacks (the /projects call
// fell back to `{ data: { data: [] } }`, getMyTasks to an empty page). A
// failed fetch therefore resolved "successfully" with zero rows, the outer
// try/catch never fired, and an API outage rendered as zero KPIs and empty
// lists instead of the existing error toast. These tests pin the fixed shape:
// the two calls carry no inner catch, and the outer handler still toasts.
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

test("dashboard fetches projects and tasks without inner catches", () => {
  const body = promiseAllBody();
  ok(
    body.includes('api.get("/projects'),
    "expected the /projects call inside Promise.all",
  );
  ok(body.includes("getMyTasks("), "expected getMyTasks inside Promise.all");
  ok(
    !body.includes(".catch("),
    "inner .catch() swallows the failure so the outer error toast never " +
      "runs and an outage looks like an empty dashboard (PO-SILENT-1)",
  );
});

test("dashboard keeps the outer error toast for failed fetches", () => {
  const handler = source.slice(source.indexOf("const fetchDashboardData"));
  ok(
    handler.includes('title: "Error"') &&
      handler.includes("Failed to load dashboard data"),
    "the existing error toast must stay wired to the outer catch",
  );
});
