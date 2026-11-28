import { describe, expect, it } from 'vitest';
import { TimeMapper, logicalToX, type LogicalScale } from './timeMapper';

/** behaves like Lightweight Charts 5.3: exact for whole indices, 0 for fractions (the bug logicalToX works around) */
const lwcLike = (barPx: number, x0 = 100): LogicalScale => ({
  logicalToCoordinate: ((l: number) => (Number.isInteger(l) ? x0 + l * barPx : 0)) as never,
});

describe('logicalToX', () => {
  it('is exact for whole indices', () => {
    expect(logicalToX(lwcLike(10), 5)).toBe(150);
    expect(logicalToX(lwcLike(10), -3)).toBe(70);
  });
  it('interpolates fractions instead of returning 0', () => {
    expect(logicalToX(lwcLike(10), 5.4)).toBeCloseTo(154, 9);
    expect(logicalToX(lwcLike(10), -2.25)).toBeCloseTo(77.5, 9);
  });
  it('propagates "not ready" and rejects NaN', () => {
    expect(logicalToX({ logicalToCoordinate: () => null }, 3.5)).toBeNull();
    expect(logicalToX(lwcLike(10), NaN)).toBeNull();
  });
});

describe('TimeMapper.timeToX (end to end with the fraction bug)', () => {
  it('places a time between two bars between their pixels', () => {
    const m = new TimeMapper();
    m.setBars([0, 60, 120, 180], 60);
    const chart = { timeScale: () => lwcLike(10) } as never;
    expect(m.timeToX(chart, 90)).toBeCloseTo(115, 9); // halfway between bar 1 (110) and bar 2 (120)
    expect(m.timeToX(chart, 180 + 24)).toBeCloseTo(134, 9); // 0.4 bar after the last bar (index 3 → x=130)
  });
});
