import { describe, expect, it } from 'vitest';
import { BUILTIN_INDICATORS, computeIndicator, defaultInputs, getBuiltin } from './registry';
import { parabolicSar } from './builtin/trend';
import { aroon } from './builtin/momentum';
import { f64, firstDiff, headCandles, makeCandles, maxAbsDiff } from './testdata';
import {
  refADX, refATR, refBB, refCCI, refEMA, refHighest, refLowest, refMACD, refMFI, refOBV, refRSI, refSMA, refStdev,
  refStoch, refSupertrend, refVWAP,
} from './testref';
import type { CandleArrays, IndicatorDef, IndicatorResult, InputValues, Plot } from './types';

const T = 1e-9;
const c500 = makeCandles(500, { seed: 777, t0: Date.UTC(2024, 0, 1, 6, 30) / 1000, tz: 'Asia/Kolkata' });

const run = (id: string, c: CandleArrays = c500, inputs: Partial<InputValues> = {}): IndicatorResult =>
  computeIndicator(getBuiltin(id)!, c, inputs);
const plot = (r: IndicatorResult, id: string): Plot => {
  const p = r.plots.find((x) => x.id === id);
  if (!p) throw new Error(`plot ${id} missing; have ${r.plots.map((x) => x.id)}`);
  return p;
};
const close = (a: ArrayLike<number>, b: ArrayLike<number>, tol = T) => {
  const d = maxAbsDiff(a, b);
  expect(d, `max abs diff ${d}`).toBeLessThanOrEqual(tol);
};
const series = (a: ArrayLike<number>, exp: number[], tol = 1e-9) => {
  expect(a.length).toBe(exp.length);
  for (let i = 0; i < exp.length; i++) {
    if (Number.isNaN(exp[i])) expect(a[i], `index ${i} should be NaN`).toBeNaN();
    else expect(Math.abs(a[i] - exp[i]), `index ${i}: ${a[i]} vs ${exp[i]}`).toBeLessThanOrEqual(tol);
  }
};
const hlc3 = Float64Array.from(c500.c, (_, i) => (c500.h[i] + c500.l[i] + c500.c[i]) / 3);
const hl2 = Float64Array.from(c500.c, (_, i) => (c500.h[i] + c500.l[i]) / 2);

function refWMA(x: ArrayLike<number>, len: number): number[] {
  const out = new Array<number>(x.length).fill(NaN);
  for (let i = len - 1; i < x.length; i++) {
    let num = 0;
    for (let j = 0; j < len; j++) num += x[i - len + 1 + j] * (j + 1);
    out[i] = num / ((len * (len + 1)) / 2);
  }
  return out;
}

