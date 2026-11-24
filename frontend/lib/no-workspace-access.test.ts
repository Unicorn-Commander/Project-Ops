import { deepEqual, equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  NO_WORKSPACE_ACCESS_CODE,
  NO_WORKSPACE_ACCESS_NOTICE,
  clearNoWorkspaceAccess,
  getNoWorkspaceAccess,
  isNoWorkspaceAccess,
  opsCenterPlanHref,
  setNoWorkspaceAccess,
  subscribeNoWorkspaceAccess,
} from "./no-workspace-access.ts";

// The backend answers a no-workspace refusal with a 403 whose body carries the
// stable `error` value. These are axios-shaped errors, so no network is touched.
const refusalError = (body: Record<string, unknown>, status = 403) => ({
  response: { status, data: body },
});

test("the stable body code is no_workspace_access", () => {
  equal(NO_WORKSPACE_ACCESS_CODE, "no_workspace_access");
});

test("the full-page state has the agreed title and message", () => {
  deepEqual(NO_WORKSPACE_ACCESS_NOTICE, {
    title: "No workspace yet",
    message:
      "Your account is signed in, but it is not part of a Project-Ops workspace yet. Ask your workspace owner for an invite, or check your plan in Ops-Center.",
  });
});

test("reads the no_workspace_access code from a 403 body", () => {
  ok(isNoWorkspaceAccess(refusalError({ error: "no_workspace_access" })));
});

test("also reads the code from a 403 body that puts it in `code`", () => {
  ok(isNoWorkspaceAccess(refusalError({ code: "no_workspace_access" })));
});

test("ignores a 403 that carries a different refusal code", () => {
  equal(isNoWorkspaceAccess(refusalError({ error: "forbidden" })), false);
  equal(isNoWorkspaceAccess(refusalError({ error: "workspace_suspended" })), false);
  equal(isNoWorkspaceAccess(refusalError({ code: "workspace_archived" })), false);
});

test("ignores a no_workspace_access body on a non-403 response", () => {
  equal(isNoWorkspaceAccess(refusalError({ error: "no_workspace_access" }, 500)), false);
});

test("ignores non-HTTP and malformed errors", () => {
  equal(isNoWorkspaceAccess(new Error("network down")), false);
  equal(isNoWorkspaceAccess(undefined), false);
  equal(isNoWorkspaceAccess("no_workspace_access"), false);
  equal(isNoWorkspaceAccess({ response: { status: 403, data: "no_workspace_access" } }), false);
});

test("an unset Ops-Center origin yields no link (no host is hardcoded)", () => {
  equal(opsCenterPlanHref(undefined), null);
  equal(opsCenterPlanHref(""), null);
  equal(opsCenterPlanHref("   "), null);
});

test("a configured Ops-Center origin yields the /pricing path on that origin", () => {
  equal(
    opsCenterPlanHref("https://ops-center.example.com"),
    "https://ops-center.example.com/pricing",
  );
});

test("a configured origin with a path, query or hash keeps only the origin", () => {
  equal(
    opsCenterPlanHref("https://ops-center.example.com/some/path?x=1#frag"),
    "https://ops-center.example.com/pricing",
  );
});

// /pricing (not /plans) is the Ops-Center page that actually answers: the
// live site 404s /plans and 200s /pricing, so the no-workspace link must use
// the path that resolves.
test("the plan link uses /pricing, the path the live site answers, not /plans", () => {
  equal(
    opsCenterPlanHref("https://unicorncommander.ai"),
    "https://unicorncommander.ai/pricing",
  );
  ok(!opsCenterPlanHref("https://unicorncommander.ai")?.includes("/plans"));
});

test("an invalid or non-http(s) origin yields no link", () => {
  equal(opsCenterPlanHref("not a url"), null);
  equal(opsCenterPlanHref("javascript:alert(1)"), null);
  equal(opsCenterPlanHref("ftp://ops.example.com"), null);
  equal(opsCenterPlanHref("https://"), null);
});

