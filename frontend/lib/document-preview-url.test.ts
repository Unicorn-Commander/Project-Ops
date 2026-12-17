import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { previewUrlForDocument } from "./document-preview-url.ts";

const PUBLIC_STORAGE = "https://storage.example.com";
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

test("Office previews use the signed HTTPS URL on the configured storage origin", async () => {
  for (const doc of OFFICE_DOCS) {
    const { calls, fetchers } = mockedFetchers();
    const url = await previewUrlForDocument({ id: "doc-1", ...doc }, fetchers, PUBLIC_STORAGE);
    assert.equal(url, PRESIGNED, `${doc.fileName} must get the presigned URL`);
    assert.deepEqual(calls, ["presigned:doc-1"], `${doc.fileName} must not touch the blob path`);
  }
});

test("every non-Office inline view keeps the authenticated blob path", async () => {
  const others = [
    { fileName: "scan.pdf", mimeType: "application/pdf" },
    { fileName: "photo.png", mimeType: "image/png" },
    { fileName: "notes.md", mimeType: "text/markdown" },
    { fileName: "data.csv", mimeType: "text/csv" },
  ];
  for (const doc of others) {
    const { calls, fetchers } = mockedFetchers();
    const url = await previewUrlForDocument({ id: "doc-2", ...doc }, fetchers);
    assert.equal(url, BLOB, `${doc.fileName} must keep the blob URL`);
    assert.deepEqual(calls, ["blob:doc-2"], `${doc.fileName} must not request a presigned URL`);
  }
});

test("Office files fall back to Download without fetching bytes or a URL when the public origin is unset", async () => {
  for (const doc of OFFICE_DOCS) {
    const { calls, fetchers } = mockedFetchers();
    assert.equal(await previewUrlForDocument({ id: "doc-1", ...doc }, fetchers), null);
    assert.deepEqual(calls, []);
  }
});

test("Office files fall back to Download when the signer fails or returns a URL on another origin", async () => {
  const doc = { id: "doc-1", ...OFFICE_DOCS[0] };
  const { calls, fetchers } = mockedFetchers();
  assert.equal(await previewUrlForDocument(doc, fetchers, "https://other.example.com"), null);
  assert.deepEqual(calls, ["presigned:doc-1"]);
  assert.equal(await previewUrlForDocument(doc, {
    ...fetchers,
    presignedUrl: async () => { throw new Error("Storage unavailable"); },
  }, PUBLIC_STORAGE), null);
});

test("download-only file types open the fallback without fetching a preview", async () => {
  const { calls, fetchers } = mockedFetchers();
  const doc = { id: "doc-1", fileName: "archive.zip", mimeType: "application/zip" };
  assert.equal(await previewUrlForDocument(doc, fetchers), null);
  assert.deepEqual(calls, []);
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


test("the Office iframe is mounted only with a preview URL and the fallback keeps Download", () => {
  assert.match(viewer, /process\.env\.NEXT_PUBLIC_DOCUMENT_PREVIEW_ORIGIN/);
  assert.match(viewer, /\{fileUrl && kind === 'office' && \(/);
  assert.match(viewer, /\{fileUrl === null && \([\s\S]*?<Button onClick=\{onDownload\}>/);
});