describe('overlay indicators: values vs independent references', () => {
  it('sma / ema / wma / hma / vwma (defaults and custom length)', () => {
    close(plot(run('sma'), 'ma').data, refSMA(c500.c, 20));
    close(plot(run('sma', c500, { length: 7, source: 'high' }), 'ma').data, refSMA(c500.h, 7));
    close(plot(run('ema'), 'ma').data, refEMA(c500.c, 20));
    close(plot(run('ema', c500, { length: 50, source: 'hl2' }), 'ma').data, refEMA(hl2, 50));
    close(plot(run('wma'), 'ma').data, refWMA(c500.c, 20));
    // hma(21): wma(2*wma(10) - wma(21), round(sqrt(21)) = 5)
    const w10 = refWMA(c500.c, 10);
    const w21 = refWMA(c500.c, 21);
    const raw = w10.map((v, i) => 2 * v - w21[i]);
    close(plot(run('hma'), 'ma').data, refWMA(raw, 5));
    // vwma(20)
    const exp = new Array<number>(500).fill(NaN);
    for (let i = 19; i < 500; i++) {
      let pv = 0;
      let vv = 0;
      for (let j = i - 19; j <= i; j++) {
        pv += c500.c[j] * c500.v[j];
        vv += c500.v[j];
      }
      exp[i] = pv / vv;
    }
    close(plot(run('vwma'), 'ma').data, exp);
  });

  it('vwap matches the per-bar Intl reference and resets at IST midnight', () => {
    const r = run('vwap');
    close(plot(r, 'vwap').data, refVWAP(c500.t, c500.h, c500.l, c500.c, c500.v, 'Asia/Kolkata'));
    // the same candles interpreted in UTC give a different curve => tz is really used
    const utc = computeIndicator(getBuiltin('vwap')!, { ...c500, tz: 'UTC' });
    expect(maxAbsDiff(plot(r, 'vwap').data, plot(utc, 'vwap').data)).toBeGreaterThan(1e-6);
  });

  it('bbands: basis/upper/lower + fill', () => {
    const r = run('bbands');
    const ref = refBB(c500.c, 20, 2);
    close(plot(r, 'basis').data, ref.basis);
    close(plot(r, 'upper').data, ref.upper);
    close(plot(r, 'lower').data, ref.lower);
    expect(r.fills).toHaveLength(1);
    expect(r.fills![0]).toMatchObject({ a: 'upper', b: 'lower' });
    const r2 = run('bbands', c500, { length: 10, mult: 1.5, source: 'hlc3' });
    close(plot(r2, 'upper').data, refBB(hlc3, 10, 1.5).upper);
  });

  it('keltner: EMA basis +/- mult * ATR', () => {
    const r = run('keltner');
    const ema = refEMA(c500.c, 20);
    const atr = refATR(c500.h, c500.l, c500.c, 10);
    close(plot(r, 'basis').data, ema);
    close(plot(r, 'upper').data, ema.map((v, i) => v + 2 * atr[i]));
    close(plot(r, 'lower').data, ema.map((v, i) => v - 2 * atr[i]));
    expect(r.fills![0]).toMatchObject({ a: 'upper', b: 'lower' });
  });

  it('donchian: hand-computed and vs reference', () => {
    const c: CandleArrays = { ...makeCandles(3), h: f64([3, 5, 4]), l: f64([1, 2, 0]), length: 3 };
    const r = computeIndicator(getBuiltin('donchian')!, c, { length: 2 });
    series(plot(r, 'upper').data, [NaN, 5, 5]);
    series(plot(r, 'lower').data, [NaN, 1, 0]);
    series(plot(r, 'basis').data, [NaN, 3, 2.5]);
    const r2 = run('donchian');
    close(plot(r2, 'upper').data, refHighest(c500.h, 20));
    close(plot(r2, 'lower').data, refLowest(c500.l, 20));
    expect(r2.fills![0]).toMatchObject({ a: 'upper', b: 'lower' });
  });

  it('ichimoku: tenkan/kijun/senkou vs reference, not displaced by default, optional displacement', () => {
    const mid = (len: number) => refHighest(c500.h, len).map((hh, i) => (hh + refLowest(c500.l, len)[i]) / 2);
    const r = run('ichimoku');
    const tenkan = mid(9);
    const kijun = mid(26);
    const senkouB = mid(52);
    const senkouA = tenkan.map((v, i) => (v + kijun[i]) / 2);
    close(plot(r, 'tenkan').data, tenkan);
    close(plot(r, 'kijun').data, kijun);
    close(plot(r, 'senkouA').data, senkouA);
    close(plot(r, 'senkouB').data, senkouB);
    expect(plot(r, 'senkouA').title).toContain('not displaced');
    expect(plot(r, 'senkouB').title).toContain('not displaced');
    expect(r.fills![0]).toMatchObject({ a: 'senkouA', b: 'senkouB' });
    expect(r.plots.find((p) => /chikou|lagging/i.test(p.title))).toBeUndefined(); // would need future bars

    const d = run('ichimoku', c500, { displacement: 26 });
    const a = plot(d, 'senkouA').data;
    for (let i = 0; i < 26; i++) expect(a[i]).toBeNaN();
    for (let i = 26; i < 500; i++) {
      const e = senkouA[i - 26];
      if (Number.isNaN(e)) expect(a[i]).toBeNaN();
      else expect(a[i]).toBeCloseTo(e, 9);
    }
    expect(plot(d, 'senkouA').title).not.toContain('not displaced');
    close(plot(d, 'tenkan').data, tenkan); // tenkan/kijun are never displaced
  });

  it('supertrend: up/down plots are the line split by direction', () => {
    const r = run('supertrend');
    const ref = refSupertrend(c500.h, c500.l, c500.c, 10, 3);
    const up = plot(r, 'up').data;
    const down = plot(r, 'down').data;
    let ups = 0;
    let downs = 0;
    for (let i = 0; i < 500; i++) {
      if (ref.dir[i] === 1) {
        ups++;
        expect(up[i]).toBeCloseTo(ref.line[i], 9);
        expect(down[i]).toBeNaN();
      } else if (ref.dir[i] === -1) {
        downs++;
        expect(down[i]).toBeCloseTo(ref.line[i], 9);
        expect(up[i]).toBeNaN();
      } else {
        expect(up[i]).toBeNaN();
        expect(down[i]).toBeNaN();
      }
    }
    expect(ups).toBeGreaterThan(20);
    expect(downs).toBeGreaterThan(20);
    expect(plot(r, 'up').color).not.toBe(plot(r, 'down').color);
  });

  it('psar: hand-computed trace (start .02, inc .02, max .2)', () => {
    //  bar:   0   1     2     3     4     5     6
    const h = f64([10, 11, 12, 13, 13, 8, 7]);
    const l = f64([8, 9, 10, 11, 7, 6, 5]);
    const cl = f64([9, 10.5, 11.5, 12.5, 7.5, 6.5, 5.5]);
    // bar1: close up => long, SAR0 = low0 = 8, EP = 11 -> 8.06 clamped to low0 = 8
    // bar2: EP->12, AF .04; SAR 8.06 clamped to low0 = 8
    // bar3: SAR 8 + .04*(12-8) = 8.16 (EP->13, AF .06)
    // bar4: SAR 8.16 + .06*(13-8.16) = 8.4504 > low 7 => reversal: SAR = max(high 13, EP 13) = 13, EP = 7, AF .02
    // bar5: SAR 12.88 -> clamped up to the previous highs (13); bar6 likewise 13
    const r = parabolicSar(h, l, cl, 0.02, 0.02, 0.2);
    series(r.sar, [NaN, 8, 8, 8.16, 13, 13, 13]);
    series(r.dir, [NaN, 1, 1, 1, -1, -1, -1]);
  });

  it('psar: AF ramps to the cap and a falling first move starts short', () => {
    // steadily rising highs: SAR must trail below the lows and the gap to the extreme grows with AF (capped at max)
    const n = 60;
    const h = Float64Array.from({ length: n }, (_, i) => 100 + i + 1);
    const l = Float64Array.from({ length: n }, (_, i) => 100 + i - 1);
    const cl = Float64Array.from({ length: n }, (_, i) => 100 + i);
    const r = parabolicSar(h, l, cl, 0.02, 0.02, 0.2);
    for (let i = 1; i < n; i++) {
      expect(r.dir[i]).toBe(1);
      expect(r.sar[i]).toBeLessThanOrEqual(l[i]);
      if (i > 1) expect(r.sar[i]).toBeGreaterThanOrEqual(r.sar[i - 1]);
    }
    const fall = parabolicSar(f64([10, 9]), f64([8, 7]), f64([9, 7.5]), 0.02, 0.02, 0.2);
    expect(fall.dir[1]).toBe(-1);
    expect(fall.sar[1]).toBe(10); // SAR0 = high of bar 0
  });

  it('psar: invariants on 500 random bars (SAR never inside the bar, valid trend flags, both trends occur)', () => {
    const r = parabolicSar(c500.h, c500.l, c500.c, 0.02, 0.02, 0.2);
    let flips = 0;
    for (let i = 1; i < 500; i++) {
      if (r.dir[i] === 1) expect(r.sar[i], `long bar ${i}`).toBeLessThanOrEqual(c500.l[i] + 1e-12);
      else expect(r.sar[i], `short bar ${i}`).toBeGreaterThanOrEqual(c500.h[i] - 1e-12);
      if (i > 1 && r.dir[i] !== r.dir[i - 1]) flips++;
    }
    expect(flips).toBeGreaterThan(5);
    expect(r.sar[0]).toBeNaN();
    // the indicator wraps it as circles coloured by trend
    const ind = run('psar');
    const p = plot(ind, 'sar');
    expect(p.style).toBe('circles');
    expect(p.colors).toHaveLength(500);
    for (let i = 1; i < 500; i++) expect(p.colors![i]).toBe(r.dir[i] === 1 ? '#22c55e' : '#ef4444');
  });

  it('psar restarts after a NaN gap instead of carrying state', () => {
    const q = makeCandles(80, { seed: 8 });
    q.h[40] = NaN;
    q.l[40] = NaN;
    q.c[40] = NaN;
    const r = parabolicSar(q.h, q.l, q.c, 0.02, 0.02, 0.2);
    expect(r.sar[40]).toBeNaN();
    expect(r.sar[41]).toBeNaN(); // needs two valid bars again
    expect(r.sar[42]).not.toBeNaN();
  });

  it('ma_cross: markers exactly at crossovers/crossunders of the two EMAs', () => {
    const r = run('ma_cross');
    const f = refEMA(c500.c, 9);
    const s = refEMA(c500.c, 21);
    close(plot(r, 'fast').data, f);
    close(plot(r, 'slow').data, s);
    const up: number[] = [];
    const dn: number[] = [];
    for (let i = 1; i < 500; i++) {
      if (f[i] > s[i] && f[i - 1] <= s[i - 1]) up.push(c500.t[i]);
      if (f[i] < s[i] && f[i - 1] >= s[i - 1]) dn.push(c500.t[i]);
    }
    const shapes = r.shapes!;
    expect(shapes.length).toBe(up.length + dn.length);
    expect(shapes.length).toBeGreaterThan(4);
    const gotUp = shapes.filter((x) => x.kind === 'marker' && x.shape === 'arrowUp').map((x) => (x as { t: number }).t);
    const gotDn = shapes.filter((x) => x.kind === 'marker' && x.shape === 'arrowDown').map((x) => (x as { t: number }).t);
    expect(gotUp).toEqual(up);
    expect(gotDn).toEqual(dn);
    for (const sh of shapes) {
      if (sh.kind !== 'marker') throw new Error('only markers expected');
      expect(sh.position).toBe(sh.shape === 'arrowUp' ? 'belowBar' : 'aboveBar');
    }
    // SMA flavour
    const rs = run('ma_cross', c500, { maType: 'SMA' });
    close(plot(rs, 'fast').data, refSMA(c500.c, 9));
  });
});

