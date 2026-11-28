// ZeroTerminal `ta` library — pure, causal, allocation-light technical-analysis primitives.
//
// Contract (docs/specs/00-common.md):
//  * every series is a Float64Array of equal length ("S"); NaN = no value; booleans are Uint8Array ("B")
//  * every function is pure, never mutates its inputs and never throws on bad parameters
//  * causal: output[i] depends only on input[0..i]  (pivots are emitted on the bar that CONFIRMS them)
//  * this file is bundled into a browser Worker: NO imports except erased `import type`.
//
// NaN conventions (also documented per function):
//  * windowed functions (sma, sum, stdev, wma, highest, lowest, ...): NaN only while a NaN is inside the window
//  * recursive functions (ema, rma): a NaN input gives NaN at that bar AND the recursion RE-SEEDS
//    (SMA of the next `len` consecutive valid values) — a stale value is never carried across a gap
//  * ±Infinity inputs are treated like NaN by the rolling/recursive routines so one bad tick cannot poison
//    every later bar through a running sum.
//  * len < 1, non-finite len, or src shorter than len => all NaN, never throws. Fractional len is floored.

import type { CandleArrays } from './types';

export type S = Float64Array;
export type B = Uint8Array;

// ───────────────────────────── internals ─────────────────────────────

function nanArr(n: number): S {
  return new Float64Array(n).fill(NaN);
}

/** true when x is NaN or ±Infinity */
function bad(x: number): boolean {
  return x - x !== 0;
}

/** window length as a positive integer, or 0 when invalid */
function winLen(len: number): number {
  const L = Math.floor(len);
  return Number.isFinite(L) && L >= 1 ? L : 0;
}

/**
 * Rolling sum over `L` bars, O(n). Uses Neumaier-compensated add/subtract so a huge value (e.g. a volume spike)
 * entering and then leaving the window leaves no residual error in later sums.
 * Bad (NaN/±Inf) values are excluded from the accumulator and counted; the output is NaN while any is in the window.
 */
function rollingSum(src: S, len: number): S {
  const n = src.length;
  const out = nanArr(n);
  const L = winLen(len);
  if (!L || n < L) return out;
  let s = 0;
  let comp = 0;
  let nBad = 0;
  for (let i = 0; i < n; i++) {
    const x = src[i];
    if (bad(x)) {
      nBad++;
    } else {
      const t = s + x;
      comp += Math.abs(s) >= Math.abs(x) ? s - t + x : x - t + s;
      s = t;
    }
    if (i >= L) {
      const o = src[i - L];
      if (bad(o)) {
        nBad--;
      } else {
        const y = -o;
        const t = s + y;
        comp += Math.abs(s) >= Math.abs(y) ? s - t + y : y - t + s;
        s = t;
      }
    }
    if (i >= L - 1 && nBad === 0) out[i] = s + comp;
  }
  return out;
}

/** Shared engine of ema / rma: SMA-seeded exponential recursion that re-seeds after any gap. */
function recursive(src: S, len: number, alpha: number): S {
  const n = src.length;
  const out = nanArr(n);
  const L = winLen(len);
  if (!L) return out;
  const beta = 1 - alpha;
  let k = 0;
  let acc = 0;
  let prev = 0;
  let seeded = false;
  for (let i = 0; i < n; i++) {
    const x = src[i];
    if (bad(x)) {
      k = 0;
      acc = 0;
      seeded = false;
      continue;
    }
    if (seeded) {
      prev = alpha * x + beta * prev;
      out[i] = prev;
    } else {
      acc += x;
      if (++k === L) {
        prev = acc / L;
        seeded = true;
        out[i] = prev;
      }
    }
  }
  return out;
}

/** Monotonic-deque rolling max/min. O(n). NaN while a NaN is inside the window. */
function rollExtreme(src: S, len: number, isMax: boolean): S {
  const n = src.length;
  const out = nanArr(n);
  const L = winLen(len);
  if (!L || n < L) return out;
  const dq = new Int32Array(n);
  let head = 0;
  let tail = 0;
  let lastBad = -1;
  for (let i = 0; i < n; i++) {
    const x = src[i];
    if (bad(x)) {
      head = 0;
      tail = 0;
      lastBad = i;
      continue;
    }
    while (tail > head) {
      const v = src[dq[tail - 1]];
      if (isMax ? v <= x : v >= x) tail--;
      else break;
    }
    dq[tail++] = i;
    while (dq[head] <= i - L) head++;
    if (i - lastBad >= L) out[i] = src[dq[head]];
  }
  return out;
}

