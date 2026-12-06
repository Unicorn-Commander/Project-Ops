import { Prisma } from '@prisma/client';

/**
 * invoiceRef prefix of an in-flight billing claim (PO-RACE-1). A claimed entry
 * has billed=true only so a concurrent run cannot take it; it is NOT billed
 * until the AO invoice id replaces the token. Every reader of `billed` goes
 * through these helpers so a claim is never read as an invoiced entry.
 */
export const CLAIM_PREFIX = 'claim:';

/** Broad masking check: even malformed legacy claim refs must never be exposed as invoice ids. */
export function isClaimRef(ref: string | null | undefined): boolean {
  return typeof ref === 'string' && ref.startsWith(CLAIM_PREFIX);
}

/** True only for a complete claim token (optionally carrying the known AO id). */
export function isCompleteClaimRef(ref: string | null | undefined): boolean {
  return (
    typeof ref === 'string' &&
    /^claim:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?::ao:[^:\s]+)?$/i.test(
      ref,
    )
  );
}

/** Token for a claim that already knows its AO invoice id (reconcile from the DB). */
export function claimRefWithAoId(token: string, aoInvoiceId: string): string {
  return `${token}:ao:${aoInvoiceId}`;
}

/** Pull the AO invoice id out of a `claim:<uuid>:ao:<id>` ref, if present. */
export function aoIdFromClaimRef(ref: string | null | undefined): string | null {
  if (!isCompleteClaimRef(ref)) return null;
  const i = (ref as string).indexOf(':ao:');
  return i === -1 ? null : (ref as string).slice(i + 4) || null;
}

/** The claim token without any recorded AO id suffix (PO-CDX30-B-R2-K1). */
export function claimBaseRef(ref: string): string {
  const i = ref.indexOf(':ao:');
  return i === -1 ? ref : ref.slice(0, i);
}

/** Where-fragment: entry is claimed, not yet invoiced. Put it under `AND`. */
export const CLAIMED_WHERE: Prisma.TimeEntryWhereInput = {
  billed: true,
  invoiceRef: { startsWith: CLAIM_PREFIX },
};

/** Where-fragment: entry is really invoiced (a claim does not count). Put it under `AND`. */
export const INVOICED_WHERE: Prisma.TimeEntryWhereInput = {
  billed: true,
  OR: [{ invoiceRef: null }, { NOT: { invoiceRef: { startsWith: CLAIM_PREFIX } } }],
};

/** Where-fragment: not invoiced yet (unbilled OR only claimed). Put it under `AND`. */
export const NOT_INVOICED_WHERE: Prisma.TimeEntryWhereInput = {
  OR: [{ billed: false }, CLAIMED_WHERE],
};

/** The billed state shown to callers. */
export function billedState(e: { billed: boolean; invoiceRef?: string | null }) {
  if (!e.billed) return 'no';
  return isClaimRef(e.invoiceRef) ? 'pending' : 'yes';
}
