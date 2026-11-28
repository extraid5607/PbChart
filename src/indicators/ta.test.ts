import { describe, expect, it } from 'vitest';
import * as taNs from './ta';
import { ta } from './ta';
import type { CandleArrays } from './types';
import { f64, firstDiff, headCandles, lcg, makeCandles, maxAbsDiff, sameSeries } from './testdata';
import {
  refADX,
  refATR,
  refBB,
  refCCI,
  refEMA,
  refMACD,
  refMFI,
  refOBV,
  refPivot,
  refRMA,
  refRSI,
  refSMA,
  refStdev,
  refStoch,
  refSupertrend,
  refVWAP,
  refHighest,
  refLowest,
} from './testref';

const NaNs = (n: number) => new Array<number>(n).fill(NaN);
const T = 1e-9;

/** expect a Float64Array to equal `exp` (NaN-aware) within tol */
function expectSeries(actual: ArrayLike<number>, exp: number[], tol = 1e-12) {
  expect(actual.length).toBe(exp.length);
  for (let i = 0; i < exp.length; i++) {
    if (Number.isNaN(exp[i])) expect(actual[i], `index ${i} should be NaN`).toBeNaN();
    else expect(actual[i], `index ${i}`).toBeCloseTo(exp[i], -Math.log10(tol));
  }
}
const close = (a: ArrayLike<number>, b: ArrayLike<number>, tol = T) => {
  const d = maxAbsDiff(a, b);
  expect(d, `max abs diff ${d}`).toBeLessThanOrEqual(tol);
};

describe('ta: namespace', () => {
  it('ta object exposes exactly the contract names, each identical to the named export', () => {
    const contract = [
      'sma', 'ema', 'rma', 'wma', 'hma', 'vwma', 'stdev', 'highest', 'lowest', 'sum', 'change', 'cum',
      'crossover', 'crossunder', 'barssince', 'valuewhen', 'add', 'sub', 'mul', 'div', 'abs', 'max', 'min',
      'neg', 'nz', 'fill', 'source', 'tr', 'atr', 'rsi', 'macd', 'bb', 'stoch', 'adx', 'cci', 'obv', 'mfi',
      'supertrend', 'vwap', 'pivothigh', 'pivotlow',
    ];
    expect(Object.keys(ta).sort()).toEqual([...contract].sort());
    for (const k of contract) {
      expect(typeof (taNs as Record<string, unknown>)[k]).toBe('function');
      expect((ta as Record<string, unknown>)[k]).toBe((taNs as Record<string, unknown>)[k]);
    }
  });
});