function zip(a: S, b: S | number, f: (x: number, y: number) => number): S {
  const n = a.length;
  const out = new Float64Array(n);
  if (typeof b === 'number') {
    for (let i = 0; i < n; i++) out[i] = f(a[i], b);
  } else {
    const m = b.length;
    for (let i = 0; i < n; i++) out[i] = i < m ? f(a[i], b[i]) : NaN;
  }
  return out;
}

// ───────────────────────────── building blocks ─────────────────────────────

/** Simple moving average. */
export function sma(src: S, len: number): S {
  const out = rollingSum(src, len);
  const L = winLen(len);
  if (!L) return out;
  for (let i = 0; i < out.length; i++) out[i] = out[i] / L; // NaN stays NaN
  return out;
}

/** Exponential moving average, alpha = 2/(len+1), seeded with the SMA of the first `len` valid values. */
export function ema(src: S, len: number): S {
  return recursive(src, len, 2 / (Math.floor(len) + 1));
}

/** Wilder's smoothing (RMA), alpha = 1/len, seeded with the SMA of the first `len` valid values. */
export function rma(src: S, len: number): S {
  return recursive(src, len, 1 / Math.floor(len));
}

/** Linearly weighted moving average (newest bar has weight `len`). */
export function wma(src: S, len: number): S {
  const n = src.length;
  const out = nanArr(n);
  const L = winLen(len);
  if (!L || n < L) return out;
  const denom = (L * (L + 1)) / 2;
  for (let i = L - 1; i < n; i++) {
    const base = i - L + 1;
    let s = 0;
    for (let j = 0; j < L; j++) s += src[base + j] * (j + 1);
    out[i] = s / denom;
  }
  return out;
}

/** Hull moving average: wma(2*wma(src, len/2) - wma(src, len), round(sqrt(len))). */
export function hma(src: S, len: number): S {
  const n = src.length;
  const L = winLen(len);
  if (!L) return nanArr(n);
  const half = Math.max(1, Math.floor(L / 2));
  const root = Math.max(1, Math.round(Math.sqrt(L)));
  const w1 = wma(src, half);
  const w2 = wma(src, L);
  const raw = new Float64Array(n);
  for (let i = 0; i < n; i++) raw[i] = 2 * w1[i] - w2[i];
  return wma(raw, root);
}

/** Volume-weighted moving average: sum(src*vol)/sum(vol). NaN when the window has no volume. */
export function vwma(src: S, vol: S, len: number): S {
  const n = src.length;
  const pv = new Float64Array(n);
  for (let i = 0; i < n; i++) pv[i] = src[i] * (i < vol.length ? vol[i] : NaN);
  const v2 = n === vol.length ? vol : zip(src, vol, (_x, y) => y);
  const num = rollingSum(pv, len);
  const den = rollingSum(v2, len);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = den[i] > 0 ? num[i] / den[i] : NaN;
  return out;
}

/** Population standard deviation (divides by len, TradingView `ta.stdev` convention). Two-pass per window: exact for flat series. */
export function stdev(src: S, len: number): S {
  const n = src.length;
  const out = nanArr(n);
  const L = winLen(len);
  if (!L || n < L) return out;
  for (let i = L - 1; i < n; i++) {
    const base = i - L + 1;
    let m = 0;
    for (let j = 0; j < L; j++) m += src[base + j];
    m /= L;
    let v = 0;
    for (let j = 0; j < L; j++) {
      const d = src[base + j] - m;
      v += d * d;
    }
    out[i] = Math.sqrt(v / L);
  }
  return out;
}

/** Highest value of the last `len` bars (including the current one). */
export function highest(src: S, len: number): S {
  return rollExtreme(src, len, true);
}

/** Lowest value of the last `len` bars (including the current one). */
export function lowest(src: S, len: number): S {
  return rollExtreme(src, len, false);
}

/** Rolling sum of the last `len` bars. */
export function sum(src: S, len: number): S {
  return rollingSum(src, len);
}

