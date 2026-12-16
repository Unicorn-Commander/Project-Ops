/**
 * PO-MONEY-SILENT-DEFAULT-2: one rule for every money amount read off an
 * Accounting-Ops invoice (create, issue, GET, status sync).
 *
 * A usable amount is a finite decimal: a JS number, or a string such as
 * "100", "-5.25", "1e3" or " 42.10 ". Anything else (blank, "abc", "NaN",
 * "Infinity", an object, a boolean) is NOT money and must never be turned
 * into 0 or NaN by the caller.
 */
const DECIMAL = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

/** The amount as a finite number, or null when it is missing or unparseable. */
export function parseAoMoney(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!DECIMAL.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * The validity check used on every AO invoice body: an amount may be ABSENT
 * (undefined or null), but when present it must parse as money.
 */
export function moneyOrNull(v: unknown): boolean {
  return v === undefined || v === null || parseAoMoney(v) !== null;
}
