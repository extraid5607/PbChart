// Causal market-structure engine shared by the Smart-Money indicators (original implementation of public concepts).
//
// Pivots are confirmed `swingLen` bars after they form. Everything the engine reports carries the bar at which it became
// known, and nothing is ever revised afterwards, so indicators built on it never repaint.

import type { CandleArrays } from '../indicators/types';

export interface Pivot {
  /** bar index of the swing extreme */
  idx: number;
  price: number;
  /** bar index at which the pivot became known (idx + swingLen) */
  confirmedAt: number;
  kind: 'high' | 'low';
  /** HH/LH for highs, HL/LL for lows; null for the first pivot of its kind */
  label: 'HH' | 'LH' | 'HL' | 'LL' | null;
}

export interface StructureBreak {
  /** BOS = break in the direction of the trend, CHoCH = first break against it (or the very first break) */
  type: 'BOS' | 'CHoCH';
  /** +1 broke a swing high, -1 broke a swing low */
  dir: 1 | -1;
  pivot: Pivot;
  /** bar that broke the level */
  breakIdx: number;
}

export interface StructureParams {
  swingLen: number;
  /** true = a bar CLOSE beyond the level breaks it, false = a wick is enough */
  useClose: boolean;
}

export interface StructureResult {
  pivots: Pivot[];
  breaks: StructureBreak[];
}

export function analyzeStructure(c: CandleArrays, p: StructureParams): StructureResult {
  const L = Math.max(1, Math.floor(p.swingLen));
  const n = c.length;
  const pivots: Pivot[] = [];
  const breaks: StructureBreak[] = [];
  let lastHigh: Pivot | null = null;
  let lastLow: Pivot | null = null;
  let highBroken = false;
  let lowBroken = false;
  let prevHigh: Pivot | null = null;
  let prevLow: Pivot | null = null;
  let trend: 0 | 1 | -1 = 0;

  for (let j = 0; j < n; j++) {
    // 1) the pivot that completes at this bar (index j - L)
    const i = j - L;
    if (i >= L) {
      let isHigh = true;
      let isLow = true;
      for (let k = 1; k <= L; k++) {
        // strict on the left, non-strict on the right: flat tops/bottoms produce ONE pivot (the first)
        if (!(c.h[i] > c.h[i - k]) || !(c.h[i] >= c.h[i + k])) isHigh = false;
        if (!(c.l[i] < c.l[i - k]) || !(c.l[i] <= c.l[i + k])) isLow = false;
        if (!isHigh && !isLow) break;
      }
      if (isHigh) {
        const pv: Pivot = { idx: i, price: c.h[i], confirmedAt: j, kind: 'high', label: prevHigh ? (c.h[i] > prevHigh.price ? 'HH' : 'LH') : null };
        pivots.push(pv);
        prevHigh = pv;
        lastHigh = pv;
        highBroken = false;
      }
      if (isLow) {
        const pv: Pivot = { idx: i, price: c.l[i], confirmedAt: j, kind: 'low', label: prevLow ? (c.l[i] > prevLow.price ? 'HL' : 'LL') : null };
        pivots.push(pv);
        prevLow = pv;
        lastLow = pv;
        lowBroken = false;
      }
    }

    // 2) did this bar break the most recent unbroken swing level?
    const upLevel = lastHigh && !highBroken ? lastHigh.price : NaN;
    const dnLevel = lastLow && !lowBroken ? lastLow.price : NaN;
    const up = !Number.isNaN(upLevel) && (p.useClose ? c.c[j] > upLevel : c.h[j] > upLevel);
    const dn = !Number.isNaN(dnLevel) && (p.useClose ? c.c[j] < dnLevel : c.l[j] < dnLevel);
    let dir: 1 | -1 | 0 = 0;
    if (up && dn) dir = c.c[j] >= c.o[j] ? 1 : -1;
    else if (up) dir = 1;
    else if (dn) dir = -1;
    if (dir === 1 && lastHigh) {
      breaks.push({ type: trend === -1 ? 'CHoCH' : 'BOS', dir: 1, pivot: lastHigh, breakIdx: j });
      highBroken = true;
      trend = 1;
    } else if (dir === -1 && lastLow) {
      breaks.push({ type: trend === 1 ? 'CHoCH' : 'BOS', dir: -1, pivot: lastLow, breakIdx: j });
      lowBroken = true;
      trend = -1;
    }
  }
  return { pivots, breaks };
}
