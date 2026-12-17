import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { previewUrlForDocument } from "./document-preview-url.ts";

// PO-OFFICE-PREVIEW-1: the external Office/Google viewer fetches the file
// itself, so an Office preview must receive the short-lived presigned https
// URL from GET /documents/:id/download-url, never a blob: URL the remote
// viewer cannot reach. The fetchers are mocked here (the real ones live in
// upload-service.ts / page.tsx and need a DOM).
const PRESIGNED = "https://storage.example.com/documents/doc-1?X-Amz-Signature=abc";
const BLOB = "blob:https://app.example.com/6f8b3c2e-0000-4000-8000-000000000001";

function mockedFetchers() {
  const calls: string[] = [];
  return {
    calls,
    fetchers: {
      presignedUrl: async (id: string) => {
        calls.push(`presigned:${id}`);
        return PRESIGNED;
      },
      blobUrl: async (id: string) => {
        calls.push(`blob:${id}`);
        return BLOB;
      },
    },
  };
}

const OFFICE_DOCS = [
  { fileName: "report.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
  { fileName: "legacy.doc", mimeType: "application/msword" },
  { fileName: "sheet.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
  { fileName: "budget.xls", mimeType: "application/vnd.ms-excel" },
  { fileName: "deck.pptx", mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation" },
];

test("an Office document preview gets the presigned https URL, never a blob: URL", async () => {
  for (const doc of OFFICE_DOCS) {
    const { calls, fetchers } = mockedFetchers();
    const url = await previewUrlForDocument({ id: "doc-1", ...doc }, fetchers);
    assert.equal(url, PRESIGNED, `${doc.fileName} must get the presigned URL`);
    assert.ok(!url.startsWith("blob:"), `${doc.fileName} must never get a blob: URL`);
    assert.deepEqual(calls, ["presigned:doc-1"], `${doc.fileName} must not touch the blob path`);
  }
});

test("every non-Office inline view keeps the authenticated blob path", async () => {
  const others = [
    { fileName: "scan.pdf", mimeType: "application/pdf" },
    { fileName: "photo.png", mimeType: "image/png" },
    { fileName: "notes.md", mimeType: "text/markdown" },
    { fileName: "data.csv", mimeType: "text/csv" },
    { fileName: "archive.zip", mimeType: "application/zip" },
  ];
  for (const doc of others) {
    const { calls, fetchers } = mockedFetchers();
    const url = await previewUrlForDocument({ id: "doc-2", ...doc }, fetchers);
    assert.equal(url, BLOB, `${doc.fileName} must keep the blob URL`);
    assert.deepEqual(calls, ["blob:doc-2"], `${doc.fileName} must not request a presigned URL`);
  }
});

// Wiring checks cover both entry points and the buttons in the viewer.
function source(path: string) {
  return readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
}

const page = source("../app/dashboard/documents/page.tsx");
const list = source("../components/documents/document-list.tsx");
const viewer = source("../components/documents/document-viewer-modal.tsx");
const officeViewer = source("../components/documents/office-viewer.tsx");
const transfer = source("./document-transfer.ts");
const uploadService = readFileSync(
  fileURLToPath(new URL("./upload-service.ts", import.meta.url)),
  "utf8",
);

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
    assert.match(viewer, /blobUrl: documentViewUrl/);
    assert.match(transfer, /api\.get<Blob>\(`\/documents\/\$\{encodeURIComponent\(documentId\)\}\/view`, \{\s*responseType: 'blob'/);
    assert.match(transfer, /URL\.createObjectURL\(response\.data\)/);
  });

  test(`${surface} viewer download buttons use the same download handler as the list`, () => {
    assert.ok(component.includes(`onDownload={() => handleDownload(${selection})}`));
    assert.equal([...viewer.matchAll(/onClick=\{onDownload\}/g)].length, 2);
    assert.match(viewer, /<OfficeViewer[^>]*onDownload=\{onDownload\}/);
    assert.match(officeViewer, /onClick=\{onDownload\}/);
  });
}

test("getDownloadUrl reads the url field the route returns", () => {
  assert.match(uploadService, /api\.get<\{ url: string \}>\(`\/documents\/\$\{documentId\}\/download-url`\)/);
  assert.match(uploadService, /return response\.data\.url;/);
  assert.doesNotMatch(uploadService, /downloadUrl/);
});
