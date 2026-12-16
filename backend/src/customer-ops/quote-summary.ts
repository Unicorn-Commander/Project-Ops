/**
 * Quote summary shapes for the Quotes & Proposals seam (QUOTES-CONTRACT-v1 §0,
 * §3; Amendment 01 A9/A15).
 *
 * Customer-Ops OWNS the quote. Project-Ops stores foreign ids plus a SMALL
 * cached summary (number, title, totals, status, share URL) on the project's
 * `metadata` and renders everything else by reading through to Customer-Ops
 * (`GET /api/quotes/:id/summary`). This module is the normalised, defensive
 * view of that summary plus the CLIENT-role mask.
 *
 * Money is INTEGER CENTS end to end (never re-derived from tasks or time).
 *
 * PO-MSD2-5: a headline total that is missing or unparseable is `null`, never
 * 0, and the summary carries `degraded: true` so the portal and the staff
 * panel say "unavailable" instead of showing $0 to the client.
 */

/** Public tax language (Amendment 01 A9) shown next to every totals block. */
export const QUOTE_TAX_NOTE = 'Amounts exclude tax; tax is applied on the invoice.';

/** The foreign-id block Project-Ops stores at `project.metadata.quote`. */
export interface ProjectQuoteRef {
  customer_ops_quote_id: string;
  number: string;
  version: number;
  share_url: string;
  /** Accounting-Ops schedule ids (A14) — may arrive on a later call; merged idempotently. */
  schedule_ids: string[];
}

/** Totals block, integer cents; null = Customer-Ops sent no usable figure (PO-MSD2-5). */
export interface QuoteTotals {
  currency: string;
  one_time_total_cents: number | null;
  milestone_total_cents: number | null;
  recurring_monthly_cents: number | null;
  /** one_time + milestones (the amount Project-Ops mirrors into billingAmount); null if either is. */
  one_time_plus_milestones_cents: number | null;
  /** Optional illustration/estimate figures Customer-Ops may compute. */
  year_one_illustration_cents?: number | null;
  deposit_cents?: number | null;
  tax_estimate_cents?: number | null;
  /** Staff-only: the primary hourly line's rate (A14). Never in the client mask. */
  hourly_rate_cents?: number | null;
}

/** The normalised STAFF view of a quote summary (live or cached). */
export interface QuoteSummary {
  customer_ops_quote_id: string;
  number: string;
  version: number;
  title: string;
  status: string;
  totals: QuoteTotals;
  /** PO-MSD2-5: true when any headline total is null (unavailable, not $0). */
  degraded: boolean;
  share_url: string;
  valid_until?: string | null;
  accepted_at?: string | null;
  sent_at?: string | null;
  pdf_url?: string | null;
  /** Customer-Ops federation cursor, when the summary carries it (A7). */
  federated?: Record<string, unknown> | null;
}

/**
 * The CLIENT-role view: number, title, totals, status and the share link ONLY
 * (task brief + contract §5). Built by explicit construction — a whitelist —
 * so any extra key on the source (accepted_by, internal notes, split, costs,
 * lines, federation cursors, hourly rate…) is dropped by construction, never
 * by a blocklist that could drift.
 */
export interface ClientQuoteSummary {
  number: string;
  version: number;
  title: string;
  status: string;
  totals: {
    currency: string;
    one_time_total_cents: number | null;
    milestone_total_cents: number | null;
    recurring_monthly_cents: number | null;
    one_time_plus_milestones_cents: number | null;
  };
  /** PO-MSD2-5: the portal shows "unavailable" for a null total when this is true. */
  degraded: boolean;
  share_url: string;
}

const CLIENT_SUMMARY_KEYS: ReadonlyArray<keyof ClientQuoteSummary> = [
  'number',
  'version',
  'title',
  'status',
  'totals',
  'degraded',
  'share_url',
];

/** Exported so tests (and reviewers) can assert the whitelist never widens silently. */
export const CLIENT_QUOTE_SUMMARY_KEYS: ReadonlyArray<string> = CLIENT_SUMMARY_KEYS;

export function maskQuoteSummaryForClient(s: QuoteSummary): ClientQuoteSummary {
  return {
    number: s.number,
    version: s.version,
    title: s.title,
    status: s.status,
    totals: {
      currency: s.totals.currency,
      one_time_total_cents: s.totals.one_time_total_cents,
      milestone_total_cents: s.totals.milestone_total_cents,
      recurring_monthly_cents: s.totals.recurring_monthly_cents,
      one_time_plus_milestones_cents: s.totals.one_time_plus_milestones_cents,
    },
    degraded: s.degraded,
    share_url: s.share_url,
  };
}

// ── Defensive parsing helpers ───────────────────────────────────────────────

function asString(v: unknown, fallback = ''): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return fallback;
}

function asOptString(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v : null;
}

/**
 * Integer cents, or null when the value is missing or unparseable; tolerates
 * numeric strings ("1234"). Never NaN and never a silent 0 (PO-MSD2-5).
 */
export function asCents(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v);
  if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Math.round(Number(v));
  return null;
}

function isAbsent(v: unknown): boolean {
  return v === undefined || v === null;
}

