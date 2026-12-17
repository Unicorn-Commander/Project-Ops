// PO-FIRST-SEEN-BATCH-1: the client portal dashboard is a paying client's
// front door. When it fails to load, the toast must never echo the API's raw
// `message` (e.g. "Contact profile not found") to the client. A known failure
// (404: the client's contact profile is missing or portal access is off) says
// the portal could not open and points at the team; anything else is one plain
// retry sentence. The raw detail (message + status) stays in the console log
// only, rendered through logSafeError so no token, presigned URL or person
// data is ever logged.

export const PORTAL_DASHBOARD_NOT_FOUND =
  "We couldn't open your portal. Please try again, or contact your team if it keeps happening.";

export const PORTAL_DASHBOARD_RETRY =
  "Something went wrong while opening your portal. Please try again in a moment.";

/**
 * The toast copy for a failed portal dashboard load. Pure and synchronous so
 * the node test runner can exercise the exact (status -> copy) decision
 * without a browser. `error` is the caught axios/unknown error.
 */
export function portalDashboardLoadErrorCopy(error: unknown): string {
  const status = (error as { response?: { status?: number } })?.response?.status;
  return status === 404 ? PORTAL_DASHBOARD_NOT_FOUND : PORTAL_DASHBOARD_RETRY;
}
