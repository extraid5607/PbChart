import { describe, it, expect } from 'vitest';
import { TimeMapper } from '../src/chart/timeMapper';

describe('TimeMapper', () => {
  const m = new TimeMapper();
  // 3 bars of 60s, then a 1-hour gap (session break), then 2 more bars
  m.setBars([1000, 1060, 1120, 4720, 4780], 60);

  it('maps existing bars to integer logical indices', () => {
    expect(m.timeToLogical(1000)).toBe(0);
    expect(m.timeToLogical(1120)).toBe(2);
    expect(m.timeToLogical(4780)).toBe(4);
  });

  it('collapses session gaps like LWC does', () => {
    // halfway through the gap is halfway between index 2 and 3
    expect(m.timeToLogical(1120 + 1800)).toBeCloseTo(2.5, 6);
  });

  it('extrapolates beyond the last bar by interval', () => {
    expect(m.timeToLogical(4780 + 180)).toBeCloseTo(7, 6);
  });

  it('extrapolates before the first bar', () => {
    expect(m.timeToLogical(1000 - 120)).toBeCloseTo(-2, 6);
  });

  it('round-trips', () => {
    for (const t of [880, 1000, 1030, 1120, 3000, 4720, 4780, 5200]) {
      expect(m.logicalToTime(m.timeToLogical(t))).toBeCloseTo(t, 6);
    }
  });

  it('handles empty data', () => {
    const e = new TimeMapper();
    expect(e.timeToLogical(123)).toBe(0);
    expect(e.nearestIndex(3)).toBe(-1);
  });
});
