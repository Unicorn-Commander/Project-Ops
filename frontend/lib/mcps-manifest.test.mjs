import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const fixture = {
  name: "Example service",
  mcp_endpoint: "https://api.example.com/api/v1/mcp",
  auth: { mint_url: "https://example.com/dashboard/settings?tab=tokens" },
  tools: [],
};

function render(t, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mcps-manifest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "public/.well-known"), { recursive: true });
  const script = join(dir, "scripts/render-mcps-manifest.mjs");
  const manifest = join(dir, "public/.well-known/mcps.json");
  copyFileSync(new URL("../scripts/render-mcps-manifest.mjs", import.meta.url), script);
  writeFileSync(manifest, JSON.stringify(fixture));
  execFileSync(process.execPath, [script], { env });
  return JSON.parse(readFileSync(manifest, "utf8"));
}

for (const api of [
  "https://staging-api.example.com",
  "https://staging-api.example.com/",
  "https://staging-api.example.com/api/v1",
  " https://staging-api.example.com/api/v1/ ",
]) {
  test(`renderer advertises the full MCP URL for ${api.trim()}`, (t) => {
    const rendered = render(t, {
      NEXT_PUBLIC_API_URL: api,
      NEXT_PUBLIC_SITE_URL: "https://staging.example.com/",
    });
    assert.equal(rendered.mcp_endpoint, "https://staging-api.example.com/api/v1/mcp");
    assert.deepEqual(rendered, {
      ...fixture,
      mcp_endpoint: "https://staging-api.example.com/api/v1/mcp",
      auth: { mint_url: "https://staging.example.com/dashboard/settings?tab=tokens" },
    });
  });
}

test("renderer preserves the manifest when URL overrides are unset", (t) => {
  assert.deepEqual(render(t), fixture);
});

test("committed manifest advertises the full MCP route", () => {
  const manifest = JSON.parse(readFileSync(
    new URL("../public/.well-known/mcps.json", import.meta.url), "utf8",
  ));
  assert.ok(manifest.mcp_endpoint.endsWith("/api/v1/mcp"));
  assert.equal(new URL(manifest.mcp_endpoint).pathname, "/api/v1/mcp");
});