describe('ta: hand-computed values', () => {
  it('sma', () => {
    expectSeries(ta.sma(f64([1, 2, 3, 4, 5]), 3), [NaN, NaN, 2, 3, 4]);
    expectSeries(ta.sma(f64([10, 20, 30, 25, 5]), 2), [NaN, 15, 25, 27.5, 15]);
    expectSeries(ta.sma(f64([7, 8]), 1), [7, 8]);
  });

  it('sum', () => {
    expectSeries(ta.sum(f64([1, 2, 3, 4, 5]), 3), [NaN, NaN, 6, 9, 12]);
  });

  it('ema (SMA seed, alpha = 2/(len+1))', () => {
    // len 3, alpha .5: seed (2+4+6)/3 = 4; then 6, 8, 8.5
    expectSeries(ta.ema(f64([2, 4, 6, 8, 10, 9]), 3), [NaN, NaN, 4, 6, 8, 8.5]);
    // len 4, alpha .4: seed 11.5, then .4*14+.6*11.5 = 12.5, .4*15+.6*12.5 = 13.5
    expectSeries(ta.ema(f64([10, 11, 12, 13, 14, 15]), 4), [NaN, NaN, NaN, 11.5, 12.5, 13.5]);
    // len 1: alpha 1 => identity
    expectSeries(ta.ema(f64([5, 7, 9]), 1), [5, 7, 9]);
  });

  it('rma (Wilder, alpha = 1/len, SMA seed)', () => {
    // len 3: seed (3+6+9)/3 = 6; (12 + 2*6)/3 = 8; (6 + 2*8)/3 = 22/3
    expectSeries(ta.rma(f64([3, 6, 9, 12, 6]), 3), [NaN, NaN, 6, 8, 22 / 3]);
  });

  it('wma (weights 1..len, newest heaviest)', () => {
    expectSeries(ta.wma(f64([1, 2, 3, 4, 5]), 3), [NaN, NaN, 14 / 6, 20 / 6, 26 / 6]);
  });

  it('hma has zero lag on a linear ramp', () => {
    const ramp = f64(Array.from({ length: 10 }, (_, i) => i + 1));
    const out = ta.hma(ramp, 4);
    expect(out.slice(0, 4).every(Number.isNaN)).toBe(true);
    for (let i = 4; i < 10; i++) expect(out[i]).toBeCloseTo(ramp[i], 12);
  });

  it('vwma', () => {
    expectSeries(ta.vwma(f64([1, 2, 3, 4]), f64([1, 1, 2, 2]), 2), [NaN, 1.5, 8 / 3, 3.5]);
    // zero volume in the whole window => NaN, not Infinity
    expectSeries(ta.vwma(f64([5, 6, 7]), f64([0, 0, 3]), 2), [NaN, NaN, 7]);
  });

  it('stdev is the POPULATION standard deviation', () => {
    const out = ta.stdev(f64([2, 4, 4, 4, 5, 5, 7, 9]), 8);
    expect(out[7]).toBeCloseTo(2, 12); // the textbook example: mean 5, variance 4
    expectSeries(ta.stdev(f64([2, 4, 4, 4]), 4), [NaN, NaN, NaN, Math.sqrt(0.75)]);
    expect(ta.stdev(f64([3, 3, 3, 3, 3]), 3)[4]).toBe(0);
  });

  it('highest / lowest include the current bar', () => {
    const x = f64([3, 1, 4, 1, 5, 9, 2, 6]);
    expectSeries(ta.highest(x, 3), [NaN, NaN, 4, 4, 5, 9, 9, 9]);
    expectSeries(ta.lowest(x, 3), [NaN, NaN, 1, 1, 1, 1, 2, 2]);
    expectSeries(ta.highest(x, 1), Array.from(x));
  });

  it('change', () => {
    expectSeries(ta.change(f64([1, 4, 9, 16])), [NaN, 3, 5, 7]);
    expectSeries(ta.change(f64([1, 4, 9, 16]), 2), [NaN, NaN, 8, 12]);
  });

  it('cum', () => {
    expectSeries(ta.cum(f64([1, 2, 3])), [1, 3, 6]);
    expectSeries(ta.cum(f64([1, NaN, 2])), [1, NaN, 3]);
  });

  it('crossover / crossunder against a series and against a constant', () => {
    const a = f64([1, 2, 3, 2, 1, 2]);
    const b = f64([2, 2, 2, 2, 2, 2]);
    expect(Array.from(ta.crossover(a, b))).toEqual([0, 0, 1, 0, 0, 0]);
    expect(Array.from(ta.crossunder(a, b))).toEqual([0, 0, 0, 0, 1, 0]);
    expect(Array.from(ta.crossover(a, 2))).toEqual([0, 0, 1, 0, 0, 0]);
    expect(Array.from(ta.crossunder(a, 2))).toEqual([0, 0, 0, 0, 1, 0]);
    const z = f64([1, 3, 1, 3]);
    expect(Array.from(ta.crossover(z, 2))).toEqual([0, 1, 0, 1]);
    expect(Array.from(ta.crossunder(z, 2))).toEqual([0, 0, 1, 0]);
    // touching without crossing is not a cross, and NaN never crosses
    expect(Array.from(ta.crossover(f64([1, 2, 2]), 2))).toEqual([0, 0, 0]);
    expect(Array.from(ta.crossover(f64([NaN, 3]), 2))).toEqual([0, 0]);
    // two series crossing
    expect(Array.from(ta.crossover(f64([1, 3]), f64([2, 2])))).toEqual([0, 1]);
  });

  it('barssince', () => {
    expectSeries(ta.barssince(Uint8Array.from([0, 0, 1, 0, 0, 1, 0])), [NaN, NaN, 0, 1, 2, 0, 1]);
  });

  it('valuewhen (nth = 0 is the most recent, current bar included)', () => {
    const cond = Uint8Array.from([0, 1, 0, 1, 0, 0, 1]);
    const src = f64([10, 20, 30, 40, 50, 60, 70]);
    expectSeries(ta.valuewhen(cond, src), [NaN, 20, 20, 40, 40, 40, 70]);
    expectSeries(ta.valuewhen(cond, src, 1), [NaN, NaN, NaN, 20, 20, 20, 40]);
    expectSeries(ta.valuewhen(cond, src, 2), [NaN, NaN, NaN, NaN, NaN, NaN, 20]);
  });

  it('elementwise math is NaN-propagating; div by zero is NaN', () => {
    const a = f64([1, -2, NaN, 4]);
    expectSeries(ta.add(a, 1), [2, -1, NaN, 5]);
    expectSeries(ta.add(a, f64([10, 20, 30, 40])), [11, 18, NaN, 44]);
    expectSeries(ta.sub(a, 1), [0, -3, NaN, 3]);
    expectSeries(ta.mul(a, 2), [2, -4, NaN, 8]);
    expectSeries(ta.div(a, 2), [0.5, -1, NaN, 2]);
    expectSeries(ta.div(f64([1, 2]), f64([0, 4])), [NaN, 0.5]);
    expectSeries(ta.abs(a), [1, 2, NaN, 4]);
    expectSeries(ta.neg(a), [-1, 2, NaN, -4]);
    expectSeries(ta.max(a, 0), [1, 0, NaN, 4]);
    expectSeries(ta.min(a, 0), [0, -2, NaN, 0]);
    expectSeries(ta.max(a, f64([2, -5, 1, 4])), [2, -2, NaN, 4]);
    expectSeries(ta.nz(a), [1, -2, 0, 4]);
    expectSeries(ta.nz(a, 9), [1, -2, 9, 4]);
    expectSeries(ta.fill(3, 7), [7, 7, 7]);
    expect(ta.fill(0, 1).length).toBe(0);
    expect(ta.fill(-3, 1).length).toBe(0);
  });

  it('source builds price series and returns a fresh copy', () => {
    const c: CandleArrays = {
      t: f64([1, 2]), o: f64([10, 20]), h: f64([14, 26]), l: f64([8, 18]), c: f64([12, 22]), v: f64([100, 200]),
      length: 2, intervalSec: 60, tz: 'UTC',
    };
    expectSeries(ta.source(c, 'open'), [10, 20]);
    expectSeries(ta.source(c, 'high'), [14, 26]);
    expectSeries(ta.source(c, 'low'), [8, 18]);
    expectSeries(ta.source(c, 'close'), [12, 22]);
    expectSeries(ta.source(c, 'volume'), [100, 200]);
    expectSeries(ta.source(c, 'hl2'), [11, 22]);
    expectSeries(ta.source(c, 'hlc3'), [34 / 3, 66 / 3]);
    expectSeries(ta.source(c, 'ohlc4'), [44 / 4, 86 / 4]);
    const cl = ta.source(c, 'close');
    cl[0] = 999;
    expect(c.c[0]).toBe(12); // mutation of the result must not corrupt the candles
    // @ts-expect-error unknown name must not throw and must not silently substitute a price
    expect(ta.source(c, 'bogus').every(Number.isNaN)).toBe(true);
  });

  it('tr: bar 0 is high-low; gaps use the previous close', () => {
    const h = f64([10, 12, 9]);
    const l = f64([8, 11, 7]);
    const c = f64([9, 11.5, 8]);
    // bar1: max(1, |12-9|, |11-9|) = 3 ; bar2: max(2, |9-11.5|, |7-11.5|) = 4.5
    expectSeries(ta.tr(h, l, c), [2, 3, 4.5]);
  });

  it('pivothigh / pivotlow are emitted on the confirmation bar', () => {
    //            0  1  2  3  4  5  6  7  8
    const h = f64([1, 3, 2, 1, 5, 4, 3, 6, 2]);
    const out = ta.pivothigh(h, 1, 2);
    // pivot at index 1 (3 > 1 and > 2,1) confirmed at 3; pivot at 4 (5 > 1 and > 4,3) confirmed at 6
    // index 7 (6) needs 2 right bars -> only 1 exists, not yet confirmed
    expectSeries(out, [NaN, NaN, NaN, 3, NaN, NaN, 5, NaN, NaN]);
    const l = f64([5, 3, 4, 5, 2, 3, 4, 1, 3]);
    expectSeries(ta.pivotlow(l, 1, 2), [NaN, NaN, NaN, 3, NaN, NaN, 2, NaN, NaN]);
    // a flat top is confirmed once, on its last bar
    expectSeries(ta.pivothigh(f64([1, 5, 5, 1, 1]), 1, 1), [NaN, NaN, NaN, 5, NaN]);
  });
});

