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

// Module state is shared across tests in this file, so each lock test starts
// and ends from a cleared store.
test("a lock with no workspace id is never recorded", async () => {
  const { notifyWorkspaceLocked, clearWorkspaceLock, getWorkspaceLock } =
    await import("./workspace-lock.ts");
  clearWorkspaceLock();
  notifyWorkspaceLocked({ code: "workspace_suspended", workspaceId: null });
  equal(getWorkspaceLock(), null);
});

test("a lock applies only to the workspace it names", async () => {
  const { lockAppliesToWorkspace } = await import("./workspace-lock.ts");
  const lock = { code: "workspace_suspended" as const, workspaceId: "ws-x" };
  equal(lockAppliesToWorkspace(lock, "ws-x"), true);
  equal(lockAppliesToWorkspace(lock, "ws-b"), false);
  equal(lockAppliesToWorkspace(lock, null), false);
  equal(lockAppliesToWorkspace(null, "ws-x"), false);
  equal(lockAppliesToWorkspace({ ...lock, workspaceId: null }, "ws-x"), false);
});

test("login sequence: a default-membership lock never sticks on another active workspace", async () => {
  // The user's default membership (ws-x) is suspended and their other
  // workspace (ws-b) is active. The refused request carried no workspace id
  // (the header was not yet set), so no lock is recorded, and the profile then
  // resolves the active workspace to ws-b.
  const { notifyWorkspaceLocked, clearWorkspaceLock, getWorkspaceLock, lockAppliesToWorkspace, reconcileWorkspaceLock } =
    await import("./workspace-lock.ts");
  clearWorkspaceLock();
  notifyWorkspaceLocked({ code: "workspace_suspended", workspaceId: null });
  const active = "ws-b";
  equal(lockAppliesToWorkspace(getWorkspaceLock(), active), false);
  equal(reconcileWorkspaceLock(getWorkspaceLock(), active), null);
});

test("a recorded lock for a workspace that is no longer active is dropped on reconcile", async () => {
  const { reconcileWorkspaceLock } = await import("./workspace-lock.ts");
  const stale = { code: "workspace_suspended" as const, workspaceId: "ws-x" };
  equal(reconcileWorkspaceLock(stale, "ws-b"), null);
  equal(reconcileWorkspaceLock(stale, "ws-x"), stale);
  equal(reconcileWorkspaceLock(stale, null), null);
});