/** src[i] - src[i-len]; NaN for i < len. Default len = 1. */
export function change(src: S, len: number = 1): S {
  const n = src.length;
  const out = nanArr(n);
  const L = winLen(len);
  if (!L) return out;
  for (let i = L; i < n; i++) out[i] = src[i] - src[i - L];
  return out;
}

/**
 * Running sum. A NaN/Infinity input yields NaN at that bar; the accumulator is NOT reset and simply
 * skips the bad bar (so cum(nz(x)) and cum(x) agree on every valid bar).
 */
export function cum(src: S): S {
  const n = src.length;
  const out = new Float64Array(n);
  let s = 0;
  for (let i = 0; i < n; i++) {
    const x = src[i];
    if (bad(x)) {
      out[i] = NaN;
    } else {
      s += x;
      out[i] = s;
    }
  }
  return out;
}

function crossGeneric(a: S, b: S | number, up: boolean): B {
  const n = a.length;
  const out = new Uint8Array(n);
  const isNum = typeof b === 'number';
  for (let i = 1; i < n; i++) {
    const a0 = a[i];
    const a1 = a[i - 1];
    const b0 = isNum ? (b as number) : (b as S)[i];
    const b1 = isNum ? (b as number) : (b as S)[i - 1];
    if (up) {
      if (a0 > b0 && a1 <= b1) out[i] = 1;
    } else if (a0 < b0 && a1 >= b1) out[i] = 1;
  }
  return out;
}

/** 1 at bar i when `a` crosses above `b` (a[i] > b[i] and a[i-1] <= b[i-1]). */
export function crossover(a: S, b: S | number): B {
  return crossGeneric(a, b, true);
}

/** 1 at bar i when `a` crosses below `b` (a[i] < b[i] and a[i-1] >= b[i-1]). */
export function crossunder(a: S, b: S | number): B {
  return crossGeneric(a, b, false);
}

/** Bars since `cond` was last 1 (0 on the bar where it is 1); NaN before the first occurrence. */
export function barssince(cond: B): S {
  const n = cond.length;
  const out = nanArr(n);
  let last = -1;
  for (let i = 0; i < n; i++) {
    if (cond[i]) last = i;
    if (last >= 0) out[i] = i - last;
  }
  return out;
}

/** Value of `src` on the bar where `cond` was 1 for the `nth` most recent time (0 = most recent, may be the current bar). */
export function valuewhen(cond: B, src: S, nth: number = 0): S {
  const n = cond.length;
  const out = nanArr(n);
  const k = Math.floor(nth);
  if (!Number.isFinite(k) || k < 0) return out;
  const hits = new Int32Array(n);
  let cnt = 0;
  for (let i = 0; i < n; i++) {
    if (cond[i]) hits[cnt++] = i;
    if (cnt > k) {
      const idx = hits[cnt - 1 - k];
      out[i] = idx < src.length ? src[idx] : NaN;
    }
  }
  return out;
}

// ───────────────────────────── elementwise math (NaN-propagating) ─────────────────────────────

export function add(a: S, b: S | number): S {
  return zip(a, b, (x, y) => x + y);
}
export function sub(a: S, b: S | number): S {
  return zip(a, b, (x, y) => x - y);
}
export function mul(a: S, b: S | number): S {
  return zip(a, b, (x, y) => x * y);
}
/** Division. Division by zero yields NaN (never ±Infinity, which would wreck chart auto-scaling). */
export function div(a: S, b: S | number): S {
  return zip(a, b, (x, y) => (y === 0 ? NaN : x / y));
}
export function abs(a: S): S {
  const out = new Float64Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = Math.abs(a[i]);
  return out;
}
export function max(a: S, b: S | number): S {
  return zip(a, b, (x, y) => Math.max(x, y));
}
export function min(a: S, b: S | number): S {
  return zip(a, b, (x, y) => Math.min(x, y));
}
export function neg(a: S): S {
  const out = new Float64Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = -a[i];
  return out;
}
/** Replace NaN with `repl` (default 0). */
export function nz(a: S, repl: number = 0): S {
  const out = new Float64Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] !== a[i] ? repl : a[i];
  return out;
}
/** Constant series. */
export function fill(len: number, v: number): S {
  const n = Math.floor(len);
  return new Float64Array(Number.isFinite(n) && n > 0 ? n : 0).fill(v);
}

