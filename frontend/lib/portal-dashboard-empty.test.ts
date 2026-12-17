import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// PO-FIRST-SEEN-BATCH-1: a client member with no projects sees the dashboard
// "Recent projects" empty state. It must say projects appear once shared and
// give a way to contact the project team — not just describe future projects
// with no next step. No network and no DOM: we read the source.

const page = readFileSync(
  fileURLToPath(
    new URL("../app/client-portal/dashboard/page.tsx", import.meta.url),
  ),
  "utf8",
);

function recentProjectsEmptyBranch(): string {
  const start = page.indexOf("data.recentProjects.length === 0 ? (");
  ok(start !== -1, "expected the recent-projects empty/loaded ternary");
  const end = page.indexOf(") : (", start);
  ok(end !== -1, "unterminated recent-projects ternary");
  return page.slice(start, end);
}

const branch = recentProjectsEmptyBranch();

test("says projects appear once shared", () => {
  ok(
    branch.includes("Projects appear here once your team shares them with you."),
    "the empty state must say projects appear once shared; branch: " + branch,
  );
});

test("gives a way to contact the project team", () => {
  ok(
    branch.includes("reach out to your project team"),
    "the empty state must tell the client how to reach the project team",
  );
  ok(
    branch.includes("they'll add you"),
    "the empty state must say what the team will do next",
  );
});

test("the old future-projects copy no longer renders", () => {
  ok(
    !page.includes("Your projects will show up here"),
    "the old 'Your projects will show up here' title must be gone",
  );
  ok(
    !page.includes("As soon as we start work together"),
    "the old 'As soon as we start work together...' body must be gone",
  );
});
