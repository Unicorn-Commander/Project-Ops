import { equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  WORKSPACE_RENAME_ACCESS_LOST,
  WORKSPACE_RENAME_FAILED,
  WORKSPACE_RENAME_INVALID_NAME,
  workspaceRenameFailureCopy,
} from "./workspace-rename-error.ts";

// PO-FIRST-SEEN-BATCH-1: the rename toast must map validation, access changes
// and generic failures to name-specific help — never echo the backend message
// verbatim (e.g. "This action requires ADMIN or higher in this workspace").

function axiosLike(status: number | undefined, message: string) {
  return {
    message,
    response: status === undefined ? undefined : { status, data: { message } },
  };
}

test("an access change (403) gets name-specific access help", () => {
  equal(
    workspaceRenameFailureCopy(
      axiosLike(403, "This action requires ADMIN or higher in this workspace"),
    ),
    WORKSPACE_RENAME_ACCESS_LOST,
  );
  ok(WORKSPACE_RENAME_ACCESS_LOST.includes("access changed"));
  ok(WORKSPACE_RENAME_ACCESS_LOST.includes("workspace owner"));
});

test("a rejected name (400) gets validation help", () => {
  equal(
    workspaceRenameFailureCopy(axiosLike(400, "Workspace name is required")),
    WORKSPACE_RENAME_INVALID_NAME,
  );
  ok(WORKSPACE_RENAME_INVALID_NAME.includes("Try a different name"));
});

test("anything else is one plain retry sentence", () => {
  equal(
    workspaceRenameFailureCopy(axiosLike(500, "Internal Server Error")),
    WORKSPACE_RENAME_FAILED,
  );
  equal(
    workspaceRenameFailureCopy({ message: "Network Error" }),
    WORKSPACE_RENAME_FAILED,
  );
  ok(WORKSPACE_RENAME_FAILED.includes("try again"));
});

test("the raw backend message never leaks into the copy", () => {
  const raw = "This action requires ADMIN or higher in this workspace";
  for (const error of [
    axiosLike(403, raw),
    axiosLike(400, raw),
    axiosLike(500, raw),
  ]) {
    ok(
      !workspaceRenameFailureCopy(error).includes("ADMIN or higher"),
      "the minimum-role refusal must not render in the toast",
    );
  }
});

// The component must route its toast through the mapper and keep the raw
// detail in the log — source scan, like the other lib tests.
const component = readFileSync(
  fileURLToPath(
    new URL("../components/workspace-name-prompt.tsx", import.meta.url),
  ),
  "utf8",
);

test("the rename toast uses the mapper, not the raw backend message", () => {
  ok(
    component.includes("description: workspaceRenameFailureCopy(e)"),
    "the toast description must come from workspaceRenameFailureCopy",
  );
  ok(
    !component.includes("e?.response?.data?.message"),
    "the toast must not render e?.response?.data?.message verbatim",
  );
});

test("the console log carries only logSafeError output, not the server text", () => {
  const catchAt = component.indexOf("catch (e: unknown)");
  ok(catchAt !== -1, "expected the submit catch block");
  const catchBlock = component.slice(catchAt, component.indexOf("} finally {", catchAt));
  ok(
    catchBlock.includes("logSafeError(e)"),
    "the catch must log the error through logSafeError (message + status only)",
  );
  ok(
    catchBlock.includes("logger.error("),
    "the failure must reach the console log",
  );
  ok(
    !catchBlock.includes("response?.data?.message"),
    "FS1-1: the log must not read e.response.data.message (the backend's text)",
  );
  ok(
    !catchBlock.includes("server detail"),
    "FS1-1: the log must not append the server detail",
  );
});