// ───────────────────────────── price sources ─────────────────────────────

/**
 * Price series from a candle set. Always returns a fresh array (callers may mutate it safely).
 * An unknown `name` yields an all-NaN series rather than silently substituting another price.
 */
export function source(
  c: CandleArrays,
  name: 'open' | 'high' | 'low' | 'close' | 'hl2' | 'hlc3' | 'ohlc4' | 'volume',
): S {
  const n = c.length;
  const out = new Float64Array(n);
  switch (name) {
    case 'open':
      out.set(c.o.subarray(0, n));
      break;
    case 'high':
      out.set(c.h.subarray(0, n));
      break;
    case 'low':
      out.set(c.l.subarray(0, n));
      break;
    case 'close':
      out.set(c.c.subarray(0, n));
      break;
    case 'volume':
      out.set(c.v.subarray(0, n));
      break;
    case 'hl2':
      for (let i = 0; i < n; i++) out[i] = (c.h[i] + c.l[i]) / 2;
      break;
    case 'hlc3':
      for (let i = 0; i < n; i++) out[i] = (c.h[i] + c.l[i] + c.c[i]) / 3;
      break;
    case 'ohlc4':
      for (let i = 0; i < n; i++) out[i] = (c.o[i] + c.h[i] + c.l[i] + c.c[i]) / 4;
      break;
    default:
      out.fill(NaN);
  }
  return out;
}

// ───────────────────────────── composite indicators ─────────────────────────────

/** True range. Bar 0 (or a bar after a NaN close) uses high-low only, as TradingView does. */
export function tr(h: S, l: S, c: S): S {
  const n = h.length;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const hl = h[i] - l[i];
    const pc = i > 0 ? c[i - 1] : NaN;
    if (pc !== pc) {
      out[i] = hl;
    } else {
      const a = Math.abs(h[i] - pc);
      const b = Math.abs(l[i] - pc);
      out[i] = Math.max(hl, a, b);
    }
  }
  return out;
}

/** Average true range = rma(tr, len) (TradingView `ta.atr`). */
export function atr(h: S, l: S, c: S, len: number): S {
  return rma(tr(h, l, c), len);
}

/** Relative strength index (Wilder; RMA seeded with SMA). Flat/zero-loss windows give 100 (TradingView convention). */
export function rsi(src: S, len: number): S {
  const n = src.length;
  const up = nanArr(n);
  const dn = nanArr(n);
  for (let i = 1; i < n; i++) {
    const d = src[i] - src[i - 1];
    if (d === d) {
      up[i] = d > 0 ? d : 0;
      dn[i] = d < 0 ? -d : 0;
    }
  }
  const u = rma(up, len);
  const d = rma(dn, len);
  const out = nanArr(n);
  for (let i = 0; i < n; i++) {
    const a = u[i];
    const b = d[i];
    if (a !== a || b !== b) continue;
    out[i] = b === 0 ? 100 : a === 0 ? 0 : 100 - 100 / (1 + a / b);
  }
  return out;
}

/** MACD: ema(fast) - ema(slow); signal = ema(macd); hist = macd - signal. */
export function macd(src: S, fast: number, slow: number, signal: number): { macd: S; signal: S; hist: S } {
  const n = src.length;
  const f = ema(src, fast);
  const s = ema(src, slow);
  const m = new Float64Array(n);
  for (let i = 0; i < n; i++) m[i] = f[i] - s[i];
  const sig = ema(m, signal);
  const hist = new Float64Array(n);
  for (let i = 0; i < n; i++) hist[i] = m[i] - sig[i];
  return { macd: m, signal: sig, hist };
}

/** Bollinger bands: basis = sma, bands = basis ± mult * population stdev. */
export function bb(src: S, len: number, mult: number): { basis: S; upper: S; lower: S } {
  const n = src.length;
  const basis = sma(src, len);
  const sd = stdev(src, len);
  const upper = new Float64Array(n);
  const lower = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const dev = mult * sd[i];
    upper[i] = basis[i] + dev;
    lower[i] = basis[i] - dev;
  }
  return { basis, upper, lower };
}

