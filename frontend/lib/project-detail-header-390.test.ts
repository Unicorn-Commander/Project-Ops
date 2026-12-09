import { ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
// jsdom is not a project dependency. Parse the markup with a minimal regex
// instead: we only need the class attribute of the first <div> in the block.
function firstDivClasses(block: string): string[] {
  const m = block.match(/<div className="([^"]*)"/);
  if (!m) throw new Error("expected a <div className=...> in the header markup");
  return m[1].split(/\s+/).filter(Boolean);
}

// PO-FREE-WALK-1 F-2 (send-backs SB-3, R3-4): at 390 px (a phone) the project
// detail page's action row (Print, Clone project, Request approval, Edit
// Project) was clipped at the right edge because the header was a single
// non-wrapping flex row. The fix stacks the title block above the action row
// below the `sm` breakpoint and lets the action row wrap.
//
// These are BEHAVIOUR tests, not source pins: they extract the header markup
// structurally (the `no-print` div that holds the Print call), resolve each of
// its Tailwind classes to declarations out of the REAL COMPILED stylesheet
// (`.next/static/chunks/*.css`, produced by `npm run build`; CI's frontend
// job builds before `npm test`), evaluate those declarations at a 390 px
// viewport (respecting the `sm` = 40rem = 640px media query), and assert the
// resulting flex layout. No jsdom: a minimal structural reader is enough for
// the class lists.
//
// A 390-wide screenshot of the page is in $RUN_DIR/screenshots/
// (project-detail-390.png; see REPORT.md: without a signed-in backend the
// page renders its loading skeletons, and that is what the capture shows).

const ROOT = new URL("..", import.meta.url).pathname;
const PAGE = join(ROOT, "app/dashboard/projects/[id]/page.tsx");
const NEXT = join(ROOT, ".next");

// Sanity: the test file lives in frontend/lib/, so ROOT is frontend/.
// Verify .next exists before reading the page source.
ok(existsSync(NEXT), `expected ${NEXT} to exist (run \`npm run build\` first)`);

function pageSource(): string {
  return readFileSync(PAGE, "utf8");
}

// The interactive header: the div that carries `no-print` and contains the
// Print call (its print-only twin renders none of the actions).
function interactiveHeaderMarkup(): string {
  const src = pageSource();
  const printIdx = src.indexOf("window.print()");
  ok(printIdx !== -1, "expected the Print call (window.print()) in the page source");
  const before = src.slice(0, printIdx);
  const headerMatches = [...before.matchAll(/<div className="([^"]*\bno-print\b[^"]*)"/g)];
  ok(
    headerMatches.length > 0,
    "expected a no-print div before the Print call (the interactive header)",
  );
  const headerDiv = headerMatches[headerMatches.length - 1];
  const start = headerDiv.index;
  const after = src.slice(start);
  const endMarker = after.indexOf("{/* Main Content */}");
  ok(endMarker !== -1, "expected the Main Content marker after the header");
  // The header div opens but does not close inside the window (the trailing
  // section comment sits inside the header's last child), so keep the whole
  // window: it starts at the header div and contains the complete action row.
  // jsdom lowercases `className` to `classname` when parsing JSX-style markup
  // into HTML; wrap in a <span> so body.firstElementChild is the header div.
  return `<span>${after.slice(0, endMarker)}</span>`;
}

function compiledCss(): string {
  ok(existsSync(NEXT), "run `npm run build` first (.next is missing)");
  const chunksDir = join(NEXT, "static/chunks");
  const css = readdirSync(chunksDir)
    .filter((f) => f.endsWith(".css"))
    .map((f) => readFileSync(join(chunksDir, f), "utf8"))
    .join("\n");
  ok(css.length > 0, "expected at least one compiled css chunk under .next/static/chunks");
  return css;
}

const REM_PX = 16; // the viewport's CSS font size

function mediaMinPx(header: string): number {
  const m = header.match(/min-width:\s*([\d.]+)(rem|px)/);
  if (!m) return 0;
  const value = parseFloat(m[1]);
  return m[2] === "rem" ? value * REM_PX : value;
}

