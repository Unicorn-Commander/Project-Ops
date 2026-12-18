import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { previewUrlForDocument } from "./document-preview-url.ts";
import { viewerKind } from "./document-viewer-kind.ts";

const BLOB = "blob:https://app.example.com/6f8b3c2e-0000-4000-8000-000000000001";

function mockBlobFetcher() {
  const calls: string[] = [];
  async function fetchBlobUrl(id: string) {
    calls.push(id);
    return BLOB;
  }
  return { calls, fetchBlobUrl };
}

const OFFICE_DOCS = [
  { fileName: "report.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
  { fileName: "legacy.doc", mimeType: "application/msword" },
  { fileName: "sheet.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
  { fileName: "budget.xls", mimeType: "application/vnd.ms-excel" },
  { fileName: "deck.pptx", mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation" },
  { fileName: "legacy.ppt", mimeType: "application/vnd.ms-powerpoint" },
  // DocumentsService.confirmUpload persists generic MIME metadata for PowerPoint.
  { fileName: "confirmed-deck.pptx", mimeType: "application/octet-stream" },
  { fileName: "confirmed-deck.PPT", mimeType: "application/octet-stream" },
  { fileName: "legacy.docx", mimeType: "application/octet-stream" },
  { fileName: "legacy.xlsm", mimeType: "" },
];

test("Office files offer Download without fetching a preview", async () => {
  for (const doc of OFFICE_DOCS) {
    const { calls, fetchBlobUrl } = mockBlobFetcher();
    assert.equal(viewerKind(doc.mimeType, doc.fileName), "office", doc.fileName);
    assert.equal(await previewUrlForDocument({ id: "doc-1", ...doc }, fetchBlobUrl), null, doc.fileName);
    assert.deepEqual(calls, [], doc.fileName);
  }
});

test("every non-Office inline view keeps the authenticated blob path", async () => {
  const others = [
    { fileName: "scan.pdf", mimeType: "application/pdf" },
    { fileName: "photo.png", mimeType: "image/png" },
    { fileName: "notes.md", mimeType: "text/markdown" },
    { fileName: "notes.txt", mimeType: "text/plain" },
  ];
  for (const doc of others) {
    const { calls, fetchBlobUrl } = mockBlobFetcher();
    const url = await previewUrlForDocument({ id: "doc-2", ...doc }, fetchBlobUrl);
    assert.equal(url, BLOB, `${doc.fileName} must keep the blob URL`);
    assert.deepEqual(calls, ["doc-2"], doc.fileName);
  }
});

test("CSV attachments show the plain Download fallback without requesting /view", async () => {
  for (const mimeType of ["text/csv", "application/octet-stream", "text/plain"]) {
    const doc = { id: "d1", fileName: "data.CSV", mimeType };
    const { calls, fetchBlobUrl } = mockBlobFetcher();
    assert.equal(viewerKind(doc.mimeType, doc.fileName), "csv");
    assert.equal(await previewUrlForDocument(doc, fetchBlobUrl), null);
    assert.deepEqual(calls, []);
  }
});

test("download-only file types open the fallback without fetching a preview", async () => {
  const { calls, fetchBlobUrl } = mockBlobFetcher();
  const doc = { id: "doc-1", fileName: "archive.zip", mimeType: "application/zip" };
  assert.equal(await previewUrlForDocument(doc, fetchBlobUrl), null);
  assert.deepEqual(calls, []);
});

// Wiring checks cover both entry points and the buttons in the viewer.
function source(path: string) {
  return readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
}

const page = source("../app/dashboard/documents/page.tsx");
const list = source("../components/documents/document-list.tsx");
const viewer = source("../components/documents/document-viewer-modal.tsx");
const transfer = source("./document-transfer.ts");

for (const [surface, component, item, selection] of [
  ["dashboard", page, "doc", "viewingDocument"],
  ["project", list, "document", "selectedDocument"],
]) {
  test(`${surface} download button uses the authenticated attachment route`, () => {
    assert.ok(component.includes(`onClick={() => handleDownload(${item})}`));
    assert.ok(component.includes(`await downloadDocument(${item}.id, ${item}.fileName)`));
    assert.match(transfer, /api\.get<Blob>\(`\/documents\/\$\{encodeURIComponent\(documentId\)\}\/download`, \{\s*responseType: 'blob'/);
    assert.match(transfer, /link\.download = fileName/);
    assert.match(transfer, /link\.click\(\)/);
  });

  test(`${surface} preview button opens the shared viewer on the authenticated inline route`, () => {
    const setter = `set${selection[0].toUpperCase()}${selection.slice(1)}`;
    assert.ok(component.includes(`onClick={() => ${setter}(${item})}`));
    assert.ok(component.includes(`document={${selection}}`));
    assert.match(viewer, /previewUrlForDocument\(document, documentViewUrl\)/);
    assert.match(transfer, /api\.get<Blob>\(`\/documents\/\$\{encodeURIComponent\(documentId\)\}\/view`, \{\s*responseType: 'blob'/);
    assert.match(transfer, /URL\.createObjectURL\(response\.data\)/);
  });

  test(`${surface} viewer download buttons use the same download handler as the list`, () => {
    assert.ok(component.includes(`onDownload={() => handleDownload(${selection})}`));
    assert.equal([...viewer.matchAll(/onClick=\{onDownload\}/g)].length, 2);
  });
}

test("Office and CSV use the same plain text fallback with the shared Download button", () => {
  assert.match(viewer, /const showPlainFallback = kind === 'office' \|\| kind === 'csv'/);
  assert.match(viewer, /showPlainFallback && \(\s*<p[^>]*>\s*Preview is not available for this file type\.\s*<\/p>\s*\)/);
  assert.match(viewer, /<Button[^>]*onClick=\{onDownload\}>\s*<Download[^>]*\/>\s*Download\s*<\/Button>/);
  assert.doesNotMatch(viewer, /OfficeViewer|NEXT_PUBLIC_DOCUMENT_PREVIEW_ORIGIN|officeapps\.live\.com|docs\.google\.com/);
  assert.doesNotMatch(source("./upload-service.ts"), /getDownloadUrl|download-url/);
});

test("the PDF iframe uses the blob from the authenticated view request", () => {
  assert.match(viewer, /fileUrl && kind === 'pdf' && <PDFViewer fileUrl=\{fileUrl\}/);
  assert.match(source("../components/documents/pdf-viewer.tsx"), /<iframe\s+src=\{fileUrl\}/);
});
