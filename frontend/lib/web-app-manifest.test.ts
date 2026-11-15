import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { webAppManifest } from "./web-app-manifest.ts";

test("manifest opens the app in its own window on the dashboard", () => {
  assert.equal(webAppManifest.display, "standalone");
  assert.equal(webAppManifest.start_url, "/dashboard");
  assert.equal(webAppManifest.scope, "/");
});

test("manifest has the two icon sizes browsers ask for, and the files exist", () => {
  const sizes = webAppManifest.icons.map((icon) => icon.sizes);
  assert.deepEqual(sizes, ["192x192", "512x512"]);
  for (const icon of webAppManifest.icons) {
    assert.ok(existsSync(join(process.cwd(), "public", icon.src)), `${icon.src} is missing`);
  }
});
