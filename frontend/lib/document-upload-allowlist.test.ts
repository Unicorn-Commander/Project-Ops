import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  DOCUMENT_UPLOAD_ACCEPT,
  DOCUMENT_UPLOAD_LABEL,
  DOCUMENT_UPLOAD_MIME_TYPES,
} from "./document-upload-types.ts";

// PO-UPLOAD-ACCEPT-LIST-1: the picker's accept attribute, the label text and
// validateFile must all come from the ONE shared list, and that list must be
// a set of types the SERVER accepts (its check is the deny-list DANGEROUS_MIME
// / DANGEROUS_EXTENSIONS in backend/src/documents/document-keys.ts).

const here = dirname(fileURLToPath(import.meta.url));
const dropZone = readFileSync(join(here, "../components/file-upload/drop-zone.tsx"), "utf8");
const uploadService = readFileSync(join(here, "upload-service.ts"), "utf8");
const serverKeys = readFileSync(
  join(here, "../../backend/src/documents/document-keys.ts"),
  "utf8",
);

// F415-1: the set must stay EXACTLY the one validateFile admitted on main
// (its ALLOWED_TYPES). This PR aligns label and picker with what the uploader
// accepts; it neither widens nor narrows what users can upload.
test("the shared label names every type the uploader accepts", () => {
  assert.equal(DOCUMENT_UPLOAD_LABEL, "PDF, DOC, DOCX, XLS, XLSX, JPG, PNG, TXT, CSV");
});

test("the shared accept list is exactly the label's extensions", () => {
  assert.equal(
    DOCUMENT_UPLOAD_ACCEPT,
    ".pdf,.doc,.docx,.xls,.xlsx,.jpg,.jpeg,.png,.txt,.csv",
  );
});

test("the shared list still admits the mimes validateFile admitted on main", () => {
  for (const mime of [
    "application/pdf",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-excel",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "image/jpeg",
    "image/png",
    "text/plain",
    "text/csv",
  ]) {
    assert.ok(DOCUMENT_UPLOAD_MIME_TYPES.includes(mime), `dropped ${mime}`);
  }
});

test("the picker's accept attribute comes from the shared constant", () => {
  assert.match(dropZone, /accept=\{DOCUMENT_UPLOAD_ACCEPT\}/);
  assert.doesNotMatch(dropZone, /accept="|accept='/);
});

test("the picker's Supported label comes from the shared constant", () => {
  assert.match(dropZone, /Supported: \{DOCUMENT_UPLOAD_LABEL\}/);
  assert.doesNotMatch(dropZone, /Supported: PDF/);
});

test("validateFile checks the shared mime list and its error names every type", () => {
  assert.match(uploadService, /DOCUMENT_UPLOAD_MIME_TYPES\.includes\(file\.type\)/);
  assert.doesNotMatch(uploadService, /const ALLOWED_TYPES = \[/);
  assert.match(uploadService, /Please upload \$\{DOCUMENT_UPLOAD_LABEL\} files\./);
});

test("every advertised type is one the server accepts today", () => {
  const mime = serverKeys.match(/const DANGEROUS_MIME = new Set\(\[([^\]]*)\]\)/);
  const ext = serverKeys.match(/const DANGEROUS_EXTENSIONS = new Set\(\[([^\]]*)\]\)/);
  assert.ok(mime, "DANGEROUS_MIME set literal must exist in document-keys.ts");
  assert.ok(ext, "DANGEROUS_EXTENSIONS set literal must exist in document-keys.ts");
  const parse = (body: string) =>
    [...body.matchAll(/'([^']+)'/g)].map((m) => m[1].toLowerCase());
  const dangerousMimes = parse(mime![1]);
  const dangerousExts = parse(ext![1]);
  for (const t of DOCUMENT_UPLOAD_MIME_TYPES) {
    assert.ok(!dangerousMimes.includes(t), `server refuses ${t}`);
  }
  for (const e of DOCUMENT_UPLOAD_ACCEPT.split(",")) {
    assert.ok(!dangerousExts.includes(e.slice(1)), `server refuses ${e}`);
  }
});