// Module state is shared across tests in this file, so each flag test starts
// and ends from a cleared store.
test("the flag is set by setNoWorkspaceAccess and cleared by clearNoWorkspaceAccess", async () => {
  clearNoWorkspaceAccess();
  equal(getNoWorkspaceAccess(), false);
  setNoWorkspaceAccess();
  equal(getNoWorkspaceAccess(), true);
  // A second set is a no-op and does not notify again.
  let notifications = 0;
  const unsubscribe = subscribeNoWorkspaceAccess(() => {
    notifications += 1;
  });
  setNoWorkspaceAccess();
  equal(notifications, 0);
  clearNoWorkspaceAccess();
  equal(notifications, 1);
  equal(getNoWorkspaceAccess(), false);
  // A clear while nothing is set is a no-op.
  clearNoWorkspaceAccess();
  equal(notifications, 1);
  unsubscribe();
});

// The component is a thin presentation over the lib, so the tests assert the
// copy and the sign-out / plan-link behavior by reading the source. No network
// is touched and no React renderer is needed.
const componentSource = readFileSync(
  fileURLToPath(new URL("../components/no-workspace-access.tsx", import.meta.url)),
  "utf8",
);
const componentText = componentSource.replace(/<[^>]+>/g, "").replace(/\{" "\}/g, " ").replace(/\s+/g, " ");

test("the component renders the agreed title and message from the shared notice", () => {
  // The copy lives in lib/no-workspace-access.ts (asserted verbatim above); the
  // component must render it from that single source, not retype it. The tag
  // regex strips the JSX, so check the raw source for the exact references.
  ok(componentSource.includes("NO_WORKSPACE_ACCESS_NOTICE.title"));
  ok(componentSource.includes("NO_WORKSPACE_ACCESS_NOTICE.message"));
});

test("the component provides a Sign out button", () => {
  ok(componentText.includes("Sign out"));
  ok(componentSource.includes("handleSignOut"));
  ok(componentSource.includes("clearNoWorkspaceAccess()"));
  ok(componentSource.includes("loginRedirectHref(pathname)"));
});

test("the component only renders the Ops-Center plan link when an origin is configured", () => {
  ok(componentSource.includes("opsCenterPlanHref("));
  ok(componentSource.includes("process.env.NEXT_PUBLIC_OPS_CENTER_URL"));
  // The link is conditional on a non-null href, so an unset origin emits nothing.
  ok(componentSource.includes("{planHref &&"));
});

// The dashboard layout must swap to the no-access state when the flag is set
// and there are no workspaces, and must NOT swap for a member (workspaces > 0).
const layoutSource = readFileSync(
  fileURLToPath(new URL("../components/dashboard-layout.tsx", import.meta.url)),
  "utf8",
);
const layoutText = layoutSource.replace(/<[^>]+>/g, "").replace(/\{" "\}/g, " ").replace(/\s+/g, " ");

test("the dashboard layout renders NoWorkspaceAccess when the flag is set and there are no workspaces", () => {
  // The JSX element name is stripped by the tag regex, so check the raw source
  // for the element and the tag-stripped source for the gate condition.
  ok(layoutText.includes("getNoWorkspaceAccess() && workspaces.length === 0"));
  ok(layoutSource.includes("<NoWorkspaceAccess />"));
});

test("the dashboard layout still renders the dashboard for a member (workspaces > 0)", () => {
  // The no-access branch is gated on workspaces.length === 0, so a member with
  // one or more workspaces never enters it and falls through to children.
  ok(layoutText.includes("workspaces.length === 0"));
  ok(layoutText.includes("{children}"));
  // The lock branch still takes precedence over the no-access branch, so a
  // member whose single workspace is suspended keeps the lock notice.
  const lockIdx = layoutText.indexOf("workspaceLock ?");
  const noAccessIdx = layoutText.indexOf("getNoWorkspaceAccess()");
  ok(lockIdx !== -1 && noAccessIdx !== -1);
  ok(lockIdx < noAccessIdx);
});
