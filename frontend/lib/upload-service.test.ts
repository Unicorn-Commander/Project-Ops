import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// upload-service.ts is a browser module (it imports ./api, which touches
// localStorage); the node:test runtime cannot load it without a DOM. The
// storage-off contract is therefore verified against the source: the stable
// code + plain sentence are defined, and every refusal path funnels through
// the shared helper (PO-SEAT-3).
const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, "upload-service.ts"), "utf8");

const CODE = "OBJECT_STORAGE_NOT_CONFIGURED";

test("the storage-off stable code is exported", () => {
  assert.match(src, new RegExp(`STORAGE_OFF_CODE = '${CODE}'`));
});

test("the plain sentence is defined and non-trivial", () => {
  const m = src.match(/STORAGE_OFF_MESSAGE =\s*\n?\s*'([^']+)'/);
  assert.ok(m, "STORAGE_OFF_MESSAGE must be a plain string literal");
  assert.match(m![1], /not configured/i);
  assert.ok(m![1].length > 20);
});

test("the helper keys on 503 + the stable code", () => {
  assert.match(src, /status === 503 && code === STORAGE_OFF_CODE/);
});

test("upload storage refusals funnel through the helper", () => {
  assert.match(src, /catch \(error\) \{[^}]*const storageOff = storageOffError\(error\);\s*if \(storageOff\) throw storageOff;/);
});

test("the shared upload modal sends a multipart file and optional project through the API", () => {
  const modal = readFileSync(join(here, "../components/modals/upload-documents-modal.tsx"), "utf8");
  assert.match(modal, /await uploadFile\(fileItem\.file, projectId,/);
  assert.match(src, /formData\.append\('file', file\)/);
  assert.match(src, /if \(projectId\) \{\s*formData\.append\('projectId', projectId\)/);
  assert.match(src, /api\.post<DocumentResponse>\('\/documents\/upload', formData/);
  assert.doesNotMatch(src, /generate-upload-url|confirm-upload|uploadToMinIO/);
});

test("the dashboard and project list both open the shared upload modal", () => {
  const dashboard = readFileSync(join(here, "../app/dashboard/documents/page.tsx"), "utf8");
  const project = readFileSync(join(here, "../components/documents/document-list.tsx"), "utf8");
  assert.match(dashboard, /onClick=\{handleUploadClick\}/);
  assert.match(dashboard, /<UploadDocumentsModal\s+isOpen=\{uploadModalOpen\}/);
  assert.match(project, /onClick=\{\(\) => setUploadModalOpen\(true\)\}/);
  const projectModal = project.split("<UploadDocumentsModal")[1]?.split("/>")[0] ?? "";
  assert.match(projectModal, /isOpen=\{uploadModalOpen\}/);
  assert.match(projectModal, /projectId=\{projectId\}/);
});

test("both places in the upload dialog use the validator's limit", () => {
  const modal = readFileSync(join(here, "../components/modals/upload-documents-modal.tsx"), "utf8");
  const dropZone = readFileSync(join(here, "../components/file-upload/drop-zone.tsx"), "utf8");
  assert.match(src, /DOCUMENT_UPLOAD_LIMIT_MB = 100\b/);
  assert.match(src, /DOCUMENT_UPLOAD_LIMIT_LABEL = `\$\{DOCUMENT_UPLOAD_LIMIT_MB\} MB`/);
  assert.match(src, /file\.size > DOCUMENT_UPLOAD_LIMIT_MB \* MEBIBYTE/);
  assert.match(dropZone, /Maximum size: \{DOCUMENT_UPLOAD_LIMIT_LABEL\} per file/);
  assert.match(modal, /Maximum \{DOCUMENT_UPLOAD_LIMIT_LABEL\} per file/);
});
