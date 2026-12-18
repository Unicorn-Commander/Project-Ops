import { equal } from "node:assert/strict";
import { test } from "node:test";
import { viewerKind } from "./document-viewer-kind.ts";

// PO-HTML-1: the document viewer must never render a script-capable upload
// (text/html, xhtml, svg) inline — same-site storage would let it read the
// app's cookies. Those route to the download card (no iframe).
test("script-capable types are never shown inline", () => {
  equal(viewerKind("text/html", "page.html"), "download");
  equal(viewerKind("application/xhtml+xml", "page.xhtml"), "download");
  equal(viewerKind("image/svg+xml", "logo.svg"), "download");
  equal(viewerKind("Text/HTML; charset=utf-8", "deck.pptx"), "download");
});

test("a text/html upload resolves to the download card, not an iframe", () => {
  equal(viewerKind("text/html", "report.html"), "download");
});

test("safe types keep their viewer branch", () => {
  equal(viewerKind("application/pdf", "doc.pdf"), "pdf");
  equal(viewerKind("image/png", "shot.png"), "image");
  equal(viewerKind("image/jpeg", "shot.jpg"), "image");
  equal(viewerKind("text/plain", "notes.txt"), "text");
  equal(viewerKind("application/json", "data.json"), "download");
  equal(
    viewerKind("application/vnd.openxmlformats-officedocument.wordprocessingml.document", "d.docx"),
    "office",
  );
});

test("markdown is detected by mime or extension", () => {
  equal(viewerKind("text/markdown", "readme.md"), "markdown");
  equal(viewerKind("", "notes.markdown"), "markdown");
});

test("unknown types fall through to the download card", () => {
  equal(viewerKind("application/octet-stream", "blob.bin"), "download");
  equal(viewerKind("", ""), "download");
});
