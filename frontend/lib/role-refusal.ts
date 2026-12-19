// PO-ROLE-UI-1: a role refusal from the API is the bare body
// { statusCode: 403, message: "Forbidden" } (backend/src/common/filters/
// http-exception.filter.ts). "Forbidden" on a toast or a modal error line
// is not a sentence a person can act on. This helper gives every catch the
// same plain explanation and lets callers still tell "the role cannot do
// this" apart from "the network failed". The backend stays the authority;
// this only rewords its refusal.

export const FORBIDDEN_ACTION_MESSAGE =
  "Only managers and admins can do this.";

// PO-ROLE-UI-1 P2 (send-back): one sentence for every refusal overstates
// the fix for ADMIN-only actions - DELETE /organizations/:id is ADMIN only
// (organizations.controller.ts:207-208), so telling a MANAGER "only
// managers and admins" points them at someone who cannot help. ADMIN-only
// callers pass this variant instead.
export const FORBIDDEN_ADMIN_ONLY_MESSAGE = "Only admins can do this.";

/** True when the caught axios error is a 403 role refusal. */
export function isForbiddenError(error: unknown): boolean {
  return (
    (error as { response?: { status?: number } })?.response?.status === 403
  );
}

/**
 * The user-facing copy for a failed action. Pure and synchronous so the
 * node test runner can exercise the exact (status -> copy) decision without
 * a browser: a 403 reads as the role sentence (never the raw "Forbidden",
 * never a retry prompt for something a retry cannot fix); any other failure
 * keeps the server's own message when it has one, else the caller's
 * fallback.
 */
export function actionErrorCopy(
  error: unknown,
  fallback: string,
  forbiddenMessage: string = FORBIDDEN_ACTION_MESSAGE,
): string {
  if (isForbiddenError(error)) return forbiddenMessage;
  const message = (error as { response?: { data?: { message?: unknown } } })
    ?.response?.data?.message;
  return typeof message === "string" && message.length > 0 ? message : fallback;
}
