import {
  buildCalibrationTable,
  calibrationThresholds,
  type CalibrationSample,
} from './rerank-calibration';

describe('buildCalibrationTable (PO-TRIAGE-RERANK-FB-1)', () => {
  const rowAt = (table: ReturnType<typeof buildCalibrationTable>, t: number) =>
    table.thresholds.find((row) => row.t === t);

  it('emits the 0.05..0.95 ladder in 0.05 steps', () => {
    const ts = calibrationThresholds();
    expect(ts).toHaveLength(19);
    expect(ts[0]).toBe(0.05);
    expect(ts[18]).toBe(0.95);
  });

  it('computes a known table from fixed scores', () => {
    const samples: CalibrationSample[] = [
      { score: 0.9, correct: true },
      { score: 0.8, correct: true },
      { score: 0.7, correct: true },
      { score: 0.6, correct: false },
      { score: 0.1, correct: false },
    ];
    const table = buildCalibrationTable(samples);
    expect(table.n).toBe(5);
    expect(table.thresholds).toHaveLength(19);
    expect(rowAt(table, 0.05)).toEqual({ t: 0.05, coverage: 1, precision: 0.6 });
    expect(rowAt(table, 0.6)).toEqual({ t: 0.6, coverage: 0.8, precision: 0.75 });
    expect(rowAt(table, 0.65)).toEqual({ t: 0.65, coverage: 0.6, precision: 1 });
    expect(rowAt(table, 0.9)).toEqual({ t: 0.9, coverage: 0.2, precision: 1 });
    expect(rowAt(table, 0.95)).toEqual({ t: 0.95, coverage: 0, precision: 0 });
    // smallest t with precision >= 0.90 and coverage >= 0.20
    expect(table.recommended).toBe(0.65);
  });

  it('recommends null when no threshold clears precision 0.90', () => {
    const table = buildCalibrationTable([
      { score: 0.9, correct: false },
      { score: 0.8, correct: true },
      { score: 0.7, correct: false },
      { score: 0.6, correct: false },
    ]);
    expect(table.recommended).toBeNull();
  });

  it('recommends null when nothing clears coverage 0.20', () => {
    const wrong: CalibrationSample[] = [];
    for (let i = 0; i < 5; i++) wrong.push({ score: 0, correct: false });
    // 1 covered of 5 = 0.2 exactly, so even t = 0.05 qualifies.
    expect(
      buildCalibrationTable([{ score: 0.95, correct: true }, ...wrong.slice(0, 4)]).recommended,
    ).toBe(0.05);
    // 1 covered of 6 < 0.2, so nothing qualifies.
    expect(
      buildCalibrationTable([{ score: 0.95, correct: true }, ...wrong]).recommended,
    ).toBeNull();
  });

  it('handles an empty input', () => {
    const table = buildCalibrationTable([]);
    expect(table.n).toBe(0);
    expect(table.recommended).toBeNull();
    expect(table.thresholds.every((r) => r.coverage === 0 && r.precision === 0)).toBe(true);
  });
});
