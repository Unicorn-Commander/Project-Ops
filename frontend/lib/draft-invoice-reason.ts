// PO-FIRST-SEEN-BATCH-1: when a billable draft is saved but not issued
// (DRAFT_ONLY or DRAFT), the result `message` was raw Accounting-Ops
// diagnostic text (e.g. "Accounting-Ops returned 503 (Service Unavailable):
// ...") — an operator detail, not help for the person creating the invoice.
// The UI must map the DRAFT_ONLY/DRAFT `reason` to plain copy instead; the
// raw message stays in the server log only (the log lines in
// billable-rollup.service.ts) and the browser log carries the reason code,
// never the server text (FS1-2).
// The "Connect Accounting-Ops" pointer is kept by the callers.

const DRAFT_NOT_ISSUED_COPY: Record<string, string> = {
  // The integration is present but the workspace may not issue invoices.
  NOT_ENTITLED:
    "Your workspace isn't set up to issue invoices through Accounting-Ops yet.",
  // Transient: the call to Accounting-Ops could not complete.
  UNREACHABLE:
    "Accounting-Ops didn't answer just now, so this invoice was saved as a draft.",
  // The integration is off for this workspace.
  DISABLED:
    "Accounting-Ops invoicing is off for this workspace, so this invoice was saved as a draft.",
  // Anything else the Accounting-Ops call reported.
  ERROR:
    "Something went wrong while issuing this invoice, so it was saved as a draft.",
};

export const DRAFT_NOT_ISSUED_FALLBACK =
  "This invoice was saved as a draft.";

/**
 * Plain help copy for a draft that was saved but not issued. Maps the
 * DRAFT_ONLY/DRAFT `reason` (NOT_ENTITLED / UNREACHABLE / DISABLED / ERROR)
 * to a plain sentence; unknown or missing reasons get the fallback. Pure and
 * synchronous so the node test runner can exercise the decision.
 */
export function draftInvoiceNotIssuedCopy(reason?: string): string {
  if (reason && DRAFT_NOT_ISSUED_COPY[reason]) {
    return DRAFT_NOT_ISSUED_COPY[reason];
  }
  return DRAFT_NOT_ISSUED_FALLBACK;
}