// Split the compiled css into regions that apply at `viewportPx`: top-level
// (outside any @media) plus the bodies of qualifying @media (min-width)
// blocks. Every `@media ... {` header at any depth is skipped or included;
// other at-rules are kept in the top-level region.
function regionsAt(css: string, viewportPx: number): string[] {
  const regions: string[] = [];
  let top = "";
  let topStart = 0;
  let i = 0;
  const n = css.length;
  while (i < n) {
    if (css[i] === "@") {
      const headerMatch = css.slice(i).match(/^@media[^{]+\{/);
      if (headerMatch) {
        const header = headerMatch[0];
        let depth = 1;
        let j = i + header.length;
        while (j < n && depth) {
          if (css[j] === "{") depth += 1;
          else if (css[j] === "}") depth -= 1;
          j += 1;
        }
        const body = css.slice(i + header.length, j - 1);
        top += css.slice(topStart, i);
        if (viewportPx >= mediaMinPx(header)) {
          regions.push(body);
        }
        topStart = j;
        i = j;
        continue;
      }
    }
    i += 1;
  }
  top += css.slice(topStart);
  regions.push(top);
  return regions;
}

// The declarations for one class, in document order across the applicable
// regions (later rule wins).
function declarationsFor(className: string, css: string, viewportPx: number): string[] {
  const escaped = className.replace(/:/g, "\\\\:");
  const decls: string[] = [];
  const ruleRe = new RegExp(`\\.${escaped}(?![\\w-])[^{}]*\\{([^{}]*)\\}`, "g");
  for (const region of regionsAt(css, viewportPx)) {
    let r: RegExpExecArray | null;
    while ((r = ruleRe.exec(region)) !== null) {
      decls.push(r[1]);
    }
  }
  return decls;
}

function flexDirectionFromClasses(classes: string[], css: string, viewportPx: number): string {
  let direction = "row"; // CSS initial value
  for (const cls of classes) {
    for (const decl of declarationsFor(cls, css, viewportPx)) {
      const dm = (decl || "").match(/flex-direction:\s*([\w-]+)/);
      if (dm) direction = dm[1];
    }
  }
  return direction;
}

function flexWrapAt(classes: string[], css: string, viewportPx: number): boolean {
  let wrap = false; // CSS initial value: flex-wrap: nowrap
  for (const cls of classes) {
    for (const decl of declarationsFor(cls, css, viewportPx)) {
      const wm = (decl || "").match(/flex-wrap:\s*([\w-]+)/);
      if (wm) wrap = wm[1] === "wrap";
    }
  }
  return wrap;
}

function headerClasses(): string[] {
  return firstDivClasses(interactiveHeaderMarkup());
}

test("F-2: at 390 px the interactive header is a flex column (actions stack below the title)", () => {
  const css = compiledCss();
  strictEqual(
    flexDirectionFromClasses(headerClasses(), css, 390),
    "column",
    "at 390 px the header must stack title and actions",
  );
});

test("F-2: at >=640 px the header is back to a row", () => {
  const css = compiledCss();
  strictEqual(
    flexDirectionFromClasses(headerClasses(), css, 800),
    "row",
    "at 800 px the header must be a row again",
  );
});

test("F-2: the action row (the div holding the Print call) wraps at 390 px", () => {
  const css = compiledCss();
  const headerHtml = interactiveHeaderMarkup();
  const windowPrint = headerHtml.indexOf("window.print()");
  const before = headerHtml.slice(0, windowPrint);
  const divMatches = [...before.matchAll(/<div className="([^"]*)"/g)];
  ok(divMatches.length > 0, "expected a div before the Print call");
  const rowClasses = divMatches[divMatches.length - 1][1].split(/\s+/).filter(Boolean);
  ok(flexWrapAt(rowClasses, css, 390), "the action row must wrap its buttons at 390 px");
});

test("F-2: all four walk-through actions are present in the header", () => {
  const headerHtml = interactiveHeaderMarkup();
  for (const label of ["Print", "Clone project", "Request approval", "Edit Project"]) {
    strictEqual(
      headerHtml.includes(label),
      true,
      `header must still render "${label}"`,
    );
  }
});
