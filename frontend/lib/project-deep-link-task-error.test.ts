import { ok } from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// PO-SILENT-1 (S3): the project board's deep-linked task fetch (from
// activity-feed / palette links) caught its failure with only a
// console.error, so "Could not open that task" never reached the user: the
// click silently did nothing. The fix raises the page's existing destructive
// toast; the board itself stays usable (no state is cleared on failure).
// No network and no DOM: we read the source, like the other lib tests.

const source = readFileSync(
  fileURLToPath(
    new URL("../app/dashboard/projects/[id]/page.tsx", import.meta.url),
  ),
  "utf8",
);

function deepLinkEffect(): string {
  const start = source.indexOf("fetchingDeepLinkedTaskRef.current = taskId");
  ok(start !== -1, "expected the deep-linked task fetch effect");
  const end = source.indexOf("}, [", start);
  ok(end !== -1, "unterminated deep-linked task effect");
  return source.slice(start, end);
}

test("a failed deep-linked task fetch toasts in plain words", () => {
  const effect = deepLinkEffect();
  const catchAt = effect.indexOf(".catch(");
  ok(catchAt !== -1, "expected the deep-linked fetch to keep its catch");
  const handler = effect.slice(catchAt, effect.indexOf(".finally(", catchAt));
  ok(
    handler.includes("Could not open that task"),
    "the catch must toast 'Could not open that task' (PO-SILENT-1 S3)",
  );
  ok(
    handler.includes("toast({") && handler.includes('variant: "destructive"'),
    "the failure must reach the page's existing destructive toast",
  );
});

test("the failure path keeps the board usable", () => {
  const effect = deepLinkEffect();
  const catchAt = effect.indexOf(".catch(");
  const handler = effect.slice(catchAt, effect.indexOf(".finally(", catchAt));
  ok(
    !/setTasks\(/.test(handler),
    "the catch must not clear or replace the board's task list",
  );
  ok(
    !/router\.(push|replace)/.test(handler),
    "the catch must not navigate away from the board",
  );
});