describe('ta: NaN handling', () => {
  it('windowed functions are NaN only while a NaN is inside the window', () => {
    expectSeries(ta.sma(f64([1, 2, NaN, 4, 5, 6]), 2), [NaN, 1.5, NaN, NaN, 4.5, 5.5]);
    expectSeries(ta.sum(f64([1, 2, NaN, 4, 5, 6]), 2), [NaN, 3, NaN, NaN, 9, 11]);
    expectSeries(ta.highest(f64([1, 5, NaN, 2, 3, 1]), 2), [NaN, 5, NaN, NaN, 3, 3]);
    expectSeries(ta.lowest(f64([1, 5, NaN, 2, 3, 1]), 2), [NaN, 1, NaN, NaN, 2, 1]);
    expectSeries(ta.wma(f64([1, 2, NaN, 4, 5]), 2), [NaN, 5 / 3, NaN, NaN, (4 + 10) / 3]);
    const sd = ta.stdev(f64([1, 3, NaN, 5, 9]), 2);
    expectSeries(sd, [NaN, 1, NaN, NaN, 2]);
  });

  it('recursive functions re-seed after a gap and never carry a stale value', () => {
    const x = f64([1, 2, 3, NaN, 10, 20, 30, 40]);
    // seed at idx2 = 2; NaN at 3; then three fresh values 10,20,30 -> seed 20 at idx6; then .5*40+.5*20 = 30
    expectSeries(ta.ema(x, 3), [NaN, NaN, 2, NaN, NaN, NaN, 20, 30]);
    // rma len 3 (alpha 1/3) after the same gap: seed 20, then (40 + 2*20)/3
    expectSeries(ta.rma(x, 3), [NaN, NaN, 2, NaN, NaN, NaN, 20, 80 / 3]);
  });

  it('leading NaNs delay the seed (ema of an indicator output)', () => {
    const x = f64([NaN, NaN, 2, 4, 6, 8]);
    expectSeries(ta.ema(x, 3), [NaN, NaN, NaN, NaN, 4, 6]);
  });

  it('an Infinity input behaves like NaN and does not poison later sums', () => {
    const x = f64([1, 2, Infinity, 4, 5, 6, 7]);
    expectSeries(ta.sma(x, 2), [NaN, 1.5, NaN, NaN, 4.5, 5.5, 6.5]);
    expectSeries(ta.sum(x, 2), [NaN, 3, NaN, NaN, 9, 11, 13]);
    // Infinity is skipped like NaN: seed = (1+2)/2 = 1.5 at idx 2, then 2/3*3 + 1/3*1.5 = 2.5
    expectSeries(ta.ema(f64([Infinity, 1, 2, 3]), 2), [NaN, NaN, 1.5, 2.5]);
  });

  it('rolling sums stay accurate after a huge value leaves the window', () => {
    const x = new Float64Array(40).fill(0.1);
    x[3] = 1e12;
    const s = ta.sum(x, 3);
    for (let i = 6; i < 40; i++) expect(Math.abs(s[i] - 0.3), `i=${i}`).toBeLessThan(1e-9);
    const m = ta.sma(x, 3);
    expect(Math.abs(m[39] - 0.1)).toBeLessThan(1e-9);
  });

  it('rolling sums match a naive re-sum on random data of mixed magnitude', () => {
    const rnd = lcg(7);
    const x = new Float64Array(3000);
    for (let i = 0; i < x.length; i++) x[i] = (rnd() - 0.5) * Math.pow(10, Math.floor(rnd() * 8));
    for (const L of [1, 2, 7, 50]) {
      const got = ta.sum(x, L);
      for (let i = L - 1; i < x.length; i++) {
        let s = 0;
        for (let j = i - L + 1; j <= i; j++) s += x[j];
        expect(Math.abs(got[i] - s)).toBeLessThanOrEqual(1e-9 * Math.max(1, Math.abs(s)) + 1e-6);
      }
    }
  });
});