describe('momentum indicators: values vs independent references', () => {
  it('rsi: default and length 7, 3 hlines', () => {
    const r = run('rsi');
    close(plot(r, 'rsi').data, refRSI(c500.c, 14));
    close(plot(run('rsi', c500, { length: 7, source: 'hl2' }), 'rsi').data, refRSI(hl2, 7));
    expect(r.hlines!.map((h) => h.value)).toEqual([70, 50, 30]);
  });

  it('macd: lines, histogram and the four histogram colours', () => {
    const r = run('macd');
    const ref = refMACD(c500.c, 12, 26, 9);
    close(plot(r, 'macd').data, ref.macd);
    close(plot(r, 'signal').data, ref.signal);
    const hist = plot(r, 'hist');
    close(hist.data, ref.hist);
    expect(hist.style).toBe('histogram');
    expect(hist.colors).toHaveLength(500);
    const seen = new Set<string | null>();
    for (let i = 0; i < 500; i++) {
      const hv = ref.hist[i];
      const col = hist.colors![i];
      seen.add(col);
      if (Number.isNaN(hv)) {
        expect(col).toBeNull();
        continue;
      }
      const prev = i > 0 ? ref.hist[i - 1] : NaN;
      const growing = !(hv < prev);
      // positive & growing / positive & fading / negative & fading-toward-zero(rising) / negative & growing in magnitude
      const expected = hv >= 0 ? (growing ? '#22c55e' : 'rgba(34,197,94,0.45)') : growing ? 'rgba(239,68,68,0.45)' : '#ef4444';
      expect(col, `bar ${i}`).toBe(expected);
    }
    expect(seen.size).toBe(5); // 4 colours + null warm-up
    expect(r.hlines!.map((h) => h.value)).toEqual([0]);
  });

  it('stoch / stochrsi', () => {
    const r = run('stoch');
    const ref = refStoch(c500.h, c500.l, c500.c, 14, 1, 3);
    close(plot(r, 'k').data, ref.k);
    close(plot(r, 'd').data, ref.d);
    const r2 = run('stoch', c500, { kLength: 9, kSmooth: 3, dLength: 5 });
    const ref2 = refStoch(c500.h, c500.l, c500.c, 9, 3, 5);
    close(plot(r2, 'k').data, ref2.k);
    close(plot(r2, 'd').data, ref2.d);
    expect(r.hlines!.map((h) => h.value)).toEqual([80, 50, 20]);

    const sr = run('stochrsi');
    const rsi = refRSI(c500.c, 14);
    const ref3 = refStoch(rsi, rsi, rsi, 14, 3, 3);
    close(plot(sr, 'k').data, ref3.k);
    close(plot(sr, 'd').data, ref3.d);
  });

  it('cci defaults to hlc3', () => {
    close(plot(run('cci'), 'cci').data, refCCI(hlc3, 20));
    close(plot(run('cci', c500, { source: 'close', length: 10 }), 'cci').data, refCCI(c500.c, 10));
  });

  it('williams_r: hand-computed and in [-100, 0]', () => {
    const c: CandleArrays = { ...makeCandles(3), h: f64([10, 12, 11]), l: f64([8, 9, 7]), c: f64([9, 11, 8]), length: 3 };
    const r = computeIndicator(getBuiltin('williams_r')!, c, { length: 3 });
    // idx2: HH 12, LL 7, close 8 => 100*(8-12)/5 = -80
    series(plot(r, 'wr').data, [NaN, NaN, -80]);
    for (const v of plot(run('williams_r'), 'wr').data) if (!Number.isNaN(v)) expect(v >= -100 - 1e-9 && v <= 1e-9).toBe(true);
    // equals stochastic %K - 100 (same range definition)
    const k = refStoch(c500.h, c500.l, c500.c, 14, 1, 1).k;
    close(plot(run('williams_r'), 'wr').data, k.map((v) => v - 100));
  });

  it('roc: hand-computed and zero base is NaN', () => {
    const c: CandleArrays = { ...makeCandles(3), c: f64([10, 11, 12.1]), length: 3 };
    series(plot(computeIndicator(getBuiltin('roc')!, c, { length: 1 }), 'roc').data, [NaN, 10, 10]);
    const z: CandleArrays = { ...makeCandles(3), c: f64([0, 5, 5]), length: 3 };
    series(plot(computeIndicator(getBuiltin('roc')!, z, { length: 1 }), 'roc').data, [NaN, NaN, 0]);
    const r = plot(run('roc'), 'roc').data;
    for (let i = 9; i < 500; i++) expect(r[i]).toBeCloseTo((100 * (c500.c[i] - c500.c[i - 9])) / c500.c[i - 9], 9);
  });

  it('mfi', () => {
    close(plot(run('mfi'), 'mfi').data, refMFI(c500.h, c500.l, c500.c, c500.v, 14));
    close(plot(run('mfi', c500, { length: 7 }), 'mfi').data, refMFI(c500.h, c500.l, c500.c, c500.v, 7));
    for (const v of plot(run('mfi'), 'mfi').data) if (!Number.isNaN(v)) expect(v >= 0 && v <= 100).toBe(true);
  });

  it('adx: ADX and both DI lines', () => {
    const r = run('adx');
    const ref = refADX(c500.h, c500.l, c500.c, 14);
    close(plot(r, 'adx').data, ref.adx);
    close(plot(r, 'plusDI').data, ref.plusDI);
    close(plot(r, 'minusDI').data, ref.minusDI);
    expect(r.plots.map((p) => p.id)).toEqual(['adx', 'plusDI', 'minusDI']);
  });

  it('awesome: hand-computed, histogram colours by direction', () => {
    const x = f64([1, 2, 4, 7, 11]);
    const c: CandleArrays = { ...makeCandles(5), h: x, l: x, length: 5 };
    const r = computeIndicator(getBuiltin('awesome')!, c, { fast: 2, slow: 3 });
    // sma2 = [-, 1.5, 3, 5.5, 9]; sma3 = [-, -, 7/3, 13/3, 22/3]
    series(plot(r, 'ao').data, [NaN, NaN, 3 - 7 / 3, 5.5 - 13 / 3, 9 - 22 / 3]);
    expect(plot(r, 'ao').colors).toEqual([null, null, '#22c55e', '#22c55e', '#22c55e']);
    const full = run('awesome');
    close(plot(full, 'ao').data, refSMA(hl2, 5).map((v, i) => v - refSMA(hl2, 34)[i]));
    const ao = plot(full, 'ao');
    for (let i = 35; i < 500; i++) expect(ao.colors![i]).toBe(ao.data[i] < ao.data[i - 1] ? '#ef4444' : '#22c55e');
    expect(new Set(ao.colors).has('#ef4444')).toBe(true);
  });

  it('aroon: hand-computed (len 2), ties use the most recent bar, range 0-100', () => {
    const r = aroon(f64([1, 3, 2, 1]), f64([5, 4, 3, 2]), 2);
    series(r.up, [NaN, NaN, 50, 0]);
    series(r.down, [NaN, NaN, 100, 100]);
    // tie: equal highs at idx 1 and 2 -> most recent (idx 2) counts -> up = 100 at bar 2 (len 2 window = bars 0..2)
    series(aroon(f64([1, 3, 3]), f64([9, 9, 9]), 2).up, [NaN, NaN, 100]);
    const full = run('aroon');
    const up = plot(full, 'up').data;
    const dn = plot(full, 'down').data;
    for (let i = 14; i < 500; i++) {
      let hi = i - 14;
      let lo = i - 14;
      for (let j = i - 14; j <= i; j++) {
        if (c500.h[j] >= c500.h[hi]) hi = j;
        if (c500.l[j] <= c500.l[lo]) lo = j;
      }
      expect(up[i]).toBeCloseTo((100 * (14 - (i - hi))) / 14, 9);
      expect(dn[i]).toBeCloseTo((100 * (14 - (i - lo))) / 14, 9);
    }
    for (let i = 0; i < 14; i++) expect(up[i]).toBeNaN();
  });
});

