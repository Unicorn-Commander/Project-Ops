import { ok } from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// PO-SILENT-6 (F163): timer-widget.tsx and time-entry-modal.tsx loaded their
// project pickers with `.catch(() => setProjects([]))`, so a failed project
// fetch was indistinguishable from "this workspace has no projects": the
// member only ever saw the "Pick a project" hint. The fix keeps the empty
// list but also raises the toast both components already use for their other
// failures. No network and no DOM: we read the sources, like the other lib
// tests.

function sourceOf(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
}

// Pull the body of the `.catch(...)` that follows getProjectOptions().
function projectFetchCatch(source: string): string {
  const start = source.indexOf("getProjectOptions()");
  ok(start !== -1, "expected a getProjectOptions() call");
  const catchAt = source.indexOf(".catch(", start);
  ok(catchAt !== -1, "expected a .catch() on the project fetch");
  const end = source.indexOf(".finally(", catchAt);
  ok(end !== -1, "unterminated .catch() on the project fetch");
  return source.slice(catchAt, end);
}

for (const [name, rel] of [
  ["timer-widget", "../components/time-tracking/timer-widget.tsx"],
  ["time-entry-modal", "../components/time-tracking/time-entry-modal.tsx"],
] as const) {
  test(`${name} toasts when the project fetch fails`, () => {
    const handler = projectFetchCatch(sourceOf(rel));
    ok(
      handler.includes("setProjects([])"),
      "the empty-list fallback may stay, the picker must not crash",
    );
    ok(
      handler.includes("toast("),
      "a failed project fetch must also raise the existing toast, not fail " +
        "silently as \"no projects\" (PO-SILENT-6)",
    );
  });
}