describe('ta: parameter edge cases (never throw)', () => {
  const x = f64([1, 2, 3, 4, 5, 6, 7, 8]);
  it('len < 1, NaN len or src shorter than len => all NaN', () => {
    for (const fn of [ta.sma, ta.ema, ta.rma, ta.wma, ta.hma, ta.stdev, ta.highest, ta.lowest, ta.sum, ta.rsi, ta.cci]) {
      for (const L of [0, -1, NaN, Infinity, 9, 1000]) {
        const out = fn(x, L);
        expect(out.length).toBe(x.length);
        expect(out.every(Number.isNaN), `${fn.name}(${L})`).toBe(true);
      }
    }
    expect(ta.change(x, 0).every(Number.isNaN)).toBe(true);
    expect(ta.change(x, 99).every(Number.isNaN)).toBe(true);
    expect(ta.vwma(x, x, 0).every(Number.isNaN)).toBe(true);
  });

  it('fractional len is floored', () => {
    expectSeries(ta.sma(x, 2.9), Array.from(ta.sma(x, 2)));
    expectSeries(ta.ema(x, 2.9), Array.from(ta.ema(x, 2)));
  });

  it('empty input gives empty output', () => {
    const e = new Float64Array(0);
    expect(ta.sma(e, 3).length).toBe(0);
    expect(ta.ema(e, 3).length).toBe(0);
    expect(ta.highest(e, 3).length).toBe(0);
    expect(ta.cum(e).length).toBe(0);
    expect(ta.crossover(e, 1).length).toBe(0);
    expect(ta.rsi(e, 14).length).toBe(0);
    expect(ta.macd(e, 12, 26, 9).hist.length).toBe(0);
    expect(ta.supertrend(e, e, e, 10, 3).line.length).toBe(0);
    expect(ta.vwap(e, e, e, e, e, 'UTC').length).toBe(0);
    expect(ta.pivothigh(e, 2, 2).length).toBe(0);
  });

  it('pivot with invalid left/right gives all NaN', () => {
    expect(ta.pivothigh(x, -1, 2).every(Number.isNaN)).toBe(true);
    expect(ta.pivotlow(x, 2, NaN).every(Number.isNaN)).toBe(true);
  });

  it('valuewhen with negative nth gives all NaN', () => {
    expect(ta.valuewhen(new Uint8Array(8).fill(1), x, -1).every(Number.isNaN)).toBe(true);
  });
});

describe('ta: RSI', () => {
  // The 33-close sample (4-decimal prices) from the StockCharts ChartSchool "RSI" worked example (14-period) and the 19 RSI
  // values published alongside it. Both were recalled from memory; that every published value is reproduced to 2 decimals
  // is itself strong confirmation of the data and of ta.rsi. The independent Wilder reference below is the second guard.
  const closes = [
    44.3389, 44.0902, 44.1497, 43.6124, 44.3278, 44.8264, 45.0955, 45.4245, 45.8433, 46.0826, 45.8931, 46.0328, 45.614,
    46.282, 46.282, 46.0028, 46.0328, 46.4116, 46.2222, 45.6439, 46.2122, 46.2521, 45.7137, 46.4515, 45.7835, 45.3548,
    44.0288, 44.1783, 44.2181, 44.5672, 43.4205, 42.6628, 43.1314,
  ];
  const published = [
    70.53, 66.32, 66.55, 69.41, 66.36, 57.97, 62.93, 63.26, 56.06, 62.38, 54.71, 50.42, 39.99, 41.46, 41.87, 45.46,
    37.3, 33.08, 37.77,
  ];

  it('matches the published StockCharts values to 2 decimals (first value at the 15th close)', () => {
    const out = ta.rsi(f64(closes), 14);
    for (let i = 0; i < 14; i++) expect(out[i]).toBeNaN();
    expect(published.length).toBe(19);
    published.forEach((p, k) => expect(out[14 + k].toFixed(2), `RSI #${k + 1}`).toBe(p.toFixed(2)));
  });

  it('matches an independent Wilder reference to 1e-9 on the same data and on random data', () => {
    close(ta.rsi(f64(closes), 14), refRSI(closes, 14));
    const c = makeCandles(500);
    for (const L of [2, 5, 14, 30]) close(ta.rsi(c.c, L), refRSI(c.c, L));
  });

  it('monotone rise gives 100, monotone fall gives 0, bounded in [0,100]', () => {
    expect(ta.rsi(f64([1, 2, 3, 4, 5, 6]), 3)[5]).toBe(100);
    expect(ta.rsi(f64([6, 5, 4, 3, 2, 1]), 3)[5]).toBe(0);
    const out = ta.rsi(makeCandles(500, { seed: 5 }).c, 14);
    for (const v of out) if (!Number.isNaN(v)) expect(v >= 0 && v <= 100).toBe(true);
  });
});

