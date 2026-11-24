import { equal } from "node:assert/strict";
import { test } from "node:test";
import { safeExternalHref } from "./safe-href.ts";

test("allows an absolute https URL", () => {
  equal(safeExternalHref("https://example.com/page?x=1"), "https://example.com/page?x=1");
});

test("allows an absolute http URL", () => {
  equal(safeExternalHref("http://example.com"), "http://example.com");
});

test("returns null for a data: URL", () => {
  equal(safeExternalHref("data:text/html,<script>alert(1)</script>"), null);
  equal(safeExternalHref("data:application/pdf;base64,AA=="), null);
});

test("returns null for a javascript: URL", () => {
  equal(safeExternalHref("javascript:alert(1)"), null);
  equal(safeExternalHref("JAVASCRIPT:alert(1)"), null);
});

test("returns null for relative and non-http(s) schemes", () => {
  equal(safeExternalHref("/relative/path"), null);
  equal(safeExternalHref("ftp://example.com"), null);
  equal(safeExternalHref("mailto:example.com"), null);
  equal(safeExternalHref("example.com"), null);
});

test("returns null for empty, null, undefined and whitespace", () => {
  equal(safeExternalHref(""), null);
  equal(safeExternalHref(null), null);
  equal(safeExternalHref(undefined), null);
  equal(safeExternalHref("   "), null);
});

test("trims surrounding whitespace but keeps a valid URL", () => {
  equal(safeExternalHref("  https://example.com  "), "https://example.com");
});
