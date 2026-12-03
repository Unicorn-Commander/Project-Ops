import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * PO-157-G-2: the router transition tracing hook. Next.js loads
 * instrumentation-client.ts and calls the exported onRouterTransitionStart
 * on every route change; it must be wired to Sentry's capture fn so the
 * transition lands as a breadcrumb. Source-level check (the module imports
 * @sentry/nextjs, which needs a bundler to load).
 */
test("PO-157-G-2: onRouterTransitionStart is exported and bound to Sentry", () => {
  const source = readFileSync(new URL("../instrumentation-client.ts", import.meta.url), "utf8");
  ok(
    /export const onRouterTransitionStart = Sentry\.captureRouterTransitionStart;/.test(source),
    "instrumentation-client.ts must export onRouterTransitionStart = Sentry.captureRouterTransitionStart",
  );
});
