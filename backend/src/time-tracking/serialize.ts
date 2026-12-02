import { UserRole } from '@prisma/client';
import { isClaimRef } from './billing/claim-ref';
import { redactCost } from '../common/workspace/time-entry-visibility';

/** Prisma Decimal | null -> number | null (house pattern). */
export function decToNum(v: any): number | null {
  if (v === null || v === undefined) return null;
  return parseFloat(v.toString());
}

/**
 * Shape a TimeEntry for the wire: convert Decimal money fields to numbers and
 * redact cost/margin for CLIENT viewers. Safe on hydrated (include) entries.
 */
export function serializeTimeEntry(entry: any, role: UserRole): any {
  if (!entry) return entry;
  // A billing claim is not an invoice: show it as pending and never leak the token.
  const claimed = entry.billed === true && isClaimRef(entry.invoiceRef);
  const out = {
    ...entry,
    ...(claimed ? { billed: false, invoiceRef: null } : {}),
    ...(entry.billed !== undefined
      ? { billingState: claimed ? 'pending' : entry.billed ? 'billed' : 'unbilled' }
      : {}),
    billRateApplied: decToNum(entry.billRateApplied),
    costRateApplied: decToNum(entry.costRateApplied),
    billableAmount: decToNum(entry.billableAmount),
  };
  return redactCost(out, role);
}

export function serializeTimeEntries(entries: any[], role: UserRole): any[] {
  return (entries || []).map((e) => serializeTimeEntry(e, role));
}