/**
 * Stochastic oscillator. raw = 100*(c-LL)/(HH-LL) (NaN when HH == LL), k = sma(raw, kSmooth), d = sma(k, dLen).
 * Use kSmooth = 1 for the "fast" stochastic.
 */
export function stoch(h: S, l: S, c: S, kLen: number, kSmooth: number, dLen: number): { k: S; d: S } {
  const n = c.length;
  const hh = highest(h, kLen);
  const ll = lowest(l, kLen);
  const raw = nanArr(n);
  for (let i = 0; i < n; i++) {
    const range = hh[i] - ll[i];
    if (range > 0) raw[i] = (100 * (c[i] - ll[i])) / range;
  }
  const k = sma(raw, kSmooth);
  const d = sma(k, dLen);
  return { k, d };
}

/**
 * Directional movement index, TradingView `ta.dmi` convention:
 *  +DI = 100*rma(+DM)/rma(TR), -DI likewise, ADX = 100*rma(|+DI - -DI| / (+DI + -DI), len).
 * TR uses high-low on bar 0 while DM starts on bar 1, exactly as TradingView seeds them.
 * When rma(TR) is exactly 0 the previous DI values are carried (TradingView `fixnan`).
 */
export function adx(h: S, l: S, c: S, len: number): { plusDI: S; minusDI: S; adx: S } {
  const n = c.length;
  const pdm = nanArr(n);
  const mdm = nanArr(n);
  for (let i = 1; i < n; i++) {
    const up = h[i] - h[i - 1];
    const dn = l[i - 1] - l[i];
    if (up === up && dn === dn) {
      pdm[i] = up > dn && up > 0 ? up : 0;
      mdm[i] = dn > up && dn > 0 ? dn : 0;
    }
  }
  const trS = rma(tr(h, l, c), len);
  const pS = rma(pdm, len);
  const mS = rma(mdm, len);
  const plusDI = nanArr(n);
  const minusDI = nanArr(n);
  const dx = nanArr(n);
  let lastP = NaN;
  let lastM = NaN;
  for (let i = 0; i < n; i++) {
    const t = trS[i];
    const p = pS[i];
    const m = mS[i];
    if (bad(t) || bad(p) || bad(m)) {
      lastP = NaN;
      lastM = NaN;
      continue;
    }
    if (t === 0) {
      plusDI[i] = lastP;
      minusDI[i] = lastM;
    } else {
      lastP = plusDI[i] = (100 * p) / t;
      lastM = minusDI[i] = (100 * m) / t;
    }
    const pi = plusDI[i];
    const mi = minusDI[i];
    if (pi === pi && mi === mi) {
      const s = pi + mi;
      dx[i] = Math.abs(pi - mi) / (s === 0 ? 1 : s);
    }
  }
  const sm = rma(dx, len);
  const adxOut = new Float64Array(n);
  for (let i = 0; i < n; i++) adxOut[i] = 100 * sm[i];
  return { plusDI, minusDI, adx: adxOut };
}

/** Commodity channel index: (src - sma) / (0.015 * mean absolute deviation). NaN when the deviation is 0. */
export function cci(src: S, len: number): S {
  const n = src.length;
  const out = nanArr(n);
  const L = winLen(len);
  if (!L || n < L) return out;
  for (let i = L - 1; i < n; i++) {
    const base = i - L + 1;
    let m = 0;
    for (let j = 0; j < L; j++) m += src[base + j];
    m /= L;
    let dev = 0;
    for (let j = 0; j < L; j++) dev += Math.abs(src[base + j] - m);
    dev /= L;
    out[i] = dev === 0 ? NaN : (src[i] - m) / (0.015 * dev);
  }
  return out;
}

/** On-balance volume = cum(sign(change(close)) * volume). Bar 0 is NaN (no previous close). */
export function obv(c: S, v: S): S {
  const n = c.length;
  const signed = nanArr(n);
  for (let i = 1; i < n; i++) {
    const d = c[i] - c[i - 1];
    if (d === d) signed[i] = (d > 0 ? 1 : d < 0 ? -1 : 0) * (i < v.length ? v[i] : NaN);
  }
  return cum(signed);
}

/**
 * Money flow index on hlc3. Raw money flow = hlc3*volume, split into up/down by the change of hlc3.
 * First value appears at index `len` (needs `len` changes). Zero negative flow gives 100 (TradingView convention).
 */
