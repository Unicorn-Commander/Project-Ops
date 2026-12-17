import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// PO-FIRST-SEEN-BATCH-1: the documents empty state used to mention
// "S3-compatible storage with your team and clients" — an internal
// implementation detail. It must say what documents do and guide the first
// upload (the Upload document action) without storage internals.
// No network and no DOM: we read the source, like the other lib tests.

const page = readFileSync(
  fileURLToPath(new URL("../app/dashboard/documents/page.tsx", import.meta.url)),
  "utf8",
);

function emptyStateBlock(): string {
  const start = page.indexOf("filteredDocuments.length === 0 && (");
  ok(start !== -1, "expected the documents empty-state conditional");
  const end = page.indexOf("\n        )}", start);
  ok(end !== -1, "unterminated empty-state block");
  return page.slice(start, end);
}

const branch = emptyStateBlock();

test("the empty state says what documents do, without storage internals", () => {
  ok(
    branch.includes("Upload a file to attach it to a project."),
    "the empty state must explain that documents attach to a project; branch: " + branch,
  );
  ok(
    !branch.includes("S3"),
    "the empty state must not mention S3 or other storage internals",
  );
});

test("the empty state still guides the first upload", () => {
  ok(
    branch.includes("Upload document"),
    "the empty state must keep the Upload document action",
  );
});
