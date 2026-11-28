import { describe, it, expect } from 'vitest';
import { LiveBar, decimalsOf, mergeCandles, normalizeCandles, sanitizeCandle, validateSeries } from './series';

const c = (t: number, o: number, h: number, l: number, cl: number, v = 1) => ({ t, o, h, l, c: cl, v });

describe('sanitize / normalize / merge', () => {
  it('rejects non-finite and non-positive prices, repairs inconsistent ranges', () => {
    expect(sanitizeCandle(c(1, NaN, 2, 1, 1))).toBeNull();
    expect(sanitizeCandle(c(1, 0, 2, 1, 1))).toBeNull();
    expect(sanitizeCandle(c(1, 5, 4, 3, 6))).toEqual({ t: 1, o: 5, h: 6, l: 3, c: 6, v: 1 });
    expect(sanitizeCandle({ t: 1, o: 1, h: 1, l: 1, c: 1, v: -5 })!.v).toBe(0);
  });
  it('normalizes: sorts, de-duplicates (last wins), drops junk', () => {
    const out = normalizeCandles([c(3, 1, 1, 1, 1), c(1, 1, 1, 1, 1), c(3, 2, 2, 2, 2), c(2, NaN, 1, 1, 1)]);
    expect(out.map((x) => x.t)).toEqual([1, 3]);
    expect(out[1].o).toBe(2);
  });
  it('merges by time with incoming winning', () => {
    const a = [c(1, 1, 1, 1, 1), c(2, 2, 2, 2, 2)];
    const b = [c(2, 9, 9, 9, 9), c(3, 3, 3, 3, 3)];
    const m = mergeCandles(a, b);
    expect(m.map((x) => x.t)).toEqual([1, 2, 3]);
    expect(m[1].o).toBe(9);
    expect(validateSeries(m)).toEqual([]);
  });
  it('validateSeries flags problems', () => {
    expect(validateSeries([c(2, 1, 1, 1, 1), c(1, 1, 1, 1, 1)]).length).toBeGreaterThan(0);
    expect(validateSeries([{ t: 1, o: 1, h: 0.5, l: 1, c: 1, v: 0 }]).length).toBeGreaterThan(0);
  });
});

describe('decimalsOf', () => {
  it('counts decimals', () => {
    expect(decimalsOf(0.05)).toBe(2);
    expect(decimalsOf(0.00001)).toBe(5);
    expect(decimalsOf(1)).toBe(0);
    expect(decimalsOf(0.01)).toBe(2);
    expect(decimalsOf(0.1)).toBe(1);
    expect(decimalsOf(0)).toBe(2);
  });
});

describe('LiveBar', () => {
  const T0 = Date.UTC(2024, 0, 15, 10, 0, 0); // ms, a 24/7 market
  it('builds OHLCV within a bar and opens a new bar on rollover', () => {
    const lb = new LiveBar('crypto24x7', '1m');
    const a = lb.push(100, T0 + 1000, 5)!;
    expect(a.isNew).toBe(true);
    expect(a.candle).toMatchObject({ o: 100, h: 100, l: 100, c: 100, v: 5 });
    const b = lb.push(103, T0 + 20000, 2)!;
    const d = lb.push(99, T0 + 40000, 1)!;
    expect(b.isNew).toBe(false);
    expect(d.candle).toMatchObject({ o: 100, h: 103, l: 99, c: 99, v: 8 });
    const e = lb.push(101, T0 + 61000, 4)!;
    expect(e.isNew).toBe(true);
    expect(e.candle).toMatchObject({ t: T0 / 1000 + 60, o: 101, v: 4 });
  });
  it('drops late ticks and counts them', () => {
    const lb = new LiveBar('crypto24x7', '1m');
    lb.push(100, T0 + 61000);
    expect(lb.push(90, T0 + 1000)).toBeNull();
    expect(lb.lateTicks).toBe(1);
  });
  it('ignores bad prices and off-hours ticks for exchange sessions', () => {
    const lb = new LiveBar('nse', '1m');
    expect(lb.push(NaN, T0)).toBeNull();
    // 02:00 IST Monday — not trading
    const night = Date.UTC(2024, 0, 14, 20, 30, 0);
    expect(lb.push(100, night)).toBeNull();
    expect(lb.offHours).toBe(1);
    // 10:00 IST Monday
    const open = Date.UTC(2024, 0, 15, 4, 30, 0);
    expect(lb.push(100, open)!.candle.t).toBe(open / 1000);
  });
});
