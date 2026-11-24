import { equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { imagesConfig } from "./images-config.ts";

const IP = /^(\d{1,3}(\.\d{1,3}){3}|\[.*\]|.*:.*)$/;

test("remotePatterns has no wildcard, IP literal or localhost host", () => {
  for (const p of imagesConfig.remotePatterns) {
    equal(p.protocol, "https");
    ok(!p.hostname.includes("*"), `wildcard host ${p.hostname}`);
    ok(!IP.test(p.hostname), `IP literal host ${p.hostname}`);
    ok(!/^localhost$/i.test(p.hostname), "localhost host");
    ok(p.hostname.includes("."), `internal single-label host ${p.hostname}`);
  }
});

test("next.config.ts uses imagesConfig and has no inline remotePatterns", () => {
  const src = readFileSync(new URL("../next.config.ts", import.meta.url), "utf8");
  ok(/images:\s*imagesConfig/.test(src));
  ok(!/remotePatterns/.test(src));
  ok(!/hostname:\s*['"]\*/.test(src));
});