export function mfi(h: S, l: S, c: S, v: S, len: number): S {
  const n = c.length;
  const up = nanArr(n);
  const dn = nanArr(n);
  let prev = NaN;
  for (let i = 0; i < n; i++) {
    const p = (h[i] + l[i] + c[i]) / 3;
    const vol = i < v.length ? v[i] : NaN;
    if (i > 0 && p === p && prev === prev) {
      const d = p - prev;
      const mf = p * vol;
      up[i] = d > 0 ? mf : 0;
      dn[i] = d < 0 ? mf : 0;
    }
    prev = p;
  }
  const U = rollingSum(up, len);
  const D = rollingSum(dn, len);
  const out = nanArr(n);
  for (let i = 0; i < n; i++) {
    const a = U[i];
    const b = D[i];
    if (a !== a || b !== b) continue;
    out[i] = b === 0 ? 100 : a === 0 ? 0 : 100 - 100 / (1 + a / b);
  }
  return out;
}

/**
 * SuperTrend with ATR = rma(tr). Bands: hl2 ± mult*ATR; the final upper band only moves down (and the lower band
 * only up) unless the previous close broke it. dir: 1 = up-trend (line = lower band), -1 = down-trend (line = upper band).
 * The first bar with a valid ATR starts in a down-trend (TradingView convention). A gap (NaN) restarts the state.
 */
export function supertrend(h: S, l: S, c: S, len: number, mult: number): { line: S; dir: S } {
  const n = c.length;
  const line = nanArr(n);
  const dir = nanArr(n);
  const a = atr(h, l, c, len);
  let fu = 0;
  let fl = 0;
  let trend = -1;
  let started = false;
  for (let i = 0; i < n; i++) {
    const ai = a[i];
    const hi = h[i];
    const lo = l[i];
    const ci = c[i];
    if (bad(ai) || bad(hi) || bad(lo) || bad(ci)) {
      started = false;
      continue;
    }
    const mid = (hi + lo) / 2;
    const bu = mid + mult * ai;
    const bl = mid - mult * ai;
    if (!started) {
      fu = bu;
      fl = bl;
      trend = -1;
      started = true;
    } else {
      const pc = c[i - 1];
      const pfu = fu;
      const pfl = fl;
      fu = bu < pfu || pc > pfu ? bu : pfu;
      fl = bl > pfl || pc < pfl ? bl : pfl;
      if (trend === -1) {
        if (ci > fu) trend = 1;
      } else if (ci < fl) trend = -1;
    }
    line[i] = trend === 1 ? fl : fu;
    dir[i] = trend;
  }
  return { line, dir };
}

// ── VWAP session handling ──

/** Returns a function mapping UNIX seconds -> local-day number (days since 1970-01-01 in `tz`). */
export function localDayIndexer(tz: string): (t: number) => number {
  if (tz === 'UTC' || tz === 'Etc/UTC' || tz === 'GMT') return (t) => Math.floor(t / 86400);
  let fmt: Intl.DateTimeFormat | null = null;
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
  } catch {
    // UNVERIFIED: an invalid IANA name makes Intl throw RangeError; we fall back to UTC days rather than throwing.
    return (t) => Math.floor(t / 86400);
  }
  const f = fmt;
  /** UTC offset (seconds) of `tz` at UNIX second `t`, via Intl. */
  const offsetAt = (t: number): number => {
    const ts = Math.floor(t);
    const parts = f.formatToParts(new Date(ts * 1000));
    let y = 1970;
    let mo = 1;
    let d = 1;
    let h = 0;
    let mi = 0;
    let s = 0;
    for (const p of parts) {
      switch (p.type) {
        case 'year':
          y = +p.value;
          break;
        case 'month':
          mo = +p.value;
          break;
        case 'day':
          d = +p.value;
          break;
        case 'hour':
          h = +p.value;
          break;
        case 'minute':
          mi = +p.value;
          break;
        case 'second':
          s = +p.value;
          break;
      }
    }
    return Date.UTC(y, mo - 1, d, h, mi, s) / 1000 - ts;
  };
  // Cache one validity segment [lo, hi] over which the offset is known constant. Probing 6 h ahead (twice the
  // longest sub-day DST step window we care about) is exact unless two offset changes fall inside 6 h, which no
  // IANA zone does. For sparse data (bars >= 6 h apart) we skip the probe and pay one Intl call per bar.
  const SEG = 6 * 3600;
  let lo = 1;
  let hi = 0; // empty
  let off = 0;
  let lastT = NaN;
  return (t: number): number => {
    if (!(t >= lo && t <= hi)) {
      off = offsetAt(t);
      lo = Math.floor(t);
      hi = lo;
      // probe forward only when data is dense (previous bar close by); amortises Intl cost
      if (lastT === lastT && Math.abs(t - lastT) < SEG && offsetAt(lo + SEG) === off) hi = lo + SEG;
    }
    lastT = t;
    return Math.floor((t + off) / 86400);
  };
}

