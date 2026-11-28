// Volume profile from candles. APPROXIMATION: without trade data each candle's volume is spread uniformly over the rows its
// [low, high] range overlaps, and buy/sell is split by candle direction (close >= open => buy). It shows where time and volume
// were spent, not exact traded volume per price.

import type { Candle } from '../types';
import type { VolumeProfile, VolumeProfileRow } from './types';

export interface VPOptions {
  /** number of equal-height rows (clamped to 1..1000) */
  rows: number;
  /** share of total volume inside the value area (default 0.7) */
  valueAreaPct?: number;
}

export function computeVolumeProfile(candles: Candle[], opts: VPOptions): VolumeProfile | null {
  const n = Math.max(1, Math.min(1000, Math.floor(opts.rows)));
  let pMin = Infinity;
  let pMax = -Infinity;
  let total = 0;
  for (const c of candles) {
    if (!Number.isFinite(c.h) || !Number.isFinite(c.l) || !Number.isFinite(c.v) || c.v < 0) continue;
    if (c.l < pMin) pMin = c.l;
    if (c.h > pMax) pMax = c.h;
    total += c.v;
  }
  if (!(total > 0) || !(pMax > pMin)) return null;

  const rh = (pMax - pMin) / n;
  const vol = new Float64Array(n);
  const buy = new Float64Array(n);
  const sell = new Float64Array(n);
  const share = new Float64Array(n);

  for (const c of candles) {
    if (!Number.isFinite(c.h) || !Number.isFinite(c.l) || !Number.isFinite(c.v) || c.v <= 0) continue;
    const up = c.c >= c.o;
    const lo = c.l;
    const hi = c.h;
    if (hi <= lo) {
      const r = Math.min(n - 1, Math.max(0, Math.floor((lo - pMin) / rh + 1e-9)));
      vol[r] += c.v;
      (up ? buy : sell)[r] += c.v;
      continue;
    }
    const r0 = Math.max(0, Math.min(n - 1, Math.floor((lo - pMin) / rh + 1e-9)));
    const r1 = Math.max(0, Math.min(n - 1, Math.floor((hi - pMin) / rh - 1e-9)));
    let sum = 0;
    for (let r = r0; r <= r1; r++) {
      const a = Math.max(lo, pMin + r * rh);
      const b = Math.min(hi, pMin + (r + 1) * rh);
      const o = Math.max(0, b - a);
      share[r] = o;
      sum += o;
    }
    if (!(sum > 0)) {
      // numerically degenerate: put everything in the row of the midpoint
      const r = Math.min(n - 1, Math.max(0, Math.floor(((lo + hi) / 2 - pMin) / rh)));
      vol[r] += c.v;
      (up ? buy : sell)[r] += c.v;
      continue;
    }
    // normalise so the candle's volume is conserved exactly
    for (let r = r0; r <= r1; r++) {
      const v = (c.v * share[r]) / sum;
      vol[r] += v;
      (up ? buy : sell)[r] += v;
      share[r] = 0;
    }
  }

  const rows: VolumeProfileRow[] = [];
  for (let r = 0; r < n; r++) rows.push({ pLow: pMin + r * rh, pHigh: r === n - 1 ? pMax : pMin + (r + 1) * rh, vol: vol[r], buyVol: buy[r], sellVol: sell[r] });

  // POC: max volume, ties -> closest to the middle of the range
  const mid = (n - 1) / 2;
  let poc = 0;
  for (let r = 1; r < n; r++) {
    if (vol[r] > vol[poc] || (vol[r] === vol[poc] && Math.abs(r - mid) < Math.abs(poc - mid))) poc = r;
  }

  // Value area: start at POC, repeatedly add the pair of rows (above or below) with the larger combined volume. Ties go up.
  const pct = Math.min(1, Math.max(0.01, opts.valueAreaPct ?? 0.7));
  const target = total * pct;
  let lo = poc;
  let hi = poc;
  let acc = vol[poc];
  while (acc < target) {
    const canUp = hi + 1 < n;
    const canDn = lo - 1 >= 0;
    if (!canUp && !canDn) break;
    const up = canUp ? vol[hi + 1] + (hi + 2 < n ? vol[hi + 2] : 0) : -1;
    const dn = canDn ? vol[lo - 1] + (lo - 2 >= 0 ? vol[lo - 2] : 0) : -1;
    if (up >= dn) {
      acc += vol[++hi];
      if (hi + 1 < n) acc += vol[++hi];
    } else {
      acc += vol[--lo];
      if (lo - 1 >= 0) acc += vol[--lo];
    }
  }

  return { rows, rowHeight: rh, pMin, pMax, totalVol: total, pocIndex: poc, vah: rows[hi].pHigh, val: rows[lo].pLow };
}
