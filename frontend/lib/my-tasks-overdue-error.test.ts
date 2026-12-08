import { ok } from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// PO-SILENT-1 (S1): my-tasks/page.tsx fetched the overdue tasks and its catch
// only did console.error + setOverdueTasks([]), so a failed read rendered as
// "0 overdue" — the empty fallback presented as the truth. The fix keeps the
// empty list (the banner simply hides) but flags the failure and the Overdue
// card shows "Could not load overdue tasks" instead of the zero.
// No network and no DOM: we read the source, like the other lib tests.

const source = readFileSync(
  fileURLToPath(new URL("../app/dashboard/my-tasks/page.tsx", import.meta.url)),
  "utf8",
);

function overdueFetch(): string {
  const start = source.indexOf("const fetchOverdueTasks");
  ok(start !== -1, "expected fetchOverdueTasks in the my-tasks page");
  const end = source.indexOf("}, [", start);
  ok(end !== -1, "unterminated fetchOverdueTasks");
  return source.slice(start, end);
}

test("a failed overdue read is flagged, not swallowed as an empty list", () => {
  const fn = overdueFetch();
  const catchAt = fn.indexOf("catch (error)");
  ok(catchAt !== -1, "expected the overdue fetch to keep its catch");
  const handler = fn.slice(catchAt);
  ok(
    handler.includes("setOverdueTasks([])"),
    "the empty-list fallback may stay, the banner must not crash",
  );
  ok(
    handler.includes("setOverdueLoadFailed(true)"),
    "the catch must mark the read as failed (PO-SILENT-1 S1)",
  );
  const success = fn.slice(0, catchAt);
  ok(
    success.includes("setOverdueLoadFailed(false)"),
    "a successful read must clear the failed flag",
  );
});

test("the Overdue card shows the failure sentence, never a zero, while failed", () => {
  const cardAt = source.indexOf('text-muted-foreground">Overdue<');
  ok(cardAt !== -1, "expected the Overdue stat card");
  const card = source.slice(cardAt, cardAt + 700);
  ok(
    card.includes("overdueLoadFailed"),
    "the Overdue card must branch on the failed flag",
  );
  const failedBranch = card.slice(
    card.indexOf("overdueLoadFailed"),
    card.indexOf("taskCounts.overdue"),
  );
  ok(
    failedBranch.includes("Could not load overdue tasks"),
    "the failed branch must show 'Could not load overdue tasks'",
  );
  ok(
    !failedBranch.includes("taskCounts.overdue"),
    "the failed branch must not render the zero count (PO-SILENT-1 S1)",
  );
});
