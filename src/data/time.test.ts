import { describe, it, expect } from 'vitest';
import { barOpen, barEnd, isTradingTime, isTickAccepted, istParts, barsPerDay, marketPhase } from './time';

const ist = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) =>
  Date.UTC(y, mo - 1, d, h, mi, s) / 1000 - 19800;
const utc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) => Date.UTC(y, mo - 1, d, h, mi, s) / 1000;

describe('istParts', () => {
  it('computes day start, offset and weekday', () => {
    // Monday 15 Jan 2024 10:30 IST
    const p = istParts(ist(2024, 1, 15, 10, 30));
    expect(p.dayStart).toBe(ist(2024, 1, 15));
    expect(p.offset).toBe(10 * 3600 + 1800);
    expect(p.dow).toBe(1);
  });
  it('IST date differs from UTC date late in the UTC day', () => {
    // 20:00 UTC on Sunday 14 Jan is 01:30 IST Monday 15 Jan
    const p = istParts(utc(2024, 1, 14, 20, 0));
    expect(p.dow).toBe(1);
    expect(p.dayStart).toBe(ist(2024, 1, 15));
  });
});

describe('barOpen — NSE', () => {
  it('aligns 5m bars to 09:15', () => {
    expect(barOpen('nse', '5m', ist(2024, 1, 15, 9, 15, 0))).toBe(ist(2024, 1, 15, 9, 15));
    expect(barOpen('nse', '5m', ist(2024, 1, 15, 9, 19, 59))).toBe(ist(2024, 1, 15, 9, 15));
    expect(barOpen('nse', '5m', ist(2024, 1, 15, 9, 20, 0))).toBe(ist(2024, 1, 15, 9, 20));
  });
  it('1h bars open at :15 and the last one is the 15:15 stub', () => {
    expect(barOpen('nse', '1h', ist(2024, 1, 15, 10, 14, 59))).toBe(ist(2024, 1, 15, 9, 15));
    expect(barOpen('nse', '1h', ist(2024, 1, 15, 10, 15, 0))).toBe(ist(2024, 1, 15, 10, 15));
    expect(barOpen('nse', '1h', ist(2024, 1, 15, 15, 29, 0))).toBe(ist(2024, 1, 15, 15, 15));
    expect(barEnd('nse', '1h', ist(2024, 1, 15, 15, 15))).toBe(ist(2024, 1, 15, 15, 30));
    expect(barEnd('nse', '1h', ist(2024, 1, 15, 9, 15))).toBe(ist(2024, 1, 15, 10, 15));
  });
  it('4h bars: 09:15 and 13:15', () => {
    expect(barOpen('nse', '4h', ist(2024, 1, 15, 12, 0))).toBe(ist(2024, 1, 15, 9, 15));
    expect(barOpen('nse', '4h', ist(2024, 1, 15, 13, 15))).toBe(ist(2024, 1, 15, 13, 15));
    expect(barOpen('nse', '4h', ist(2024, 1, 15, 15, 0))).toBe(ist(2024, 1, 15, 13, 15));
  });
  it('rejects pre-open, post-close and weekends', () => {
    expect(barOpen('nse', '5m', ist(2024, 1, 15, 9, 14, 59))).toBeNull();
    expect(barOpen('nse', '5m', ist(2024, 1, 15, 15, 36, 0))).toBeNull();
    expect(barOpen('nse', '5m', ist(2024, 1, 13, 11, 0))).toBeNull(); // Saturday
    expect(barOpen('nse', '1d', ist(2024, 1, 14, 11, 0))).toBeNull(); // Sunday
  });
  it('folds closing-auction ticks (15:30–15:35) into the last bar', () => {
    expect(barOpen('nse', '5m', ist(2024, 1, 15, 15, 30, 30))).toBe(ist(2024, 1, 15, 15, 25));
    expect(isTradingTime('nse', ist(2024, 1, 15, 15, 30, 30))).toBe(false);
    expect(isTickAccepted('nse', ist(2024, 1, 15, 15, 30, 30))).toBe(true);
  });
  it('daily bars open at IST midnight; weekly at Monday IST midnight', () => {
    expect(barOpen('nse', '1d', ist(2024, 1, 17, 13, 0))).toBe(ist(2024, 1, 17));
    expect(barOpen('nse', '1w', ist(2024, 1, 19, 13, 0))).toBe(ist(2024, 1, 15)); // Friday → Monday
    expect(barOpen('nse', '1w', ist(2024, 1, 15, 9, 20))).toBe(ist(2024, 1, 15));
  });
  it('is idempotent: the open of an open is itself', () => {
    for (const iv of ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '1d', '1w'] as const) {
      const o = barOpen('nse', iv, ist(2024, 1, 16, 11, 7, 33))!;
      expect(barOpen('nse', iv, o)).toBe(o);
    }
  });
});

describe('barOpen — 24/7 (crypto/sim)', () => {
  it('floors to UTC multiples', () => {
    expect(barOpen('crypto24x7', '5m', utc(2024, 1, 15, 10, 7, 20))).toBe(utc(2024, 1, 15, 10, 5));
    expect(barOpen('crypto24x7', '4h', utc(2024, 1, 15, 10, 7, 20))).toBe(utc(2024, 1, 15, 8, 0));
    expect(barOpen('crypto24x7', '1d', utc(2024, 1, 15, 23, 59, 59))).toBe(utc(2024, 1, 15));
  });
  it('weekly bars start Monday 00:00 UTC', () => {
    expect(barOpen('crypto24x7', '1w', utc(2024, 1, 20, 12, 0))).toBe(utc(2024, 1, 15)); // Saturday → Mon 15 Jan
    expect(barOpen('crypto24x7', '1w', utc(2024, 1, 15, 0, 0, 0))).toBe(utc(2024, 1, 15));
    expect(barOpen('crypto24x7', '1w', utc(2024, 1, 14, 23, 59, 59))).toBe(utc(2024, 1, 8));
  });
  it('never returns null and barEnd adds one interval', () => {
    const o = barOpen('sim24x7', '15m', utc(2024, 1, 14, 3, 3, 3))!;
    expect(o).not.toBeNull();
    expect(barEnd('sim24x7', '15m', o)).toBe(o + 900);
  });
});

describe('misc', () => {
  it('barsPerDay is sensible', () => {
    expect(barsPerDay('crypto24x7', '1h')).toBe(24);
    expect(barsPerDay('nse', '5m')).toBeCloseTo((75 * 5) / 7, 6);
  });
  it('marketPhase', () => {
    expect(marketPhase('crypto24x7', 0)).toBe('always');
    expect(marketPhase('nse', ist(2024, 1, 15, 11, 0) * 1000)).toBe('open');
    expect(marketPhase('nse', ist(2024, 1, 15, 17, 0) * 1000)).toBe('closed');
  });
});
