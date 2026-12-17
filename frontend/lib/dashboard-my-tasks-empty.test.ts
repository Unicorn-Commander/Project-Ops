import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// PO-FIRST-SEEN-BATCH-1: the dashboard My Tasks card's empty state is seen by
// any staff workspace member. It must link to My Tasks and explain how to
// create or receive a first assignment — not just cheer about inbox zero.
// No network and no DOM: we read the source, like the other lib tests.

const source = readFileSync(
  fileURLToPath(new URL("../app/dashboard/page.tsx", import.meta.url)),
  "utf8",
);

function myTasksEmptyBranch(): string {
  const start = source.indexOf("myTasks.length === 0 ? (");
  ok(start !== -1, "expected the My Tasks empty/loaded ternary in the dashboard");
  const end = source.indexOf(") : (", start);
  ok(end !== -1, "unterminated My Tasks ternary in the dashboard");
  return source.slice(start, end);
}

const branch = myTasksEmptyBranch();

test("explains how to create or receive a first assignment", () => {
  ok(
    branch.includes(
      'body="Tasks appear here when someone assigns them to you.',
    ),
    "the empty state must name where assigned tasks appear; branch: " + branch,
  );
  ok(
    branch.includes("Create a task from any project"),
    "the empty state must explain creating a first task",
  );
  ok(
    branch.includes("ask a teammate to assign you your first one"),
    "the empty state must explain receiving a first assignment",
  );
});

test("links to My Tasks from the empty state", () => {
  ok(
    branch.includes("Go to My Tasks"),
    "the empty state must carry a My Tasks action; branch: " + branch,
  );
  ok(
    branch.includes('router.push("/dashboard/my-tasks")'),
    "the empty-state action must navigate to /dashboard/my-tasks",
  );
});

test("the raw placeholder copy no longer renders", () => {
  ok(
    !source.includes("Enjoy the breathing room"),
    "the old 'No pending tasks assigned to you. Enjoy the breathing room.' copy must be gone",
  );
});
