// Pure geometry helpers for drawings (screen space unless noted). No DOM, no chart.

export interface LevelPrice {
  level: number;
  price: number;
}

/** Fib levels between p1 (swing start, level 1) and p2 (swing end, level 0) — the TradingView convention. */
export function fibLevels(p1: number, p2: number, levels: number[]): LevelPrice[] {
  return levels.map((level) => ({ level, price: p2 + (p1 - p2) * level }));
}

export interface PositionStats {
  risk: number;
  reward: number;
  rr: number;
  riskPct: number;
  rewardPct: number;
  valid: boolean;
}

/** side 'long': stop below entry, target above. 'short': the reverse. `valid` is false if the levels are on the wrong side. */
export function positionStats(entry: number, stop: number, target: number, side: 'long' | 'short'): PositionStats {
  const sign = side === 'long' ? 1 : -1;
  const risk = (entry - stop) * sign;
  const reward = (target - entry) * sign;
  const rr = risk > 0 ? reward / risk : 0;
  return {
    risk,
    reward,
    rr,
    riskPct: entry !== 0 ? (risk / entry) * 100 : 0,
    rewardPct: entry !== 0 ? (reward / entry) * 100 : 0,
    valid: risk > 0 && reward > 0,
  };
}

export interface MeasureStats {
  dPrice: number;
  dPct: number;
  bars: number;
  seconds: number;
}

export function measureStats(p1: { t: number; p: number }, p2: { t: number; p: number }, intervalSec: number): MeasureStats {
  const dPrice = p2.p - p1.p;
  const seconds = p2.t - p1.t;
  return {
    dPrice,
    dPct: p1.p !== 0 ? (dPrice / p1.p) * 100 : 0,
    bars: intervalSec > 0 ? Math.round(seconds / intervalSec) : 0,
    seconds,
  };
}

export function formatDuration(sec: number): string {
  let s = Math.abs(Math.round(sec));
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  const parts: string[] = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m && d === 0) parts.push(`${m}m`);
  return parts.length ? parts.join(' ') : '0m';
}

/** distance from point (px,py) to the segment (x1,y1)-(x2,y2) */
export function distToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export function pointInRect(px: number, py: number, x: number, y: number, w: number, h: number): boolean {
  const x0 = Math.min(x, x + w);
  const x1 = Math.max(x, x + w);
  const y0 = Math.min(y, y + h);
  const y1 = Math.max(y, y + h);
  return px >= x0 && px <= x1 && py >= y0 && py <= y1;
}

/** ray-casting point-in-polygon; `pts` is a flat [x0,y0,x1,y1,…] array */
export function pointInPoly(px: number, py: number, pts: number[]): boolean {
  let inside = false;
  const n = pts.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = pts[i * 2];
    const yi = pts[i * 2 + 1];
    const xj = pts[j * 2];
    const yj = pts[j * 2 + 1];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Clip a line through (x1,y1)-(x2,y2) to the rectangle [0,w]×[0,h] (Liang–Barsky).
 * extendLeft/extendRight make the line infinite beyond the first/second point. Returns null if nothing is visible.
 */
export function clipLine(x1: number, y1: number, x2: number, y2: number, w: number, h: number, extendLeft: boolean, extendRight: boolean): [number, number, number, number] | null {
  const dx = x2 - x1;
  const dy = y2 - y1;
  let t0 = extendLeft ? -Infinity : 0;
  let t1 = extendRight ? Infinity : 1;
  const p = [-dx, dx, -dy, dy];
  const q = [x1 - 0, w - x1, y1 - 0, h - y1];
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) {
      if (q[i] < 0) return null; // parallel and outside
    } else {
      const r = q[i] / p[i];
      if (p[i] < 0) {
        if (r > t1) return null;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return null;
        if (r < t1) t1 = r;
      }
    }
  }
  if (!Number.isFinite(t0) || !Number.isFinite(t1)) return null; // zero-length line
  return [x1 + t0 * dx, y1 + t0 * dy, x1 + t1 * dx, y1 + t1 * dy];
}

export interface OHLC {
  o: number;
  h: number;
  l: number;
  c: number;
}

/**
 * Magnet: snap `price` to the bar's O/H/L/C. 'weak' snaps only when within `thresholdPx` (given price→px scale),
 * 'strong' always snaps to the nearest value.
 */
export function snapToOHLC(price: number, bar: OHLC, mode: 'off' | 'weak' | 'strong', pxPerPrice: number, thresholdPx = 12): number {
  if (mode === 'off') return price;
  let best = bar.o;
  let bd = Math.abs(price - bar.o);
  for (const v of [bar.h, bar.l, bar.c]) {
    const d = Math.abs(price - v);
    if (d < bd) {
      bd = d;
      best = v;
    }
  }
  if (mode === 'strong') return best;
  return bd * pxPerPrice <= thresholdPx ? best : price;
}

/** parallel-channel offset: vertical distance (price) between the base line and the line through (t3,p3) */
export function lineValueAt(t1: number, p1: number, t2: number, p2: number, t: number): number {
  if (t2 === t1) return p1;
  return p1 + ((p2 - p1) * (t - t1)) / (t2 - t1);
}
