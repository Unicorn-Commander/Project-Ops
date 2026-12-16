import { equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { QUOTE_TOTAL_UNAVAILABLE, formatCents } from "./quote-money.ts";

test("PO-MSD2-5: a null or non-finite quote total reads 'unavailable', never $0", () => {
  for (const v of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
    equal(formatCents(v, "USD"), "unavailable");
  }
  equal(QUOTE_TOTAL_UNAVAILABLE, "unavailable");
});

test("a real figure, including a real zero, still formats as money", () => {
  equal(formatCents(140000, "USD"), "$1,400.00");
  equal(formatCents(0, "USD"), "$0.00");
  equal(formatCents(1234, "NOT-A-CURRENCY"), "12.34 NOT-A-CURRENCY");
});

test("PO-MSD2-5: the quote panel (portal and staff) formats through quote-money and shows the degraded note", () => {
  const src = readFileSync(new URL("../components/project/quote-panel.tsx", import.meta.url), "utf8");
  ok(src.includes('from "@/lib/quote-money"'), "quote-panel must use lib/quote-money formatCents");
  ok(!/function formatCents/.test(src), "quote-panel must not keep a local formatCents");
  ok(/quote\.degraded\s*&&/.test(src), "quote-panel must render the degraded note from quote.degraded");
  ok(src.includes("QUOTE_TOTALS_DEGRADED_NOTE"));
  for (const page of [
    "../app/client-portal/projects/[id]/page.tsx",
    "../app/dashboard/projects/[id]/page.tsx",
  ]) {
    const p = readFileSync(new URL(page, import.meta.url), "utf8");
    ok(p.includes("<QuotePanel "), `${page} renders the shared QuotePanel`);
  }
});