/** a + b, or null when either is unavailable. */
function sumOrNull(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : a + b;
}

/** True when any headline total is unavailable. */
function totalsDegraded(t: {
  one_time_total_cents: number | null;
  milestone_total_cents: number | null;
  recurring_monthly_cents: number | null;
}): boolean {
  return (
    t.one_time_total_cents === null ||
    t.milestone_total_cents === null ||
    t.recurring_monthly_cents === null
  );
}

function asVersion(v: unknown): number {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : 1;
}

function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    if (typeof item === 'string' && item.trim() && !out.includes(item)) out.push(item);
  }
  return out;
}

/**
 * Read the foreign-id block off a project's `metadata` (null when the project
 * did not come from a quote). Tolerates a missing/invalid `schedule_ids`.
 */
export function readProjectQuoteRef(metadata: unknown): ProjectQuoteRef | null {
  const q = (metadata as any)?.quote;
  if (!q || typeof q !== 'object') return null;
  const id = asOptString(q.customer_ops_quote_id);
  const number = asOptString(q.number);
  if (!id || !number) return null;
  return {
    customer_ops_quote_id: id,
    number,
    version: asVersion(q.version),
    share_url: asString(q.share_url),
    schedule_ids: asStringArray(q.schedule_ids),
  };
}

/**
 * The cached summary Project-Ops writes at accept time
 * (`metadata.quoteSummary`): title, currency, status, totals — and NOTHING
 * else. Every field is inside the CLIENT whitelist by construction, so the
 * cache itself can never leak (a CLIENT reading project metadata over MCP sees
 * only what the portal panel would show). Rates, acceptance details and
 * schedule text live on the project's billing fields / in Customer-Ops.
 */
export interface CachedQuoteSummary {
  title: string;
  currency: string;
  status: string;
  totals: {
    one_time_total_cents: number | null;
    milestone_total_cents: number | null;
    /** Blended per month (month + quarter/3 + year/12); per-interval detail stays in Customer-Ops (§3). */
    recurring_monthly_cents: number | null;
  };
}

export function readCachedQuoteSummary(metadata: unknown): CachedQuoteSummary | null {
  const c = (metadata as any)?.quoteSummary;
  if (!c || typeof c !== 'object') return null;
  const t = c.totals && typeof c.totals === 'object' ? c.totals : {};
  return {
    title: asString(c.title),
    currency: asString(c.currency, 'USD'),
    status: asString(c.status, 'accepted'),
    totals: {
      one_time_total_cents: asCents(t.one_time_total_cents),
      milestone_total_cents: asCents(t.milestone_total_cents),
      recurring_monthly_cents: asCents(t.recurring_monthly_cents),
    },
  };
}

/**
 * The CLIENT view of the foreign-id block: number, version and the share link.
 * The Customer-Ops id and the Accounting-Ops schedule ids are internal wiring
 * and are dropped (used by MCP get_project for CLIENT callers).
 */
export function maskProjectQuoteRefForClient(ref: ProjectQuoteRef): {
  number: string;
  version: number;
  share_url: string;
} {
  return { number: ref.number, version: ref.version, share_url: ref.share_url };
}

/**
 * Build the staff view from the ids + cache alone (Customer-Ops
 * unreachable/unconfigured). No cache, or a cache total that does not parse,
 * is null + degraded, never $0 (PO-MSD2-5).
 */
export function summaryFromCache(
  ref: ProjectQuoteRef,
  cached: CachedQuoteSummary | null,
): QuoteSummary {
  const one = cached ? cached.totals.one_time_total_cents : null;
  const ms = cached ? cached.totals.milestone_total_cents : null;
  const recurring = cached ? cached.totals.recurring_monthly_cents : null;
  return {
    customer_ops_quote_id: ref.customer_ops_quote_id,
    number: ref.number,
    version: ref.version,
    title: cached?.title ?? '',
    status: cached?.status ?? 'accepted',
    totals: {
      currency: cached?.currency ?? 'USD',
      one_time_total_cents: one,
      milestone_total_cents: ms,
      recurring_monthly_cents: recurring,
      one_time_plus_milestones_cents: sumOrNull(one, ms),
      hourly_rate_cents: null,
    },
    degraded: totalsDegraded({
      one_time_total_cents: one,
      milestone_total_cents: ms,
      recurring_monthly_cents: recurring,
    }),
    share_url: ref.share_url,
  };
}

/**
 * THE blend: one per-month figure from a recurring block, whatever shape it
 * arrives in — the wire array (`[{interval, amount_cents}]`), Customer-Ops'
 * `computeQuote` object (`{month_cents, quarter_cents, year_cents,
 * monthly_equivalent_cents}`), or a pre-blended scalar
 * (`recurring_monthly_cents`). Same formula everywhere:
 * `month + quarter/3 + year/12`, rounded (A4/A8) — byte-for-byte
 * `computeQuote`'s `monthly_equivalent_cents`.
 *
 * ONE precedence, on every surface (L10): **a structured breakdown always beats
 * a pre-blended scalar**, because the breakdown is what `computeQuote` derived
 * the scalar from, and A4 says there is one compute path. Inside a
 * `computeQuote` object, its own `monthly_equivalent_cents` IS the breakdown's
 * answer, so it is taken as given rather than recomputed.
 *
 * This is the only implementation of the rule: the federation adapter's
 * `recurringMonthlyCents` delegates here instead of writing it a second time
 * with its own tie-break.
 *
 * PO-MSD2-5: an ABSENT recurring block is 0 (the contract: absent/empty = no
 * recurring commitment); a PRESENT amount that does not parse makes the whole
 * figure null (unavailable), never a silent 0.
 */
