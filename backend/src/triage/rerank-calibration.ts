/**
 * PO-TRIAGE-RERANK-FB-1: calibration math for the reranker fallback bar.
 *
 * Pure functions only (no I/O, no network) so the threshold table is unit
 * testable. The companion script backend/scripts/triage-rerank-calibrate.ts
 * feeds these samples from a reranker run over approved proposals.
 */

export type CalibrationSample = {
  /** top reranker score for the line (0 when the reranker returned nothing) */
  score: number;
  /** true when the top candidate's project number equals the human-approved one */
  correct: boolean;
};

export type CalibrationRow = {
  t: number;
  coverage: number;
  precision: number;
};

export type CalibrationTable = {
  n: number;
  thresholds: CalibrationRow[];
  /** smallest t with precision >= 0.90 and coverage >= 0.20, or null */
  recommended: number | null;
};

const round4 = (x: number): number => Math.round(x * 10000) / 10000;

/** Threshold ladder 0.05 .. 0.95 step 0.05 (19 values). */
export function calibrationThresholds(): number[] {
  const ts: number[] = [];
  for (let i = 1; i <= 19; i++) ts.push(Math.round(i * 5) / 100);
  return ts;
}

export function buildCalibrationTable(samples: CalibrationSample[]): CalibrationTable {
  const n = samples.length;
  const thresholds: CalibrationRow[] = [];
  let recommended: number | null = null;
  for (const t of calibrationThresholds()) {
    const covered = samples.filter((s) => s.score >= t);
    const coverage = n > 0 ? covered.length / n : 0;
    const precision =
      covered.length > 0 ? covered.filter((s) => s.correct).length / covered.length : 0;
    thresholds.push({ t, coverage: round4(coverage), precision: round4(precision) });
    if (recommended === null && precision >= 0.9 && coverage >= 0.2) recommended = t;
  }
  return { n, thresholds, recommended };
}
