import { moneyOrNull, parseAoMoney } from './ao-money';

describe('PO-MSD2-1 ao-money', () => {
  it.each([
    ['100.00', 100],
    [' 42.10 ', 42.1],
    ['-5', -5],
    ['1e3', 1000],
    ['.5', 0.5],
    [7, 7],
    [0, 0],
  ])('parseAoMoney(%p) is %p', (v, out) => {
    expect(parseAoMoney(v)).toBe(out);
  });

  it.each([
    undefined,
    null,
    '',
    '  ',
    'abc',
    'NaN',
    'Infinity',
    '1,000',
    '12abc',
    NaN,
    Infinity,
    {},
    [],
    true,
  ])('parseAoMoney(%p) is null, never 0 or NaN', (v) => {
    expect(parseAoMoney(v)).toBeNull();
  });

  it('moneyOrNull allows an absent amount but not an unparseable one', () => {
    expect(moneyOrNull(undefined)).toBe(true);
    expect(moneyOrNull(null)).toBe(true);
    expect(moneyOrNull('12.50')).toBe(true);
    expect(moneyOrNull(12.5)).toBe(true);
    expect(moneyOrNull('abc')).toBe(false);
    expect(moneyOrNull('')).toBe(false);
    expect(moneyOrNull({})).toBe(false);
  });
});
