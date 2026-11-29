import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// PO-HTML-1: the text iframe that renders an uploaded file must be sandboxed
// with no allow-* tokens (never allow-same-origin, which would let the frame
// reach the app's cookies). The PDF iframe is NOT sandboxed: Chrome will not
// render its built-in PDF viewer inside a sandboxed frame, and a PDF served as
// application/pdf with nosniff (#147) runs no page script in our origin.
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

test("PDF iframe has no sandbox attribute", () => {
  const iframe = iframeTag(pdf);
  ok(!/sandbox=/.test(iframe), "PDF iframe must NOT set a sandbox attribute");
});

test("the modal routes the viewer branch through viewerKind", () => {
  ok(modal.includes("viewerKind("), "modal must decide the branch via viewerKind");
  ok(modal.includes("@/lib/document-viewer-kind"));
});