describe('ta: composite indicators vs independent naive references (500 pseudo-random bars, tol 1e-9)', () => {
  const c = makeCandles(500, { seed: 2024 });

  it('sma / ema / rma / stdev / highest / lowest', () => {
    for (const L of [1, 3, 14, 50]) {
      close(ta.sma(c.c, L), refSMA(c.c, L));
      close(ta.ema(c.c, L), refEMA(c.c, L));
      close(ta.rma(c.c, L), refRMA(c.c, L));
      close(ta.stdev(c.c, L), refStdev(c.c, L));
      close(ta.highest(c.h, L), refHighest(c.h, L));
      close(ta.lowest(c.l, L), refLowest(c.l, L));
    }
  });

  it('macd (12,26,9) and a non-standard setting', () => {
    for (const [f, s, g] of [[12, 26, 9], [5, 35, 5]]) {
      const got = ta.macd(c.c, f, s, g);
      const ref = refMACD(c.c, f, s, g);
      close(got.macd, ref.macd);
      close(got.signal, ref.signal);
      close(got.hist, ref.hist);
    }
    const m = ta.macd(c.c, 12, 26, 9);
    expect(m.macd.findIndex((v) => !Number.isNaN(v))).toBe(25); // slow-1
    expect(m.signal.findIndex((v) => !Number.isNaN(v))).toBe(33); // slow-1 + signal-1
  });

  it('bollinger bands (20, 2) and (10, 1.5)', () => {
    for (const [L, mu] of [[20, 2], [10, 1.5]]) {
      const got = ta.bb(c.c, L, mu);
      const ref = refBB(c.c, L, mu);
      close(got.basis, ref.basis);
      close(got.upper, ref.upper);
      close(got.lower, ref.lower);
    }
  });

  it('atr / tr', () => {
    close(ta.tr(c.h, c.l, c.c), refATR(c.h, c.l, c.c, 1)); // atr(1) == tr
    for (const L of [1, 7, 14, 50]) close(ta.atr(c.h, c.l, c.c, L), refATR(c.h, c.l, c.c, L));
  });

  it('stochastic (14,1,3), (14,3,3), (5,3,3)', () => {
    for (const [k, sm, d] of [[14, 1, 3], [14, 3, 3], [5, 3, 3]]) {
      const got = ta.stoch(c.h, c.l, c.c, k, sm, d);
      const ref = refStoch(c.h, c.l, c.c, k, sm, d);
      close(got.k, ref.k);
      close(got.d, ref.d);
      for (const v of got.k) if (!Number.isNaN(v)) expect(v >= -1e-9 && v <= 100 + 1e-9).toBe(true);
    }
    // flat window (HH == LL) => NaN, not 0/0 garbage
    const flat = f64([5, 5, 5, 5]);
    expect(ta.stoch(flat, flat, flat, 3, 1, 1).k.every(Number.isNaN)).toBe(true);
  });

  it('adx / +DI / -DI (14) and (7)', () => {
    for (const L of [7, 14]) {
      const got = ta.adx(c.h, c.l, c.c, L);
      const ref = refADX(c.h, c.l, c.c, L);
      close(got.plusDI, ref.plusDI);
      close(got.minusDI, ref.minusDI);
      close(got.adx, ref.adx);
    }
    const a = ta.adx(c.h, c.l, c.c, 14);
    expect(a.adx.findIndex((v) => !Number.isNaN(v))).toBe(27); // 2*len - 1
    expect(a.plusDI.findIndex((v) => !Number.isNaN(v))).toBe(14);
    for (const v of a.adx) if (!Number.isNaN(v)) expect(v >= 0 && v <= 100).toBe(true);
  });

  it('cci / obv / mfi', () => {
    const tp = ta.source(c, 'hlc3');
    close(ta.cci(tp, 20), refCCI(tp, 20));
    close(ta.cci(c.c, 7), refCCI(c.c, 7));
    close(ta.obv(c.c, c.v), refOBV(c.c, c.v)); // integer volumes => exact sums
    close(ta.mfi(c.h, c.l, c.c, c.v, 14), refMFI(c.h, c.l, c.c, c.v, 14), 1e-9);
    close(ta.mfi(c.h, c.l, c.c, c.v, 5), refMFI(c.h, c.l, c.c, c.v, 5), 1e-9);
  });

  it('supertrend (10,3) and (7,2) incl. direction', () => {
    for (const [L, mu] of [[10, 3], [7, 2], [3, 1]]) {
      const got = ta.supertrend(c.h, c.l, c.c, L, mu);
      const ref = refSupertrend(c.h, c.l, c.c, L, mu);
      close(got.line, ref.line);
      close(got.dir, ref.dir, 0);
      for (const d of got.dir) if (!Number.isNaN(d)) expect(d === 1 || d === -1).toBe(true);
    }
    const st = ta.supertrend(c.h, c.l, c.c, 10, 3);
    // there must be both trend directions on 500 random bars, otherwise the test proves little
    expect(st.dir.some((d) => d === 1)).toBe(true);
    expect(st.dir.some((d) => d === -1)).toBe(true);
    // uptrend line sits below the close, downtrend line above (the line is a stop on the correct side)
    for (let i = 0; i < c.length; i++) {
      if (st.dir[i] === 1) expect(st.line[i]).toBeLessThan(c.c[i] + 1e-9);
      if (st.dir[i] === -1) expect(st.line[i]).toBeGreaterThan(c.c[i] - 1e-9);
    }
  });

  it('supertrend starts in a down-trend on the first valid ATR bar and flips on a close through the band', () => {
    // flat-ish then a strong rally: must flip to up
    const n = 40;
    const h = new Float64Array(n);
    const l = new Float64Array(n);
    const cl = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const base = i < 20 ? 100 : 100 + (i - 19) * 6;
      cl[i] = base;
      h[i] = base + 1;
      l[i] = base - 1;
    }
    const st = ta.supertrend(h, l, cl, 5, 2);
    expect(st.dir[4]).toBe(-1);
    expect(st.dir[n - 1]).toBe(1);
  });

  it('pivots match a brute-force reference, including ties (prices rounded to 0.5)', () => {
    const q = makeCandles(500, { seed: 99 });
    const hh = q.h.map((v) => Math.round(v * 2) / 2);
    const ll = q.l.map((v) => Math.round(v * 2) / 2);
    for (const [lf, rt] of [[1, 1], [3, 2], [5, 5], [0, 3], [4, 0]]) {
      close(ta.pivothigh(hh, lf, rt), refPivot(hh, lf, rt, true), 0);
      close(ta.pivotlow(ll, lf, rt), refPivot(ll, lf, rt, false), 0);
    }
    expect(ta.pivothigh(hh, 3, 3).some((v) => !Number.isNaN(v))).toBe(true);
  });
});

