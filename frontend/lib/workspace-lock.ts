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
  currentLock = lock;
  listeners.forEach((listener) => listener());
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
