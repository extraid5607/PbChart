import { describe, it, expect } from 'vitest';
import { heikinAshi, heikinNext } from './heikin';
import { formatCountdown, formatPct, formatPrice, formatVolume, resolveTz, withAlpha, formatTick, TICK } from './format';

describe('heikinAshi', () => {
  it('matches hand-computed values', () => {
    const cs = [
      { t: 1, o: 10, h: 12, l: 9, c: 11, v: 5 },
      { t: 2, o: 11, h: 14, l: 10, c: 13, v: 6 },
    ];
    const ha = heikinAshi(cs);
    // bar 1: close=(10+12+9+11)/4=10.5, open=(10+11)/2=10.5, high=max(12,10.5,10.5)=12, low=9
    expect(ha[0]).toEqual({ t: 1, o: 10.5, h: 12, l: 9, c: 10.5, v: 5 });
    // bar 2: close=(11+14+10+13)/4=12, open=(10.5+10.5)/2=10.5, high=14, low=min(10,10.5,12)=10
    expect(ha[1]).toEqual({ t: 2, o: 10.5, h: 14, l: 10, c: 12, v: 6 });
  });
  it('heikinNext equals the batch result (incremental live updates are consistent)', () => {
    const cs = Array.from({ length: 50 }, (_, i) => ({ t: i, o: 100 + i, h: 103 + i, l: 98 + i, c: 101 + (i % 3), v: 1 }));
    const batch = heikinAshi(cs);
    let prev: (typeof cs)[number] | undefined;
    cs.forEach((c, i) => {
      prev = heikinNext(prev, c);
      expect(prev).toEqual(batch[i]);
    });
  });
});

describe('format helpers', () => {
  it('prices, volumes, percentages, countdown', () => {
    expect(formatPrice(1234.5, 2)).toBe('1,234.50');
    expect(formatPrice(NaN, 2)).toBe('—');
    expect(formatVolume(1_500_000)).toBe('1.50M');
    expect(formatVolume(999)).toBe('999');
    expect(formatPct(1.234)).toBe('+1.23%');
    expect(formatPct(-0.5)).toBe('-0.50%');
    expect(formatCountdown(65)).toBe('01:05');
    expect(formatCountdown(3725)).toBe('1:02:05');
  });
  it('withAlpha converts hex only', () => {
    expect(withAlpha('#ff0000', 0.5)).toBe('rgba(255,0,0,0.5)');
    expect(withAlpha('#0f0', 1)).toBe('rgba(0,255,0,1)');
    expect(withAlpha('rgb(1,2,3)', 0.5)).toBe('rgb(1,2,3)');
  });
  it('daily bars are labelled in the exchange tz; intraday uses the user tz', () => {
    expect(resolveTz('local', { tz: 'Asia/Kolkata' }, '1d')).toBe('Asia/Kolkata');
    expect(resolveTz('local', { tz: 'Asia/Kolkata' }, '5m')).toBe('local');
  });
  it('formats ticks in a fixed zone', () => {
    // 2024-01-15 04:00:00 UTC = 09:30 IST
    const t = Date.UTC(2024, 0, 15, 4, 0, 0) / 1000;
    expect(formatTick(t, 'Asia/Kolkata', TICK.Time)).toBe('09:30');
    expect(formatTick(t, 'UTC', TICK.Time)).toBe('04:00');
  });
});