describe('ta: vwap', () => {
  it('hand-computed: two sessions in Asia/Kolkata, resets at local midnight', () => {
    // 5-minute bars at 23:50, 23:55 (Jan 1) and 00:00, 00:05 (Jan 2) IST  == 18:20, 18:25, 18:30, 18:35 UTC
    const t0 = Date.UTC(2024, 0, 1, 18, 20) / 1000;
    const t = f64([0, 300, 600, 900].map((d) => t0 + d));
    const h = f64([12, 13, 20, 18]);
    const l = f64([6, 11, 10, 14]);
    const c = f64([9, 12, 15, 16]);
    const v = f64([10, 30, 5, 15]);
    // hlc3: 9, 12, 15, 16.   s1: (90)/10 = 9 ; (90+360)/40 = 11.25.   s2 resets: 15 ; (75+240)/20 = 15.75
    expectSeries(ta.vwap(t, h, l, c, v, 'Asia/Kolkata'), [9, 11.25, 15, 15.75]);
    // the very same bars in UTC are ONE session: (450+75)/45 ; (525+240)/60
    expectSeries(ta.vwap(t, h, l, c, v, 'UTC'), [9, 11.25, 525 / 45, 12.75]);
  });

  it('matches a per-bar Intl reference on 500 bars spanning 3 IST days', () => {
    const t0 = Date.UTC(2024, 0, 1, 6, 30) / 1000; // 12:00 IST
    const q = makeCandles(500, { seed: 31, t0, tz: 'Asia/Kolkata' });
    const got = ta.vwap(q.t, q.h, q.l, q.c, q.v, 'Asia/Kolkata');
    close(got, refVWAP(q.t, q.h, q.l, q.c, q.v, 'Asia/Kolkata'));
    // sanity: first bar of every IST day equals its own hlc3
    const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' });
    let prev = '';
    let resets = 0;
    for (let i = 0; i < q.length; i++) {
      const k = f.format(new Date(q.t[i] * 1000));
      if (k !== prev) {
        resets++;
        expect(got[i]).toBeCloseTo((q.h[i] + q.l[i] + q.c[i]) / 3, 9);
        prev = k;
      }
    }
    expect(resets).toBeGreaterThanOrEqual(3);
  });

  it('matches the Intl reference across a full year of hourly bars in DST and non-DST zones', () => {
    const t0 = Date.UTC(2024, 0, 1) / 1000;
    const q = makeCandles(24 * 366, { seed: 77, t0, intervalSec: 3600 });
    for (const tz of ['UTC', 'Asia/Kolkata', 'America/New_York', 'Europe/London', 'Australia/Lord_Howe', 'Asia/Kathmandu', 'Pacific/Auckland']) {
      const got = ta.vwap(q.t, q.h, q.l, q.c, q.v, tz);
      expect(maxAbsDiff(got, refVWAP(q.t, q.h, q.l, q.c, q.v, tz)), tz).toBeLessThanOrEqual(1e-9);
    }
  });

  it('matches the Intl reference on sparse (daily and 4h) bars across DST changes', () => {
    for (const step of [86400, 14400, 21600 * 2]) {
      const t0 = Date.UTC(2023, 2, 1) / 1000;
      const q = makeCandles(900, { seed: 78, t0, intervalSec: step });
      for (const tz of ['America/New_York', 'Europe/Berlin']) {
        expect(maxAbsDiff(ta.vwap(q.t, q.h, q.l, q.c, q.v, tz), refVWAP(q.t, q.h, q.l, q.c, q.v, tz)), `${tz}/${step}`).toBeLessThanOrEqual(1e-9);
      }
    }
  });

  it('resets exactly at local midnight when the UTC offset changes (New York, 2024-03-10)', () => {
    // NY local midnight Mar 10 = 05:00Z (EST); Mar 11 = 04:00Z (EDT, after the 02:00 spring-forward)
    const t0 = Date.UTC(2024, 2, 10, 3, 0) / 1000;
    const n = 30;
    const t = new Float64Array(n);
    for (let i = 0; i < n; i++) t[i] = t0 + i * 3600;
    const flat = new Float64Array(n).fill(10);
    const v = new Float64Array(n).fill(1);
    const px = Float64Array.from({ length: n }, (_, i) => 10 + i); // vwap of a rising price shows resets as drops
    const out = ta.vwap(t, px, px, px, v, 'America/New_York');
    void flat;
    // bar0 (03:00Z) and bar1 (04:00Z) are Mar 9 22:00/23:00 local; bar2 (05:00Z) = Mar 10 00:00 local => reset
    expect(out[2]).toBe(px[2]);
    expect(out[1]).toBeLessThan(px[1]);
    // Mar 11 00:00 local = 04:00Z Mar 11 => bar index (24 + 1) = 25  (t0=03:00Z Mar10 -> 04:00Z Mar 11 is +25h)
    expect(out[25]).toBe(px[25]);
    expect(out[24]).toBeLessThan(px[24]);
  });

  it('NaN bars are skipped without resetting; zero cumulative volume gives NaN; bad tz falls back to UTC', () => {
    const t = f64([1_700_000_000, 1_700_000_300, 1_700_000_600, 1_700_000_900]);
    const out = ta.vwap(t, f64([2, NaN, 4, 4]), f64([2, 2, 4, 4]), f64([2, 2, 4, 4]), f64([1, 1, 1, 0]), 'UTC');
    expectSeries(out, [2, NaN, 3, 3]);
    const zero = ta.vwap(t, f64([1, 1, 1, 1]), f64([1, 1, 1, 1]), f64([1, 1, 1, 1]), f64([0, 0, 0, 0]), 'UTC');
    expect(zero.every(Number.isNaN)).toBe(true);
    const q = makeCandles(50);
    expect(sameSeries(ta.vwap(q.t, q.h, q.l, q.c, q.v, 'Not/AZone'), ta.vwap(q.t, q.h, q.l, q.c, q.v, 'UTC'))).toBe(true);
  });
});

