import { equal } from "node:assert/strict";
import { test } from "node:test";

import { rowsToCsv } from "./csv-export.ts";

// CSV-PO-2 (F121): formula-injection prefixes are neutralized before quoting.
// escapeCell is not exported, so the cases are checked through rowsToCsv with
// a single-cell row; that exercises the same code path.
const cell = (value: unknown) => rowsToCsv([[value]]);

test("prefixes a formula cell with a single quote before any quoting", () => {
  const out = cell('=HYPERLINK("http://x")');
  // The prefixed value starts with a single quote (satisfies the task's
  // "'=" or '= prefix check); the original double quotes force quoting.
  equal(out.startsWith(`"'=`), true);
  equal(out, `"'=HYPERLINK(""http://x"")"`);
  equal(cell("=A1+B1"), "'=A1+B1");
});

test("quotes a cell containing a carriage return", () => {
  equal(cell("a\rb"), `"a\rb"`);
});

test("leaves a plain cell unchanged", () => {
  equal(cell("plain"), "plain");
});

// CSV-PO-3 (F121): numbers must stay numbers in the CSV — credits and
// hour totals (-12.5) must not be exported as quoted/prefixed text, which
// would break spreadsheet sums. Only strings get the formula prefix.
test("exports a negative number as a number (no prefix)", () => {
  equal(cell(-5), "-5");
  equal(cell(-12.5), "-12.5");
  equal(cell(1000), "1000");
});

test("still prefixes a STRING with a leading minus (formula guard)", () => {
  equal(cell("-5"), `'-5`);
  equal(cell("=1+1"), "'=1+1");
});
