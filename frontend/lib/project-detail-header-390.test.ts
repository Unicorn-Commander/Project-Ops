import { ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// PO-FREE-WALK-1 F-2: at 390 px (a phone) the project detail page's action row
// — Print, Clone project, Request approval, Edit Project — was clipped at the
// right edge because the header was a single non-wrapping flex row. The fix
// stacks the title block above the action row below the `sm` breakpoint and
// lets the action row wrap. These tests read the page source and pin the
// classes, so the layout cannot regress to a clipped row. (A 390-wide
// screenshot lives in $RUN_DIR/screenshots/ — see REPORT.md.)

const pageSource = readFileSync(
  fileURLToPath(
    new URL("../app/dashboard/projects/[id]/page.tsx", import.meta.url),
  ),
  "utf8",
);

// The F-2 fix is annotated in the page source; anchor the header lookups on
// it so the tests read the fixed block, not a legacy one.
ok(
  pageSource.includes("PO-FREE-WALK-1 F-2"),
  "expected the PO-FREE-WALK-1 F-2 annotation in the page source",
);

// The interactive header is the div marked `no-print` that carries the
// action buttons (its print-only twin renders none of them).
function interactiveHeader(): string {
  const m = pageSource.match(
    /F-2:[\s\S]*?<div className="([^"]+)"[^>]*>\s*<div className="flex min-w-0/,
  );
  ok(m !== null, "expected the interactive header div in the page source");
  return m![1];
}

test("F-2: the interactive header wraps into a column below sm", () => {
  const classes = interactiveHeader();
  ok(classes.includes("flex-col"), "header must be a flex column on narrow screens");
  ok(/(^|\s)sm:flex-row/.test(classes), "header must go back to a row at sm and up");
  ok(!classes.includes("justify-between") || /(^|\s)sm:justify-between/.test(classes),
    "justify-between must only apply at sm and up (a column never justifies across)");
});

test("F-2: the title block can shrink so long titles never overflow 390 px", () => {
  const m = pageSource.match(
    /F-2:[\s\S]*?<div className="([^"]+)"[^>]*>\s*<div className="([^"]+)">\s*<Button[\s\S]*?variant="outline"/,
  );
  ok(m !== null, "expected the back-button title block inside the header");
  ok(m![2].includes("min-w-0"), "title block must allow shrinking (min-w-0)");
});

test("F-2: the action row wraps on narrow screens", () => {
  const m = pageSource.match(
    /<div className="([^"]*flex-wrap[^"]*)">\s*<Button[\s\S]*?window\.print\(\)/,
  );
  ok(m !== null, "expected the action row div (the one holding the Print button)");
  ok(m![1].includes("flex-wrap"), "action row must wrap its buttons");
});

test("F-2: the action row stays hidden in print mode (header is no-print)", () => {
  // The action row is a child of the interactive header; the header carries
  // no-print, which hides the whole row at print time (v1.6.56 behavior).
  const headerClasses = interactiveHeader();
  ok(headerClasses.includes("no-print"), "interactive header must keep no-print");
});

test("F-2: all four walk-through actions are still present in the action row", () => {
  const row = pageSource.match(
    /<div className="[^"]*flex-wrap[^"]*"[\s\S]*?window\.print\(\)[\s\S]*?<\/div>\s*<\/div>/,
  )?.[0];
  ok(row !== null, "expected the flex-wrap action row block");
  for (const label of ["Print", "Clone project", "Request approval", "Edit Project"]) {
    strictEqual(
      row!.includes(label),
      true,
      `action row must still render "${label}"`,
    );
  }
});