describe('volatility and volume indicators', () => {
  it('atr / bb_width / stdev', () => {
    close(plot(run('atr'), 'atr').data, refATR(c500.h, c500.l, c500.c, 14));
    const ref = refBB(c500.c, 20, 2);
    close(plot(run('bb_width'), 'bbw').data, ref.upper.map((u, i) => (u - ref.lower[i]) / ref.basis[i]));
    close(plot(run('stdev'), 'stdev').data, refStdev(c500.c, 20));
    close(plot(run('stdev', c500, { length: 5, source: 'volume' }), 'stdev').data, refStdev(c500.v, 5), 1e-6);
  });

  it('volume: raw volume, direction colours, optional MA', () => {
    const r = run('volume');
    const vol = plot(r, 'volume');
    expect(vol.style).toBe('histogram');
    expect(Array.from(vol.data)).toEqual(Array.from(c500.v));
    for (let i = 0; i < 500; i++) expect(vol.colors![i]).toBe(c500.c[i] >= c500.o[i] ? 'rgba(34,197,94,0.6)' : 'rgba(239,68,68,0.6)');
    close(plot(r, 'ma').data, refSMA(c500.v, 20));
    const off = run('volume', c500, { maLength: 0 });
    expect(off.plots.map((p) => p.id)).toEqual(['volume']);
  });

  it('obv', () => {
    close(plot(run('obv'), 'obv').data, refOBV(c500.c, c500.v)); // integer volumes: exact
    // hand-computed: closes 10,11,10,10,12 with volume 5,6,7,8,9 -> NaN,+6,-1,-1,+8
    const c: CandleArrays = { ...makeCandles(5), c: f64([10, 11, 10, 10, 12]), v: f64([5, 6, 7, 8, 9]), length: 5 };
    series(plot(computeIndicator(getBuiltin('obv')!, c), 'obv').data, [NaN, 6, -1, -1, 8]);
  });

  it('cmf: hand-computed, zero-range bars contribute 0, zero volume is NaN', () => {
    // bar0: (2*9.5-8-10)/2 * 100 = 50 ; bar1: (2*10-10-12)/2 * 200 = -200
    const c: CandleArrays = {
      ...makeCandles(3), h: f64([10, 12, 5]), l: f64([8, 10, 5]), c: f64([9.5, 10, 5]), v: f64([100, 200, 300]), length: 3,
    };
    const one = computeIndicator(getBuiltin('cmf')!, c, { length: 1 });
    series(plot(one, 'cmf').data, [0.5, -1, 0]); // bar2 has high == low: contributes 0 volume-weighted flow
    const two = computeIndicator(getBuiltin('cmf')!, c, { length: 2 });
    series(plot(two, 'cmf').data, [NaN, -150 / 300, -200 / 500]);
    const z: CandleArrays = { ...c, v: f64([0, 0, 0]) };
    expect(plot(computeIndicator(getBuiltin('cmf')!, z, { length: 2 }), 'cmf').data.every(Number.isNaN)).toBe(true);
    // bounded in [-1, 1]
    for (const v of plot(run('cmf'), 'cmf').data) if (!Number.isNaN(v)) expect(Math.abs(v)).toBeLessThanOrEqual(1 + 1e-12);
  });
});

