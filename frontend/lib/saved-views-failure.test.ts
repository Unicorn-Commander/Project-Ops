import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import path from "node:path";

/**
 * R4 (PO-ROUTES-1): saved-view save/rename/share/delete were the app's only
 * user-triggered silent writes (null/false returns, the save dialog stayed
 * open with no message, the optimistic delete quietly reverted by the next
 * sync). The toolbar must now toast a plain sentence on every failed write and
 * roll the optimistic change back immediately. saved-views.ts keeps its return
 * contracts (null / false); the handling lives in the toolbar + dialog.
 *
 * Both tests are source-assertions over the real files (the repo has no DOM
 * runner and Node cannot stub ESM named bindings without rewriting the
 * source): test 1 pins the toolbar/dialog wiring for each of the four
 * actions, test 2 pins the store's null/false/never-throw contract the
 * toolbar relies on. No network, no DOM.
 */

const here = path.dirname(fileURLToPath(import.meta.url));

const read = (rel: string) => readFileSync(path.join(here, rel), "utf8");

// ---------------------------------------------------------------------------
// 1. The toolbar + dialog wiring: every one of the four actions must turn a
//    null/false return into a toast and (for the optimistic ones) an immediate
//    rollback, and the dialog must surface the failure line.
// ---------------------------------------------------------------------------

test("R4: the toolbar toasts + rolls back on every failed saved-view write", () => {
  const toolbar = read("../components/ui/list-toolbar.tsx");
  const dialog = read("../components/ui/save-view-dialog.tsx");

  // Save (create): null return -> toast + dialog stays open with a message.
  ok(toolbar.includes('title: "Could not save the view"'));
  ok(toolbar.includes('setDialogMessage("Could not save the view")'));
  ok(toolbar.includes("return Boolean(created)"), "create returns falsy so the dialog stays open");

  // Rename: null return -> row rolled back to the pre-change view + toast.
  ok(toolbar.includes("const before = view;"), "rename snapshots the row before the optimistic patch");
  ok(
    /prev\.map\(\(v\) => \(v\.id === view\.id \? before : v\)\)/.test(toolbar),
    "rename rolls the row back on null",
  );

  // Share/unshare: false return -> row rolled back + toast.
  ok(toolbar.includes('title: "Could not update the view"'));
  ok(
    /const updated = await updateUserView\(views\.scope, view\.id, \{ shared: nextShared \}, uid\)/.test(toolbar),
    "share checks the return value",
  );

  // Delete: false return -> the list is restored from the snapshot + toast.
  ok(toolbar.includes('title: "Could not delete the view"'));
  ok(toolbar.includes("const before = allViews;"), "delete snapshots the list before the optimistic drop");
  ok(
    /setAllViews\(before\)/.test(toolbar),
    "delete restores the prior list on false",
  );

  // The dialog renders the parent-owned failure line while it stays open.
  ok(dialog.includes("message?: string | null"));
  ok(dialog.includes('role="alert"'), "the failure line is announced to ATs");
  ok(dialog.includes("{message && ("), "the dialog shows the message");
  ok(toolbar.includes("message={dialogMessage}"), "the toolbar feeds the dialog its failure line");
});

// ---------------------------------------------------------------------------
// 2. The store contract the toolbar relies on is unchanged: createUserView
//    resolves null on a failed POST, updateUserView null on a failed PATCH,
//    deleteUserView false on a failed DELETE — and the store never throws, so
//    the toolbar's `if (created)` / `if (updated)` / `if (deleted)` branches
//    are the only place a miss can be surfaced (test 1 pins that handling).
// ---------------------------------------------------------------------------

const storeSrc = read("../lib/saved-views.ts");

test("R4: the store keeps its null/false return contracts on a failed write", () => {
  // createUserView: try { ... return view; } catch { return null; }
  const createBlock = storeSrc.slice(
    storeSrc.indexOf("export async function createUserView"),
    storeSrc.indexOf("export async function updateUserView"),
  );
  ok(
    /catch\s*\{\s*return null;\s*\}/.test(createBlock),
    "createUserView resolves null (not undefined, not a throw) on failure",
  );
  ok(!createBlock.includes("throw"), "createUserView never throws");

  // updateUserView: same contract.
  const updateBlock = storeSrc.slice(
    storeSrc.indexOf("export async function updateUserView"),
    storeSrc.indexOf("export async function deleteUserView"),
  );
  ok(
    /catch\s*\{\s*return null;\s*\}/.test(updateBlock),
    "updateUserView resolves null on failure",
  );
  ok(!updateBlock.includes("throw"), "updateUserView never throws");

  // deleteUserView: resolves false on failure.
  const deleteBlock = storeSrc.slice(
    storeSrc.indexOf("export async function deleteUserView"),
  );
  ok(
    /catch\s*\{\s*return false;\s*\}/.test(deleteBlock),
    "deleteUserView resolves false on failure",
  );
  ok(!deleteBlock.includes("throw"), "deleteUserView never throws");
});
