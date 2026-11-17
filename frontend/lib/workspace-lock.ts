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
 * The lock a refused request reports, read from an axios-shaped error. The
 * backend problem document names the closed workspace in `workspace_id`, so
 * that id, not the request header or the stored id, identifies the lock. Null
 * when the error is not a workspace lock; the workspace id is null when the
 * body does not carry one (such a lock is never recorded).
 */
export function workspaceLockOf(error: unknown): WorkspaceLock | null {
  const code = workspaceLockCodeOf(error);
  if (code === null) return null;
  const data = (error as { response: { data: { workspace_id?: unknown } } }).response.data;
  const id = data.workspace_id;
  return { code, workspaceId: typeof id === "string" && id.length > 0 ? id : null };
}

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
 * True when a recorded lock should replace the dashboard for the active
 * workspace. A lock shows for the workspace it names. When the user has no
 * resolvable active workspace, the lock is the only explanation for the empty
 * page, so it shows too (the notice then offers no switcher unless there is
 * another workspace to switch to).
 */
export function lockShownFor(
  lock: WorkspaceLock | null,
  activeWorkspaceId: string | null,
): boolean {
  if (lock === null) return false;
  return activeWorkspaceId === null || lockAppliesToWorkspace(lock, activeWorkspaceId);
}

/**
 * Decide whether a recorded lock is shown for the resolved active workspace.
 * A lock applies when it names that workspace. When the user has NO resolvable
 * active workspace (every membership is locked, so the profile lists none and
 * nothing else can be shown), the lock stands: it is the only explanation for
 * the empty page. A lock that names a different, still-active workspace is
 * stale (e.g. recorded against a default membership) and is dropped.
 */
export function reconcileWorkspaceLock(
  lock: WorkspaceLock | null,
  resolvedWorkspaceId: string | null,
): WorkspaceLock | null {
  if (lock === null) return null;
  if (resolvedWorkspaceId === null) return lock;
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
