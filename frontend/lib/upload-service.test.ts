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

test("every refusal path funnels through the helper", () => {
  const funnels = [...src.matchAll(/storageOffError\(error\);/g)];
  // getUploadUrl, uploadToMinIO, confirmUpload, getDownloadUrl, uploadFile
  assert.equal(funnels.length, 5);
});
