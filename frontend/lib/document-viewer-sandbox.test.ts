import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// PO-HTML-1: every iframe that renders an uploaded file must be sandboxed, and
// the sandbox must never grant allow-same-origin (which would let the frame
// reach the app's cookies). The PDF viewer needs allow-scripts to render; the
// text viewer needs nothing.
const modal = readFileSync(
  fileURLToPath(new URL("../components/documents/document-viewer-modal.tsx", import.meta.url)),
  "utf8",
);
const pdf = readFileSync(
  fileURLToPath(new URL("../components/documents/pdf-viewer.tsx", import.meta.url)),
  "utf8",
);

// The iframe element only (not the surrounding comments), so the assertions
// read the real attributes rather than prose.
function iframeTag(src: string): string {
  const start = src.indexOf("<iframe");
  const end = src.indexOf("/>", start);
  return src.slice(start, end + 2);
}

test("text iframe is sandboxed with no allow-* tokens", () => {
  // The text branch renders the only iframe in the modal.
  const iframe = iframeTag(modal);
  ok(iframe.includes('sandbox=""'), 'text iframe must set sandbox=""');
  ok(!/allow-same-origin/.test(iframe));
  ok(!/allow-scripts/.test(iframe));
});

test("PDF iframe is sandboxed to allow-scripts only", () => {
  const iframe = iframeTag(pdf);
  ok(/sandbox="allow-scripts"/.test(iframe), 'PDF iframe must set sandbox="allow-scripts"');
  ok(!/allow-same-origin/.test(iframe), "PDF iframe must not grant allow-same-origin");
});

test("the modal routes the viewer branch through viewerKind", () => {
  ok(modal.includes("viewerKind("), "modal must decide the branch via viewerKind");
  ok(modal.includes("@/lib/document-viewer-kind"));
});