// ───────────────────────────── causality / purity over EVERY ta function ─────────────────────────────

type Fn = (c: CandleArrays, L: number) => ArrayLike<number>[];
const CASES: Record<keyof typeof ta, Fn> = {
  sma: (c, L) => [ta.sma(c.c, L)],
  ema: (c, L) => [ta.ema(c.c, L)],
  rma: (c, L) => [ta.rma(c.c, L)],
  wma: (c, L) => [ta.wma(c.c, L)],
  hma: (c, L) => [ta.hma(c.c, L)],
  vwma: (c, L) => [ta.vwma(c.c, c.v, L)],
  stdev: (c, L) => [ta.stdev(c.c, L)],
  highest: (c, L) => [ta.highest(c.h, L)],
  lowest: (c, L) => [ta.lowest(c.l, L)],
  sum: (c, L) => [ta.sum(c.v, L)],
  change: (c, L) => [ta.change(c.c, L)],
  cum: (c) => [ta.cum(c.c)],
  crossover: (c, L) => [ta.crossover(ta.sma(c.c, L), ta.ema(c.c, L + 3)), ta.crossover(c.c, 100)],
  crossunder: (c, L) => [ta.crossunder(ta.sma(c.c, L), ta.ema(c.c, L + 3)), ta.crossunder(c.c, 100)],
  barssince: (c, L) => [ta.barssince(ta.crossover(ta.sma(c.c, L), ta.ema(c.c, L + 3)))],
  valuewhen: (c, L) => [
    ta.valuewhen(ta.crossover(ta.sma(c.c, L), ta.ema(c.c, L + 3)), c.c),
    ta.valuewhen(ta.crossunder(ta.sma(c.c, L), ta.ema(c.c, L + 3)), c.h, 1),
  ],
  add: (c) => [ta.add(c.c, c.o), ta.add(c.c, 3)],
  sub: (c) => [ta.sub(c.c, c.o), ta.sub(c.c, 3)],
  mul: (c) => [ta.mul(c.c, c.o), ta.mul(c.c, 3)],
  div: (c) => [ta.div(c.c, c.o), ta.div(c.c, 3)],
  abs: (c) => [ta.abs(ta.sub(c.c, c.o))],
  max: (c) => [ta.max(c.c, c.o), ta.max(c.c, 100)],
  min: (c) => [ta.min(c.c, c.o), ta.min(c.c, 100)],
  neg: (c) => [ta.neg(c.c)],
  nz: (c) => [ta.nz(ta.sma(c.c, 5)), ta.nz(ta.sma(c.c, 5), 7)],
  fill: (c) => [ta.fill(c.length, 3)],
  source: (c) => [ta.source(c, 'open'), ta.source(c, 'hl2'), ta.source(c, 'hlc3'), ta.source(c, 'ohlc4'), ta.source(c, 'volume')],
  tr: (c) => [ta.tr(c.h, c.l, c.c)],
  atr: (c, L) => [ta.atr(c.h, c.l, c.c, L)],
  rsi: (c, L) => [ta.rsi(c.c, L)],
  macd: (c, L) => {
    const m = ta.macd(c.c, L, L * 2 + 1, Math.max(2, Math.floor(L / 2)));
    return [m.macd, m.signal, m.hist];
  },
  bb: (c, L) => {
    const b = ta.bb(c.c, L, 2);
    return [b.basis, b.upper, b.lower];
  },
  stoch: (c, L) => {
    const s = ta.stoch(c.h, c.l, c.c, L, 3, 3);
    return [s.k, s.d];
  },
  adx: (c, L) => {
    const a = ta.adx(c.h, c.l, c.c, L);
    return [a.plusDI, a.minusDI, a.adx];
  },
  cci: (c, L) => [ta.cci(c.c, L)],
  obv: (c) => [ta.obv(c.c, c.v)],
  mfi: (c, L) => [ta.mfi(c.h, c.l, c.c, c.v, L)],
  supertrend: (c, L) => {
    const s = ta.supertrend(c.h, c.l, c.c, L, 3);
    return [s.line, s.dir];
  },
  vwap: (c) => [ta.vwap(c.t, c.h, c.l, c.c, c.v, c.tz)],
  pivothigh: (c, L) => [ta.pivothigh(c.h, L, 3)],
  pivotlow: (c, L) => [ta.pivotlow(c.l, L, 3)],
};

