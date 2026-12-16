/**
 * PO-MSD2-5: money formatting for the Quote panel (staff project page and the
 * client portal). The backend sends a headline total as `null` when
 * Customer-Ops gave no usable figure, plus `degraded: true` on the quote; the
 * panel must say "unavailable" for it and never render $0.
 */

export const QUOTE_TOTAL_UNAVAILABLE = "unavailable";

export const QUOTE_TOTALS_DEGRADED_NOTE =
  "Some quote totals are unavailable right now. They are not zero; check the quote itself.";

/** Integer cents as currency, or "unavailable" for a missing/non-finite figure. */
export function formatCents(cents: number | null | undefined, currency: string): string {
  if (cents == null || !Number.isFinite(cents)) return QUOTE_TOTAL_UNAVAILABLE;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency}`;
  }
}
