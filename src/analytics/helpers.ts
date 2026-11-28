// Small numeric helpers local to src/analytics (kept separate from src/indicators/ta.ts on purpose: analytics must not
// depend on the indicator library).

import type { CandleArrays } from '../indicators/types';

/** Wilder ATR. NaN until `period` bars exist; value at i uses bars <= i only. */
export function atr(c: CandleArrays, period = 14): Float64Array {
  const n = c.length;
  const out = new Float64Array(n).fill(NaN);
  if (n < period || period < 1) return out;
  let sum = 0;
  let prev = NaN;
  for (let i = 0; i < n; i++) {
    const tr = i === 0 ? c.h[i] - c.l[i] : Math.max(c.h[i] - c.l[i], Math.abs(c.h[i] - c.c[i - 1]), Math.abs(c.l[i] - c.c[i - 1]));
    if (i < period) {
      sum += tr;
      if (i === period - 1) {
        prev = sum / period;
        out[i] = prev;
      }
    } else {
      prev = (prev * (period - 1) + tr) / period;
      out[i] = prev;
    }
  }
  return out;
}

/** Number of decimals needed to print multiples of `step` without float noise. */
export function decimalsFor(step: number): number {
  if (!(step > 0)) return 8;
  return Math.min(10, Math.max(0, Math.ceil(-Math.log10(step) - 1e-9) + 1));
}

/** Round to the precision implied by `step` (e.g. idx * 0.05 -> 100.05, not 100.05000000000001). */
export function roundToStep(x: number, step: number): number {
  return Number(x.toFixed(decimalsFor(step)));
}