/** candles with NaN gaps in several fields to make sure causality also holds around missing data */
function gapped(c: CandleArrays): CandleArrays {
  const g = headCandles(c, c.length);
  g.c[30] = NaN;
  g.c[31] = NaN;
  g.h[200] = NaN;
  g.l[201] = NaN;
  g.v[340] = NaN;
  g.o[60] = NaN;
  return g;
}

describe('ta: causality (no repainting) for EVERY function', () => {
  const t0 = Date.UTC(2024, 0, 1, 12, 0) / 1000 - ((Date.UTC(2024, 0, 1, 12, 0) / 1000) % 300);
  const clean = makeCandles(500, { seed: 4242, t0, tz: 'Asia/Kolkata' });
  const gaps = gapped(makeCandles(500, { seed: 4243, t0, tz: 'Asia/Kolkata' }));

  it('every key of `ta` has a causality case', () => {
    expect(Object.keys(CASES).sort()).toEqual(Object.keys(ta).sort());
  });

  for (const [label, data] of [['clean', clean], ['with NaN gaps', gaps]] as const) {
    for (const name of Object.keys(CASES) as (keyof typeof ta)[]) {
      for (const L of [3, 14]) {
        it(`${name}(L=${L}) first-k prefix is identical [${label}]`, () => {
          const full = CASES[name](data, L);
          for (const k of [50, 120, 333]) {
            const part = CASES[name](headCandles(data, k), L);
            expect(part.length).toBe(full.length);
            for (let s = 0; s < full.length; s++) {
              expect(part[s].length, `${name} output ${s} length`).toBe(k);
              const d = firstDiff(part[s], Array.prototype.slice.call(full[s], 0, k));
              expect(d, `${name}[${s}] differs at bar ${d} with k=${k}`).toBe(-1);
            }
          }
        });
      }
    }
  }

  it('no function mutates its inputs', () => {
    for (const name of Object.keys(CASES) as (keyof typeof ta)[]) {
      const c = makeCandles(200, { seed: 9 });
      const snap = [c.t, c.o, c.h, c.l, c.c, c.v].map((a) => a.slice());
      CASES[name](c, 7);
      [c.t, c.o, c.h, c.l, c.c, c.v].forEach((a, i) => expect(sameSeries(a, snap[i]), `${name} mutated input ${i}`).toBe(true));
    }
  });

  it('every function copes with junk length parameters without throwing', () => {
    const c = makeCandles(60, { seed: 3 });
    for (const name of Object.keys(CASES) as (keyof typeof ta)[]) {
      for (const L of [0, -5, NaN, Infinity, 2.5, 1e9]) {
        expect(() => CASES[name](c, L), `${name}(${L})`).not.toThrow();
      }
    }
  });
});

describe('ta: performance sanity', () => {
  it('every ta function handles 20 000 bars quickly', () => {
    const c = makeCandles(20000, { seed: 1 });
    const times: [string, number][] = [];
    for (const name of Object.keys(CASES) as (keyof typeof ta)[]) {
      CASES[name](c, 20); // warm
      const t0 = performance.now();
      const reps = 3;
      for (let r = 0; r < reps; r++) CASES[name](c, 20);
      times.push([name, (performance.now() - t0) / reps]);
    }
    times.sort((a, b) => b[1] - a[1]);
    console.log('ta slowest (ms, 20k bars):', times.slice(0, 5).map(([n, t]) => `${n}=${t.toFixed(1)}`).join(' '));
    expect(times[0][1]).toBeLessThan(60);
  });
});

// keep helper imports used even if a suite above is edited
void NaNs;
void refRMA;
