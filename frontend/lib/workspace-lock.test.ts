import { equal, deepEqual } from "node:assert/strict";
import { test } from "node:test";

import {
  workspaceLockCodeOf,
  workspaceLockNotice,
} from "./workspace-lock.ts";

// The backend answers a suspended or archived workspace with a 403 problem
// document carrying a top-level `code`. These are axios-shaped errors, so no
// network is touched.
const lockError = (code: unknown, status = 403) => ({
  response: {
    status,
    data: {
      type: "https://example.com/problems/workspace-suspended",
      title: "Workspace is suspended",
      status: 403,
      code,
      workspace_id: "ws-1",
      workspace_status: "suspended",
    },
  },
});

test("reads the workspace_suspended code from a 403 problem document", () => {
  equal(workspaceLockCodeOf(lockError("workspace_suspended")), "workspace_suspended");
});

test("reads the workspace_archived code from a 403 problem document", () => {
  equal(workspaceLockCodeOf(lockError("workspace_archived")), "workspace_archived");
});

test("ignores a 403 that carries no known lock code (ordinary membership refusal)", () => {
  equal(workspaceLockCodeOf(lockError(undefined)), null);
  equal(workspaceLockCodeOf(lockError("something_else")), null);
});

test("ignores a lock code on a non-403 response", () => {
  equal(workspaceLockCodeOf(lockError("workspace_suspended", 500)), null);
});

test("ignores non-HTTP errors", () => {
  equal(workspaceLockCodeOf(new Error("network down")), null);
  equal(workspaceLockCodeOf(undefined), null);
  equal(workspaceLockCodeOf("workspace_suspended"), null);
});

test("suspended notice names the owner and support, with the agreed wording", () => {
  deepEqual(workspaceLockNotice("workspace_suspended"), {
    title: "Workspace suspended",
    message:
      "This workspace is suspended. Contact your workspace owner or support@unicorncommander.ai.",
  });
});

test("archived notice says the workspace has been closed", () => {
  deepEqual(workspaceLockNotice("workspace_archived"), {
    title: "Workspace closed",
    message: "This workspace has been closed.",
  });
});

test("recording a lock notifies subscribers and clearing it notifies again", async () => {
  const { notifyWorkspaceLocked, clearWorkspaceLock, getWorkspaceLock, subscribeWorkspaceLock } =
    await import("./workspace-lock.ts");
  let calls = 0;
  const unsubscribe = subscribeWorkspaceLock(() => {
    calls += 1;
  });
  clearWorkspaceLock();
  equal(getWorkspaceLock(), null);
  notifyWorkspaceLocked({ code: "workspace_suspended", workspaceId: "ws-1" });
  deepEqual(getWorkspaceLock(), { code: "workspace_suspended", workspaceId: "ws-1" });
  clearWorkspaceLock();
  equal(getWorkspaceLock(), null);
  // One notify for the recorded lock and one for the clear; a clear while
  // nothing is recorded is a no-op and does not notify.
  equal(calls, 2);
  unsubscribe();
});
