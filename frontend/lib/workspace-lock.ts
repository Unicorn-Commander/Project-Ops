/**
 * A workspace the backend has closed to the caller. The backend answers any
 * workspace-scoped request with 403 and one of these stable machine codes when
 * the resolved workspace is suspended or archived (see
 * backend/src/common/http/problem-document.ts `workspaceUnavailableProblem`).
 */
export type WorkspaceLockCode = "workspace_suspended" | "workspace_archived";

export const WORKSPACE_LOCK_CODES: readonly WorkspaceLockCode[] = [
  "workspace_suspended",
  "workspace_archived",
];

/**
 * Read the lock code from an axios-shaped error, or null when the error is not
 * a workspace lock. The problem document carries `code` at the top level, so
 * it appears on `error.response.data`.
 */
export function workspaceLockCodeOf(error: unknown): WorkspaceLockCode | null {
  if (!error || typeof error !== "object") return null;
  const response = (error as { response?: { status?: number; data?: unknown } })
    .response;
  if (!response || response.status !== 403) return null;
  const data = response.data;
  if (!data || typeof data !== "object") return null;
  const code = (data as { code?: unknown }).code;
  return WORKSPACE_LOCK_CODES.find((known) => known === code) ?? null;
}

/** The full-page notice copy for a lock code. */
export function workspaceLockNotice(code: WorkspaceLockCode): {
  title: string;
  message: string;
} {
  if (code === "workspace_archived") {
    return {
      title: "Workspace closed",
      message: "This workspace has been closed.",
    };
  }
  return {
    title: "Workspace suspended",
    message:
      "This workspace is suspended. Contact your workspace owner or support@unicorncommander.ai.",
  };
}

/** A lock the API layer observed for one workspace, or null while none. */
export interface WorkspaceLock {
  code: WorkspaceLockCode;
  /** The workspace the refused request addressed, when known. */
  workspaceId: string | null;
}

let currentLock: WorkspaceLock | null = null;
const listeners = new Set<() => void>();

/**
 * Record that the backend refused a request as workspace-locked. The API
 * response interceptor calls this; WorkspaceProvider subscribes to it.
 */
export function notifyWorkspaceLocked(lock: WorkspaceLock): void {
  // A lock with no workspace id is not recorded: it cannot say which workspace
  // is closed, and recording it would show the notice on whichever workspace
  // is active next (for example a default membership that is suspended while
  // another workspace is active).
  if (lock.workspaceId === null) return;
  currentLock = lock;
  listeners.forEach((listener) => listener());
}

/** True when `lock` names `workspaceId` as the closed workspace. */
export function lockAppliesToWorkspace(
  lock: WorkspaceLock | null,
  workspaceId: string | null,
): boolean {
  return (
    lock !== null &&
    lock.workspaceId !== null &&
    workspaceId !== null &&
    lock.workspaceId === workspaceId
  );
}

/**
 * Keep the recorded lock only when the workspace the profile resolved to is the
 * one it names. Otherwise it is stale (e.g. recorded against a default
 * membership that is no longer the active workspace) and must be dropped.
 */
export function reconcileWorkspaceLock(
  lock: WorkspaceLock | null,
  resolvedWorkspaceId: string | null,
): WorkspaceLock | null {
  return lockAppliesToWorkspace(lock, resolvedWorkspaceId) ? lock : null;
}

/** Forget the recorded lock, e.g. when the user switches workspace or signs out. */
export function clearWorkspaceLock(): void {
  if (currentLock === null) return;
  currentLock = null;
  listeners.forEach((listener) => listener());
}

export function getWorkspaceLock(): WorkspaceLock | null {
  return currentLock;
}

/** Subscribe to lock changes; returns the unsubscribe function. */
export function subscribeWorkspaceLock(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
