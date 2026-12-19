import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// PO-FIRST-RUN-BATCH-1 P4: a workspace with ZERO projects opened the master
// schedule to "No projects fit the current window or filters." — advice for
// a filter problem that does not exist, with no way forward. The Gantt must
// render a first-run empty state with a "Create your first project" action,
// and keep the window/filters message for the filtered case only.

const gantt = readFileSync(
  fileURLToPath(new URL("../components/schedule/gantt.tsx", import.meta.url)),
  "utf8",
);
const schedule = readFileSync(
  fileURLToPath(new URL("../app/dashboard/schedule/page.tsx", import.meta.url)),
  "utf8",
);

const emptyStart = gantt.indexOf("visibleRowCount === 0 ? (");
const firstRunStart = gantt.indexOf("projects.length === 0 ? (", emptyStart);
const cta = gantt.indexOf("Create your first project");
const filtersMsg = gantt.indexOf("No projects fit the current window or filters.");

test("zero projects renders a first-run state, not filter advice", () => {
  ok(emptyStart !== -1, "expected the gantt empty-body conditional");
  ok(
    firstRunStart > emptyStart,
    "the empty body branches on a zero-project workspace first",
  );
  // The first-run branch (heading + CTA) sits between the zero-project
  // check and the else arm that still carries the window/filters copy.
  ok(cta > firstRunStart && cta < filtersMsg, "the create CTA is in the first-run branch");
  ok(filtersMsg !== -1, "the window/filters message survives in the else arm");
  const firstRunText = gantt.slice(firstRunStart, cta);
  ok(firstRunText.includes("No projects yet"), "names the real state");
  ok(
    !firstRunText.includes("No projects fit"),
    "the first-run branch must not carry the window/filters message",
  );
});

test("the filtered empty state keeps the window/filters guidance", () => {
  ok(
    gantt.includes("Use the navigation arrows to move the timeline, or clear the filters."),
    "the filtered case still explains navigation",
  );
});

test("the schedule page wires the CTA to the create-project modal", () => {
  ok(gantt.includes("onCreateProject"), "Gantt accepts the create callback");
  ok(schedule.includes("CreateProjectModal"), "page mounts the create modal");
  ok(
    schedule.includes("onCreateProject={workspaceCanWrite"),
    "CTA is gated on workspace write access",
  );
  ok(
    schedule.includes("fetchProjects();"),
    "creating a project refreshes the schedule list",
  );
});
