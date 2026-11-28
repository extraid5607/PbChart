// Deterministic test fixtures shared by the indicators test suites. Not imported by app code.
import type { CandleArrays } from './types';

/** Seeded LCG (Numerical Recipes constants). Returns floats in [0,1). */
export function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Deterministic pseudo-random OHLCV series with realistic structure (o,c inside h/l, positive prices, some gaps). */
export function makeCandles(
  n: number,
  opts: { seed?: number; t0?: number; intervalSec?: number; tz?: string; start?: number } = {},
): CandleArrays {
  const rnd = lcg(opts.seed ?? 12345);
  const intervalSec = opts.intervalSec ?? 300;
  const t0 = opts.t0 ?? 1_700_000_000 - (1_700_000_000 % intervalSec);
  const t = new Float64Array(n);
  const o = new Float64Array(n);
  const h = new Float64Array(n);
  const l = new Float64Array(n);
  const c = new Float64Array(n);
  const v = new Float64Array(n);
  let price = opts.start ?? 100;
  for (let i = 0; i < n; i++) {
    t[i] = t0 + i * intervalSec;
    const gap = (rnd() - 0.5) * 0.4;
    const open = Math.max(1, price + gap);
    const move = (rnd() - 0.5) * 3 + 0.02 * Math.sin(i / 17);
    const close = Math.max(1, open + move);
    const hi = Math.max(open, close) + rnd() * 1.2;
    const lo = Math.max(0.5, Math.min(open, close) - rnd() * 1.2);
    o[i] = open;
    h[i] = hi;
    l[i] = Math.min(lo, open, close);
    c[i] = close;
    v[i] = Math.floor(100 + rnd() * 5000 + (rnd() < 0.05 ? 40000 : 0));
    price = close;
  }
  return { t, o, h, l, c, v, length: n, intervalSec, tz: opts.tz ?? 'UTC' };
}

/** NaN-aware element equality (exact). */
export function sameSeries(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x !== y && !(x !== x && y !== y)) return false;
  }
  return true;
}

/** First index where two series differ (NaN-aware), or -1. */
export function firstDiff(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i];
    const y = b[i];
    if (x !== y && !(x !== x && y !== y)) return i;
  }
  return -1;
}

/** Max abs difference of two series; NaN positions must match exactly (returns Infinity otherwise). */
export function maxAbsDiff(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) return Infinity;
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x !== x || y !== y) {
      if (x === x || y === y) return Infinity;
      continue;
    }
    m = Math.max(m, Math.abs(x - y));
  }
  return m;
}

export const f64 = (a: number[]): Float64Array => Float64Array.from(a);

/** Slice every array of a CandleArrays to the first k bars (new typed arrays, so truncation is a real copy). */
export function headCandles(c: CandleArrays, k: number): CandleArrays {
  return {
    t: c.t.slice(0, k),
    o: c.o.slice(0, k),
    h: c.h.slice(0, k),
    l: c.l.slice(0, k),
    c: c.c.slice(0, k),
    v: c.v.slice(0, k),
    length: k,
    intervalSec: c.intervalSec,
    tz: c.tz,
  };
}