// ───────────────────────────── structural / safety checks for EVERY built-in ─────────────────────────────

/** inputs different from the defaults, to exercise other code paths (shorter lengths, other sources/types) */
function altInputs(def: IndicatorDef): Partial<InputValues> {
  const out: Partial<InputValues> = {};
  for (const i of def.inputs) {
    if (i.type === 'int') out[i.key] = Math.max(i.min ?? 1, Math.min(i.max ?? 1e9, Math.round((i.default as number) / 2) + (def.id === 'ichimoku' && i.key === 'displacement' ? 12 : 0)));
    else if (i.type === 'float') out[i.key] = Math.min(i.max ?? 1e9, Math.max(i.min ?? 0, (i.default as number) * 1.5));
    else if (i.type === 'bool') out[i.key] = !(i.default as boolean);
    else if (i.type === 'source') out[i.key] = 'hlc3';
    else if (i.type === 'select') out[i.key] = i.options![i.options!.length - 1];
  }
  return out;
}

function checkStructure(def: IndicatorDef, r: IndicatorResult, n: number, t: Float64Array) {
  const ids = new Set<string>();
  for (const p of r.plots) {
    expect(p.data, `${def.id}.${p.id}`).toBeInstanceOf(Float64Array);
    expect(p.data.length, `${def.id}.${p.id} length`).toBe(n);
    expect(ids.has(p.id), `${def.id} duplicate plot id ${p.id}`).toBe(false);
    ids.add(p.id);
    expect(p.title.length).toBeGreaterThan(0);
    expect(['line', 'histogram', 'area', 'step', 'circles', 'cross']).toContain(p.style);
    expect(p.color).toMatch(/^(#[0-9a-f]{6}|rgba\([\d.,\s]+\))$/i);
    if (p.width !== undefined) expect(p.width >= 1 && p.width <= 4).toBe(true);
    if (p.colors) expect(p.colors.length, `${def.id}.${p.id} colors`).toBe(n);
    for (let i = 0; i < n; i++) expect(Number.isFinite(p.data[i]) || Number.isNaN(p.data[i]), `${def.id}.${p.id}[${i}] not Infinity`).toBe(true);
  }
  for (const f of r.fills ?? []) {
    expect(ids.has(f.a), `${def.id} fill a=${f.a}`).toBe(true);
    expect(ids.has(f.b), `${def.id} fill b=${f.b}`).toBe(true);
  }
  for (const h of r.hlines ?? []) expect(Number.isFinite(h.value)).toBe(true);
  if (r.barColors) expect(r.barColors.length).toBe(n);
  const tset = new Set(Array.from(t));
  for (const s of r.shapes ?? []) {
    if (s.kind === 'marker' || s.kind === 'label') expect(tset.has(s.t), `${def.id} marker time on a bar`).toBe(true);
  }
  expect(def.overlay ? true : (r.barColors === undefined)).toBe(true); // barColors only for overlays
}

describe('every built-in: structure and edge lengths {0, 1, 5, 500}', () => {
  for (const def of BUILTIN_INDICATORS) {
    it(`${def.id}: lengths 0/1/5/500, default and alternative inputs`, () => {
      for (const n of [0, 1, 5, 500]) {
        const c = makeCandles(n, { seed: n + 1 });
        for (const inputs of [{}, altInputs(def)]) {
          let r!: IndicatorResult;
          expect(() => {
            r = def.compute(c, { ...defaultInputs(def), ...(inputs as InputValues) });
          }, `${def.id} n=${n}`).not.toThrow();
          checkStructure(def, r, n, c.t);
          const r2 = computeIndicator(def, c, inputs);
          checkStructure(def, r2, n, c.t);
          expect(r2.plots.length, `${def.id} n=${n}: computeIndicator keeps all plots`).toBe(r.plots.length);
        }
      }
    });

    it(`${def.id}: produces real values on 500 bars for every plot (no all-NaN plots)`, () => {
      const r = def.compute(c500, defaultInputs(def));
      expect(r.plots.length).toBeGreaterThan(0);
      for (const p of r.plots) {
        const finite = Array.from(p.data).filter(Number.isFinite).length;
        // trend-split lines and cross markers only exist on part of the bars; everything else is a full series
        const min = def.id === 'supertrend' ? 20 : 100;
        expect(finite, `${def.id}.${p.id} should have values`).toBeGreaterThan(min);
      }
    });

    it(`${def.id}: handles NaN gaps in the candles without throwing or emitting Infinity`, () => {
      const g = headCandles(makeCandles(300, { seed: 21 }), 300);
      g.c[40] = NaN;
      g.h[100] = NaN;
      g.l[101] = NaN;
      g.v[150] = NaN;
      g.o[200] = NaN;
      const r = def.compute(g, defaultInputs(def));
      checkStructure(def, r, 300, g.t);
    });
  }
});

// ───────────────────────────── causality of EVERY built-in ─────────────────────────────

function snapshot(r: IndicatorResult, k: number, t: Float64Array) {
  const lastT = t[k - 1];
  return {
    plots: r.plots.map((p) => ({
      id: p.id,
      title: p.title,
      style: p.style,
      color: p.color,
      data: Array.from(p.data.subarray(0, k)),
      colors: p.colors ? p.colors.slice(0, k) : undefined,
    })),
    hlines: r.hlines,
    fills: r.fills,
    shapes: (r.shapes ?? []).filter((s) => ('t' in s ? (s as { t: number }).t <= lastT : (s as { t1: number }).t1 <= lastT)),
    barColors: r.barColors ? r.barColors.slice(0, k) : undefined,
  };
}

function gapped(seed: number): CandleArrays {
  const g = makeCandles(500, { seed, t0: Date.UTC(2024, 0, 1, 6, 30) / 1000, tz: 'Asia/Kolkata' });
  g.c[30] = NaN;
  g.c[31] = NaN;
  g.h[200] = NaN;
  g.l[201] = NaN;
  g.v[340] = NaN;
  return g;
}

describe('every built-in is causal (no repainting): first-k results equal prefix of full results', () => {
  const clean = makeCandles(500, { seed: 4141, t0: Date.UTC(2024, 0, 1, 6, 30) / 1000, tz: 'Asia/Kolkata' });
  for (const def of BUILTIN_INDICATORS) {
    for (const [label, data] of [['clean', clean], ['NaN gaps', gapped(4142)]] as const) {
      for (const [iLabel, inputs] of [['defaults', {}], ['alt inputs', altInputs(def)]] as const) {
        it(`${def.id} [${label}, ${iLabel}]`, () => {
          const full = computeIndicator(def, data, inputs);
          expect(full.plots.length).toBeGreaterThan(0);
          for (const k of [50, 120, 333]) {
            const part = computeIndicator(def, headCandles(data, k), inputs);
            const a = snapshot(part, k, data.t);
            const b = snapshot(full, k, data.t);
            expect(a.plots.map((p) => p.id)).toEqual(b.plots.map((p) => p.id));
            for (let i = 0; i < a.plots.length; i++) {
              const d = firstDiff(a.plots[i].data, b.plots[i].data);
              expect(d, `${def.id}.${a.plots[i].id} repaints at bar ${d} (k=${k})`).toBe(-1);
              expect(a.plots[i].colors, `${def.id}.${a.plots[i].id} colors (k=${k})`).toEqual(b.plots[i].colors);
              expect(a.plots[i].title).toBe(b.plots[i].title);
            }
            expect(a.hlines).toEqual(b.hlines);
            expect(a.fills).toEqual(b.fills);
            expect(a.shapes, `${def.id} shapes (k=${k})`).toEqual(b.shapes);
            expect(a.barColors).toEqual(b.barColors);
          }
        });
      }
    }
  }
});

describe('every built-in is deterministic and does not mutate the candles', () => {
  it('same input => identical output; candles unchanged', () => {
    for (const def of BUILTIN_INDICATORS) {
      const c = makeCandles(300, { seed: 6 });
      const snap = [c.t, c.o, c.h, c.l, c.c, c.v].map((a) => a.slice());
      const a = computeIndicator(def, c);
      const b = computeIndicator(def, c);
      [c.t, c.o, c.h, c.l, c.c, c.v].forEach((arr, i) => expect(maxAbsDiff(arr, snap[i]), `${def.id} mutated candles`).toBe(0));
      expect(a.plots.map((p) => Array.from(p.data))).toEqual(b.plots.map((p) => Array.from(p.data)));
    }
  });
});

describe('performance: every built-in on 20 000 bars', () => {
  it('averages < 60 ms per computation (slowest printed)', () => {
    const c = makeCandles(20000, { seed: 3, t0: Date.UTC(2024, 0, 1) / 1000, tz: 'Asia/Kolkata' });
    const timings: [string, number][] = [];
    for (const def of BUILTIN_INDICATORS) {
      computeIndicator(def, c); // warm-up (JIT)
      const reps = 5;
      const t0 = performance.now();
      for (let i = 0; i < reps; i++) computeIndicator(def, c);
      timings.push([def.id, (performance.now() - t0) / reps]);
    }
    timings.sort((a, b) => b[1] - a[1]);
    console.log('slowest built-ins (avg ms, 20k bars):', timings.slice(0, 6).map(([n, t]) => `${n}=${t.toFixed(2)}`).join('  '));
    for (const [id, ms] of timings) expect(ms, `${id} avg ${ms.toFixed(1)} ms`).toBeLessThan(60);
  });

  it('also fast with large user lengths (wma/hma/cci/stdev at 200)', () => {
    const c = makeCandles(20000, { seed: 3 });
    for (const [id, inputs] of [['wma', { length: 200 }], ['hma', { length: 200 }], ['cci', { length: 200 }], ['stdev', { length: 200 }], ['bbands', { length: 200 }], ['aroon', { length: 200 }]] as const) {
      const def = getBuiltin(id)!;
      computeIndicator(def, c, inputs);
      const t0 = performance.now();
      computeIndicator(def, c, inputs);
      expect(performance.now() - t0, id).toBeLessThan(60);
    }
  });
});
