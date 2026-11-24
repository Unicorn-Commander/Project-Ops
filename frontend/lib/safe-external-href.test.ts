import { equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { safeExternalHref } from "./safe-external-href.ts";

test("an absolute http(s) URL passes through (normalized)", () => {
  equal(
    safeExternalHref("https://storage.example.com/bkt/invoices/a.pdf?X-Amz-Signature=abc"),
    "https://storage.example.com/bkt/invoices/a.pdf?X-Amz-Signature=abc",
  );
  equal(safeExternalHref("http://localhost:9000/bkt/a.pdf"), "http://localhost:9000/bkt/a.pdf");
  equal(safeExternalHref("  https://example.com/x  "), "https://example.com/x");
  equal(safeExternalHref("HTTPS://EXAMPLE.COM/x"), "https://example.com/x");
});

test("script-bearing and non-web schemes are refused", () => {
  for (const value of [
    "javascript:alert(document.cookie)",
    "JaVaScRiPt:alert(1)",
    " javascript:alert(1)",
    "java\tscript:alert(1)",
    "java\nscript:alert(1)",
    "\u0001javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "data:application/pdf;base64,AAAA",
    "vbscript:msgbox(1)",
    "blob:https://example.com/0b9c3f1e-2a4d-4c8e-9f10-1234567890ab",
    "file:///etc/passwd",
    "ftp://example.com/a.pdf",
    "mailto:ada@example.com",
    "about:blank",
  ]) {
    equal(safeExternalHref(value), null, value);
  }
});

test("relative, empty, malformed and non-string values are refused", () => {
  for (const value of [
    "",
    "   ",
    "/dashboard/billing",
    "//example.com/a.pdf",
    "example.com/a.pdf",
    "https://",
    null,
    undefined,
    42,
    { href: "https://example.com" },
  ]) {
    equal(safeExternalHref(value), null, String(value));
  }
});

test("the billing page renders previewUrl only through safeExternalHref (PO-HTML-2)", () => {
  const source = readFileSync(
    new URL("../app/dashboard/billing/page.tsx", import.meta.url),
    "utf8",
  );
  ok(source.includes('from "@/lib/safe-external-href"'));
  ok(!/href=\{[^}]*previewUrl[^}]*\}/.test(source), "previewUrl must not be put in an href raw");
  ok(/safeExternalHref\(result\.previewUrl\)/.test(source));
});

test("the draft modal and the quote panel render server URLs only through safeExternalHref (PO156-R2-P2-2)", () => {
  for (const [file, field] of [
    ["../components/time-tracking/create-draft-modal.tsx", "previewUrl"],
    ["../components/project/quote-panel.tsx", "share_url"],
  ] as const) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    ok(source.includes('from "@/lib/safe-external-href"'), file);
    ok(
      !new RegExp(`href=\\{[^}]*${field}[^}]*\\}`).test(source),
      `${field} must not be put in an href raw (${file})`,
    );
    ok(new RegExp(`safeExternalHref\\([a-z?.]*${field}\\)`).test(source), file);
  }
});
