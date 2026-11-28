// Maps between real timestamps (UNIX seconds) and Lightweight Charts "logical" bar indices.
// Needed because LWC only knows times that exist in the series: drawings / overlays that
// extend into the future (or sit between bars) must be positioned through the logical axis.
//
// Rules:
//  - inside the data range, a time between two bars interpolates linearly between their indices
//    (so session gaps such as overnight/weekends collapse exactly like LWC collapses them)
//  - beyond the last bar, time advances by exactly one logical step per `intervalSec`
//  - before the first bar, the same in the other direction

import type { IChartApi } from 'lightweight-charts';

/** the one method of the time-scale API this module needs (keeps the helper testable without a real chart) */
export interface LogicalScale {
  logicalToCoordinate(logical: never): number | null;
}

/**
 * x pixel (CSS px) of a logical bar index, fractional positions included.
 * Lightweight Charts 5.3 returns 0 from logicalToCoordinate() for any NON-INTEGER index (verified in a browser test), which
 * would draw things between bars at the far-left edge. Whole indices are exact, so interpolate between the two neighbours.
 */
export function logicalToX(ts: LogicalScale, logical: number): number | null {
  if (!Number.isFinite(logical)) return null;
  const f = Math.floor(logical);
  const a = ts.logicalToCoordinate(f as never);
  if (a === null) return null;
  if (f === logical) return a as number;
  const b = ts.logicalToCoordinate((f + 1) as never);
  if (b === null) return null;
  return (a as number) + ((b as number) - (a as number)) * (logical - f);
}

export class TimeMapper {
  private times: number[] = [];
  private intervalSec = 60;

  setBars(times: ArrayLike<number>, intervalSec: number): void {
    this.times = Array.from(times);
    this.intervalSec = intervalSec > 0 ? intervalSec : 60;
  }

  get length(): number {
    return this.times.length;
  }

  get interval(): number {
    return this.intervalSec;
  }

  /** index of the last bar whose time <= t, or -1 */
  private floorIndex(t: number): number {
    const a = this.times;
    let lo = 0;
    let hi = a.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (a[mid] <= t) {
        ans = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return ans;
  }

  timeToLogical(t: number): number {
    const a = this.times;
    const n = a.length;
    if (n === 0) return 0;
    if (t >= a[n - 1]) return n - 1 + (t - a[n - 1]) / this.intervalSec;
    if (t <= a[0]) return (t - a[0]) / this.intervalSec;
    const i = this.floorIndex(t);
    const span = a[i + 1] - a[i];
    return i + (span > 0 ? (t - a[i]) / span : 0);
  }

  logicalToTime(logical: number): number {
    const a = this.times;
    const n = a.length;
    if (n === 0) return 0;
    if (logical >= n - 1) return a[n - 1] + (logical - (n - 1)) * this.intervalSec;
    if (logical <= 0) return a[0] + logical * this.intervalSec;
    const i = Math.floor(logical);
    return a[i] + (logical - i) * (a[i + 1] - a[i]);
  }

  /** x pixel (in chart CSS pixels) for a time, or null if the time scale is not ready */
  timeToX(chart: IChartApi, t: number): number | null {
    return logicalToX(chart.timeScale() as unknown as LogicalScale, this.timeToLogical(t));
  }

  /** time (UNIX s) at an x pixel, or null if the time scale is not ready */
  xToTime(chart: IChartApi, x: number): number | null {
    const l = chart.timeScale().coordinateToLogical(x);
    return l === null ? null : this.logicalToTime(l as number);
  }

  /** nearest bar index for a logical position, clamped to existing bars (-1 if no bars) */
  nearestIndex(logical: number): number {
    const n = this.times.length;
    if (n === 0) return -1;
    return Math.min(n - 1, Math.max(0, Math.round(logical)));
  }

  timeAt(index: number): number | undefined {
    return this.times[index];
  }
}