export function blendRecurringMonthly(totals: any): number | null {
  const r = totals?.recurring;

  if (Array.isArray(r)) {
    if (r.length > 0) {
      let month = 0;
      let quarter = 0;
      let year = 0;
      for (const line of r) {
        const amount = asCents(line?.amount_cents);
        if (amount === null) return null;
        if (line?.interval === 'quarter') quarter += amount;
        else if (line?.interval === 'year') year += amount;
        else month += amount;
      }
      return Math.round(month + quarter / 3 + year / 12);
    }
    // An EMPTY array says "no recurring lines" but carries no figure of its
    // own; fall through to the scalar before concluding 0.
  } else if (r && typeof r === 'object') {
    if (r.monthly_equivalent_cents !== undefined && r.monthly_equivalent_cents !== null) {
      return asCents(r.monthly_equivalent_cents);
    }
    // An interval the block does not mention has no lines; a present one must parse.
    const part = (v: unknown) => (isAbsent(v) ? 0 : asCents(v));
    const month = part(r.month_cents);
    const quarter = part(r.quarter_cents);
    const year = part(r.year_cents);
    if (month === null || quarter === null || year === null) return null;
    return Math.round(month + quarter / 3 + year / 12);
  }

  const scalar =
    totals?.recurring_monthly_cents ??
    totals?.recurring_monthly_total_cents ??
    totals?.recurring_monthly_total;
  return isAbsent(scalar) ? 0 : asCents(scalar);
}

/**
 * Normalise Customer-Ops' `GET /api/quotes/:id/summary` body into QuoteSummary.
 * Tolerant by design: accepts the summary at the top level or under `quote`,
 * totals nested under `totals` or flat, snake_case throughout (the suite wire
 * convention), and BOTH spellings of the totals block — the seam's
 * `*_total_cents` names and the names `computeQuote` itself produces
 * (`one_time_cents`, `milestone_cents`, `recurring{}`, `year_one_cents`,
 * `hourly_primary.rate_cents`), so the panel does not break on whichever
 * projection L1 chooses to serve. Unknown keys are ignored — nothing beyond
 * this shape is ever surfaced to a panel.
 */
export function normalizeQuoteSummary(raw: unknown, fallback: ProjectQuoteRef): QuoteSummary {
  const body: any = raw && typeof raw === 'object' ? raw : {};
  const q: any = body.quote && typeof body.quote === 'object' ? body.quote : body;
  const t: any = q.totals && typeof q.totals === 'object' ? q.totals : q;
  // PO-MSD2-5: one-time and milestone totals are required on the wire; a
  // missing or unparseable one is null (shown "unavailable"), never 0.
  const one = asCents(t.one_time_total_cents ?? t.one_time_total ?? t.one_time_cents);
  const ms = asCents(t.milestone_total_cents ?? t.milestone_total ?? t.milestone_cents);
  const recurring = blendRecurringMonthly(t);
  const hourlyRate =
    t.hourly_primary && typeof t.hourly_primary === 'object'
      ? asCents(t.hourly_primary.rate_cents)
      : asCents(t.hourly_rate_cents);
  return {
    customer_ops_quote_id: asString(
      q.id ?? q.customer_ops_quote_id,
      fallback.customer_ops_quote_id,
    ),
    number: asString(q.number, fallback.number),
    version: asVersion(q.version ?? q.current_version_no ?? q.version_no ?? fallback.version),
    title: asString(q.title),
    status: asString(q.status, 'accepted'),
    totals: {
      currency: asString(q.currency ?? t.currency, 'USD'),
      one_time_total_cents: one,
      milestone_total_cents: ms,
      recurring_monthly_cents: recurring,
      one_time_plus_milestones_cents: sumOrNull(one, ms),
      year_one_illustration_cents: asCents(
        t.year_one_illustration_cents ?? t.year_one_illustration ?? t.year_one_cents,
      ),
      deposit_cents: asCents(t.deposit_cents),
      tax_estimate_cents: asCents(t.tax_estimate_cents),
      hourly_rate_cents: hourlyRate,
    },
    degraded: totalsDegraded({
      one_time_total_cents: one,
      milestone_total_cents: ms,
      recurring_monthly_cents: recurring,
    }),
    share_url: asString(q.share_url, fallback.share_url),
    valid_until: asOptString(q.valid_until),
    accepted_at: asOptString(q.accepted_at),
    sent_at: asOptString(q.sent_at),
    pdf_url: asOptString(q.pdf_url),
    federated: q.federated && typeof q.federated === 'object' ? q.federated : null,
  };
}
