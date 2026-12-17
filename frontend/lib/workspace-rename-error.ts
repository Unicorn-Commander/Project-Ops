// PO-FIRST-SEEN-BATCH-1: the "name your workspace" banner is seen by the
// admin or owner who just created a workspace. When the rename save fails the
// toast used to echo the backend message verbatim, including the minimum-role
// refusal ("This action requires ADMIN or higher in this workspace") when
// access changed before the save. It must map failures to name-specific help
// instead; the raw detail stays in the console log (log-safe) only.

export const WORKSPACE_RENAME_ACCESS_LOST =
  "You can't rename this workspace because your access changed. Ask the workspace owner to rename it, or to restore your access.";

export const WORKSPACE_RENAME_INVALID_NAME =
  "That name can't be used for this workspace. Try a different name.";

export const WORKSPACE_RENAME_FAILED =
  "We couldn't save the workspace name. Please try again.";

/**
 * The toast copy for a failed workspace rename. Pure and synchronous so the
 * node test runner can exercise the exact (status -> copy) decision without a
 * browser. `error` is the caught axios/unknown error from renameWorkspace.
 */
export function workspaceRenameFailureCopy(error: unknown): string {
  const status = (error as { response?: { status?: number } })?.response?.status;
  if (status === 403) return WORKSPACE_RENAME_ACCESS_LOST;
  if (status === 400) return WORKSPACE_RENAME_INVALID_NAME;
  return WORKSPACE_RENAME_FAILED;
}
