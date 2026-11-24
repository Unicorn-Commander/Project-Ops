/**
 * A signed-in user with ZERO Project-Ops workspace memberships. The backend
 * refuses every workspace-scoped request with 403 and a stable body
 * `{ error: "no_workspace_access", message: "..." }` (see
 * backend/src/auth/no-workspace-access.exception.ts `NO_WORKSPACE_ACCESS_RESPONSE`)
 * when the caller has no active membership, so the app would otherwise render
 * a page full of 403 toasts and empty lists. This file centralizes the code,
 * the full-page copy, and the single in-memory flag the API interceptor sets
 * on the first refusal and that WorkspaceProvider clears on sign-out.
 *
 * The flag is in-memory only (not persisted): a stale flag from a prior sign-in
 * would only ever make a new user briefly see "No workspace yet" and clear
 * itself the moment `/auth/profile` returns a non-empty workspace list, so it
 * cannot wedge anyone out.
 */

/** The stable body `error` value the backend sets on a no-workspace refusal. */
export const NO_WORKSPACE_ACCESS_CODE = "no_workspace_access";

/**
 * The one full-page state shown in place of the dashboard when the caller has
 * no workspace. Wording is agreed for the core release: it names the state,
 * gives the user exactly one next step (ask the owner for an invite), and
 * points at Ops-Center for plan questions. "Sign out" is the other button.
 */
export const NO_WORKSPACE_ACCESS_NOTICE: {
  title: string;
  message: string;
} = {
  title: "No workspace yet",
  message:
    "Your account is signed in, but it is not part of a Project-Ops workspace yet. Ask your workspace owner for an invite, or check your plan in Ops-Center.",
};

/**
 * Read the `no_workspace_access` code from an axios-shaped error, or null when
 * the error is not a no-workspace refusal. The backend sends the code in the
 * body's `error` field (not a top-level `code`), so the body is checked for
 * `error` first, then `code` as a defensive fallback for any future shape
 * change that keeps the same stable value.
 */
export function isNoWorkspaceAccess(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const response = (error as { response?: { status?: number; data?: unknown } })
    .response;
  if (!response || response.status !== 403) return false;
  const data = response.data;
  if (!data || typeof data !== "object") return false;
  const body = data as { error?: unknown; code?: unknown };
  return body.error === NO_WORKSPACE_ACCESS_CODE || body.code === NO_WORKSPACE_ACCESS_CODE;
}

/**
 * The Ops-Center plan page URL, or null when the frontend was not built with a
 * configured Ops-Center origin. The URL is built from the configured origin
 * plus a fixed path; no host is ever hardcoded, and an unset origin (dev and
 * most self-host builds) means "no link", not a link to a guessed host.
 */
export function opsCenterPlanHref(raw: string | undefined): string | null {
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (!parsed.hostname) return null;
  parsed.pathname = "/pricing";
  parsed.search = "";
  parsed.hash = "";
  return parsed.href;
}

let currentNoWorkspaceAccess = false;
const listeners = new Set<() => void>();

/** Record that the API refused a request as `no_workspace_access`. */
export function setNoWorkspaceAccess(): void {
  if (currentNoWorkspaceAccess) return;
  currentNoWorkspaceAccess = true;
  listeners.forEach((listener) => listener());
}

/** Clear the flag, e.g. when `/auth/profile` returns a non-empty workspace list. */
export function clearNoWorkspaceAccess(): void {
  if (!currentNoWorkspaceAccess) return;
  currentNoWorkspaceAccess = false;
  listeners.forEach((listener) => listener());
}

export function getNoWorkspaceAccess(): boolean {
  return currentNoWorkspaceAccess;
}

/** Subscribe to flag changes; returns the unsubscribe function. */
export function subscribeNoWorkspaceAccess(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
