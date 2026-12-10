import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const LIB_DIR = dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOT = join(LIB_DIR, "..");
const PATTERN_FILE = join(LIB_DIR, "retired-pricing.json");
const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".vue",
  ".json",
  ".html",
  ".md",
  ".jinja",
  ".j2",
  ".txt",
]);
const SKIP_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  "build",
  ".next",
  "coverage",
  "test",
  "tests",
  "__tests__",
]);
const BUNDLE_DIRECTORY_NAMES = ["dist", "build"];

function loadPatterns() {
  const entries = JSON.parse(readFileSync(PATTERN_FILE, "utf8"));
  assert.ok(
    Array.isArray(entries) && entries.length > 0,
    "retired-pricing.json must hold a non-empty list of patterns",
  );
  return entries.map((entry) => {
    assert.equal(typeof entry.pattern, "string", "every entry needs a pattern");
    assert.equal(typeof entry.why, "string", "every entry needs a why");
    return new RegExp(entry.pattern);
  });
}

function collectFiles(rootDir) {
  const files = [];
  const pending = [rootDir];
  while (pending.length > 0) {
    const dir = pending.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const entryPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRECTORIES.has(entry.name)) {
          pending.push(entryPath);
        }
      } else if (entry.isFile() && SOURCE_EXTENSIONS.has(extname(entry.name))) {
        files.push(entryPath);
      }
    }
  }
  return files;
}

function scanFiles(files, patterns) {
  const hits = [];
  let scanned = 0;
  for (const filePath of files) {
    if (filePath === PATTERN_FILE) {
      continue;
    }
    scanned += 1;
    const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      for (const regex of patterns) {
        const match = line.match(regex);
        if (match !== null) {
          hits.push(`${relative(FRONTEND_ROOT, filePath)}:${index + 1}: ${match[0]}`);
        }
      }
    });
  }
  return { scanned, hits };
}

function failWithHits(hits, scope) {
  assert.fail(
    `retired price or plan name found in ${scope}:\n${hits.join("\n")}`,
  );
}

test("no retired price or plan name in customer-facing source text", () => {
  const patterns = loadPatterns();
  const { scanned, hits } = scanFiles(collectFiles(FRONTEND_ROOT), patterns);
  console.log(`retired-pricing: scanned ${scanned} customer-facing source files under frontend/`);
  if (hits.length > 0) {
    failWithHits(hits, "customer-facing source text");
  }
});

test("no retired price or plan name in built bundles", (t) => {
  const bundleDirs = BUNDLE_DIRECTORY_NAMES
    .map((name) => join(FRONTEND_ROOT, name))
    .filter((dir) => existsSync(dir));
  if (bundleDirs.length === 0) {
    t.skip("no dist/ or build/ bundle directory under frontend/; nothing built to scan");
    return;
  }
  const patterns = loadPatterns();
  const hits = [];
  let scanned = 0;
  for (const dir of bundleDirs) {
    const result = scanFiles(collectFiles(dir), patterns);
    scanned += result.scanned;
    hits.push(...result.hits);
  }
  console.log(`retired-pricing: scanned ${scanned} files in built bundle directories`);
  if (hits.length > 0) {
    failWithHits(hits, "built bundle directories");
  }
});