/**
 * Session VWAP: cumulative sum(hlc3 * volume) / cumulative sum(volume), restarting at the first bar of each
 * local calendar day in `tz` (IANA name, e.g. "Asia/Kolkata"). Bars with a NaN input are skipped (NaN output, the
 * accumulators are untouched). Cumulative volume of 0 gives NaN. Invalid `tz` falls back to UTC.
 */
export function vwap(t: S, h: S, l: S, c: S, v: S, tz: string): S {
  const n = c.length;
  const out = nanArr(n);
  const dayOf = localDayIndexer(tz);
  let day = NaN;
  let pv = 0;
  let vv = 0;
  for (let i = 0; i < n; i++) {
    const ti = t[i];
    const hi = h[i];
    const lo = l[i];
    const ci = c[i];
    const vi = i < v.length ? v[i] : NaN;
    if (bad(ti) || bad(hi) || bad(lo) || bad(ci) || bad(vi)) continue;
    const d = dayOf(ti);
    if (d !== day) {
      day = d;
      pv = 0;
      vv = 0;
    }
    pv += ((hi + lo + ci) / 3) * vi;
    vv += vi;
    out[i] = vv > 0 ? pv / vv : NaN;
  }
  return out;
}

function pivotGeneric(src: S, left: number, right: number, isHigh: boolean): S {
  const n = src.length;
  const out = nanArr(n);
  const Lf = Math.floor(left);
  const R = Math.floor(right);
  if (!Number.isFinite(Lf) || !Number.isFinite(R) || Lf < 0 || R < 0) return out;
  for (let p = Lf; p + R < n; p++) {
    const x = src[p];
    if (bad(x)) continue;
    let ok = true;
    // left side: ties allowed (>=); right side: strict — a flat top is therefore confirmed once, on its LAST bar.
    // UNVERIFIED: tie handling vs TradingView `ta.pivothigh`/`ta.pivotlow` (only affects exactly-equal highs/lows).
    for (let j = 1; j <= Lf; j++) {
      const y = src[p - j];
      if (!(isHigh ? x >= y : x <= y)) {
        ok = false;
        break;
      }
    }
    if (ok) {
      for (let j = 1; j <= R; j++) {
        const y = src[p + j];
        if (!(isHigh ? x > y : x < y)) {
          ok = false;
          break;
        }
      }
    }
    if (ok) out[p + R] = x;
  }
  return out;
}

/** Pivot high: price of the pivot, placed on the bar where it is CONFIRMED (index p+right); NaN elsewhere. */
export function pivothigh(h: S, left: number, right: number): S {
  return pivotGeneric(h, left, right, true);
}

/** Pivot low: price of the pivot, placed on the bar where it is CONFIRMED (index p+right); NaN elsewhere. */
export function pivotlow(l: S, left: number, right: number): S {
  return pivotGeneric(l, left, right, false);
}

/** Namespace object injected into the AI sandbox as `ta`. Names are identical to the named exports. */
export const ta = {
  sma,
  ema,
  rma,
  wma,
  hma,
  vwma,
  stdev,
  highest,
  lowest,
  sum,
  change,
  cum,
  crossover,
  crossunder,
  barssince,
  valuewhen,
  add,
  sub,
  mul,
  div,
  abs,
  max,
  min,
  neg,
  nz,
  fill,
  source,
  tr,
  atr,
  rsi,
  macd,
  bb,
  stoch,
  adx,
  cci,
  obv,
  mfi,
  supertrend,
  vwap,
  pivothigh,
  pivotlow,
};
