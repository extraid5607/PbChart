import { describe, expect, it } from 'vitest';
import type { CandleRow } from '../../shared/protocol';
import { aggregateIntraday, aggregateWeekly, clipRange, convertAngelRows, intradayBucketStart, mergeCandles, weekStart } from './aggregate';
import { formatIstIso, formatIstMinute, isMarketOpen, istMidnight, istWeekdayMon0, nextIst0030, parseIstTimestamp } from '../util/time';

// 2024-01-15 is a Monday. 00:00Z = 1705276800.
const D = 1705276800;
const ist = (day: number, h: number, m = 0) => D + day * 86400 + h * 3600 + m * 60 - 19800; // IST wall clock on 2024-01-15 + day

describe('time helpers (fixed vectors)', () => {
  it('Angel IST timestamp -> UNIX seconds', () => {
    expect(parseIstTimestamp('2024-01-15T09:15:00+05:30')).toBe(1705290300); // 03:45:00Z
    expect(parseIstTimestamp('2024-01-15T00:00:00+05:30')).toBe(1705276800 - 19800);
    expect(parseIstTimestamp('2024-01-15 09:15')).toBe(1705290300); // no offset: IST assumed
    expect(parseIstTimestamp('2024-01-15T03:45:00Z')).toBe(1705290300);
    expect(parseIstTimestamp('2024-01-15T09:15:00+0530')).toBe(1705290300);
    expect(parseIstTimestamp('2024-02-29T15:29:00+05:30')).toBe(Date.UTC(2024, 1, 29, 9, 59) / 1000);
    expect(parseIstTimestamp('2023-12-31T23:59:00+05:30')).toBe(Date.UTC(2023, 11, 31, 18, 29) / 1000);
  });
  it('rejects garbage', () => {
    for (const s of ['', 'x', '2024-13-01T00:00:00+05:30', '2024-01-15T25:00:00+05:30', null, 5, '2024-01-15']) expect(parseIstTimestamp(s as never)).toBeNaN();
  });
  it('formatting round-trips', () => {
    const t = parseIstTimestamp('2024-01-15T09:15:00+05:30');
    expect(formatIstMinute(t)).toBe('2024-01-15 09:15');
    expect(formatIstIso(t)).toBe('2024-01-15T09:15:00+05:30');
    for (const sec of [0, 86399, 1705290300, 1717200000, 4102444800]) expect(parseIstTimestamp(formatIstIso(sec))).toBe(sec);
    // IST day rollover relative to UTC: 2024-01-14T20:00Z is already 2024-01-15 01:30 IST
    expect(formatIstMinute(Date.UTC(2024, 0, 14, 20, 0) / 1000)).toBe('2024-01-15 01:30');
  });
  it('IST weekday + midnight + market hours', () => {
    expect(istWeekdayMon0(ist(0, 10))).toBe(0); // Monday
    expect(istWeekdayMon0(ist(5, 10))).toBe(5); // Saturday
    expect(istWeekdayMon0(ist(6, 0))).toBe(6); // Sunday 00:00 IST
    expect(istMidnight(ist(0, 9, 15))).toBe(D - 19800);
    const open = (sec: number) => isMarketOpen(sec * 1000);
    expect(open(ist(0, 9, 14))).toBe(false);
    expect(open(ist(0, 9, 15))).toBe(true);
    expect(open(ist(0, 15, 29))).toBe(true);
    expect(open(ist(0, 15, 30))).toBe(false);
    expect(open(ist(5, 10))).toBe(false); // Saturday
    expect(open(ist(4, 10))).toBe(true); // Friday
  });
  it('next 00:30 IST', () => {
    expect(nextIst0030(ist(0, 10))).toBe(ist(1, 0, 30));
    expect(nextIst0030(ist(0, 0, 10))).toBe(ist(0, 0, 30));
    expect(nextIst0030(ist(0, 0, 30))).toBe(ist(1, 0, 30));
  });
});

describe('convertAngelRows', () => {
  it('converts valid rows and drops malformed / impossible ones', () => {
    const { rows, dropped } = convertAngelRows([
      ['2024-01-15T09:15:00+05:30', 100, 105, 99, 104, 1234],
      ['2024-01-15T09:16:00+05:30', '104', '106', '103', '105.5', '10'], // numeric strings tolerated
      ['2024-01-15T09:17:00+05:30', 100, 99, 101, 100, 5], // high < low
      ['2024-01-15T09:18:00+05:30', 100, 100, 100, 101, 5], // close above high
      ['2024-01-15T09:19:00+05:30', 0, 0, 0, 0, 5], // zero prices
      ['bad', 1, 1, 1, 1, 1],
      ['2024-01-15T09:20:00+05:30', 100, 101, 99],
      null,
      ['2024-01-15T09:21:00+05:30', 100, 101, 99, 100, -1], // negative volume
    ]);
    expect(rows).toEqual([
      [1705290300, 100, 105, 99, 104, 1234],
      [1705290360, 104, 106, 103, 105.5, 10],
    ]);
    expect(dropped).toBe(7);
  });
  it('non-array input -> empty', () => {
    expect(convertAngelRows(undefined)).toEqual({ rows: [], dropped: 0 });
  });
});

describe('mergeCandles', () => {
  it('dedupes by t (last wins) and sorts ascending', () => {
    const a: CandleRow[] = [
      [300, 1, 2, 0.5, 1.5, 10],
      [100, 1, 2, 0.5, 1.5, 10],
    ];
    const b: CandleRow[] = [
      [300, 9, 9, 9, 9, 99],
      [200, 1, 2, 0.5, 1.5, 10],
    ];
    expect(mergeCandles([a, b]).map((r) => r[0])).toEqual([100, 200, 300]);
    expect(mergeCandles([a, b])[2]).toEqual([300, 9, 9, 9, 9, 99]);
    expect(mergeCandles([])).toEqual([]);
  });
});

// A trading day of 1h candles as Angel returns them: 09:15 … 15:15 (the last bar is partial, to 15:30)
const hourly = (day: number, base: number): CandleRow[] =>
  [9, 10, 11, 12, 13, 14, 15].map((h, i) => [ist(day, h, 15), base + i, base + i + 2, base + i - 1, base + i + 1, 100 * (i + 1)] as CandleRow);

describe('intraday aggregation (2h / 4h from 1h)', () => {
  const day = [...hourly(0, 100), ...hourly(1, 200)];
  it('4h: 09:15–13:15 and 13:15–15:30, never spanning days', () => {
    const out = aggregateIntraday(day, 14400);
    expect(out.map((r) => r[0])).toEqual([ist(0, 9, 15), ist(0, 13, 15), ist(1, 9, 15), ist(1, 13, 15)]);
    // bucket 1 of day 0 = bars 09:15,10:15,11:15,12:15 (base 100..103)
    expect(out[0]).toEqual([ist(0, 9, 15), 100, 105, 99, 104, 100 + 200 + 300 + 400]);
    // bucket 2 = 13:15,14:15,15:15 (base 104..106)
    expect(out[1]).toEqual([ist(0, 13, 15), 104, 108, 103, 107, 500 + 600 + 700]);
  });
  it('2h: 09:15, 11:15, 13:15 and the 15:15 stub', () => {
    const out = aggregateIntraday(hourly(0, 100), 7200);
    expect(out.map((r) => r[0])).toEqual([ist(0, 9, 15), ist(0, 11, 15), ist(0, 13, 15), ist(0, 15, 15)]);
    expect(out[0]).toEqual([ist(0, 9, 15), 100, 103, 99, 102, 300]); // o first, h max(102,103)=103, l min(99,100)=99, c last close
    expect(out[3]).toEqual([ist(0, 15, 15), 106, 108, 105, 107, 700]);
  });
  it('bucket start function is open-aligned even across the UTC date line', () => {
    expect(intradayBucketStart(ist(0, 12, 15), 14400)).toBe(ist(0, 9, 15));
    expect(intradayBucketStart(ist(0, 13, 15), 14400)).toBe(ist(0, 13, 15));
    expect(intradayBucketStart(ist(0, 15, 15), 14400)).toBe(ist(0, 13, 15));
    expect(intradayBucketStart(ist(3, 9, 15), 7200)).toBe(ist(3, 9, 15));
  });
  it('empty in, empty out', () => {
    expect(aggregateIntraday([], 7200)).toEqual([]);
  });
});

describe('weekly aggregation (from 1d, IST-midnight stamped)', () => {
  const daily = (day: number, p: number): CandleRow => [ist(day, 0), p, p + 3, p - 2, p + 1, 1000 + day];
  it('weeks start Monday 00:00 IST; a holiday Monday still stamps the week at Monday', () => {
    const rows: CandleRow[] = [
      // week of Mon 2024-01-08 (day -7): Tue..Fri only (Monday holiday)
      daily(-6, 90),
      daily(-5, 91),
      daily(-4, 92),
      daily(-3, 93),
      // week of Mon 2024-01-15 (day 0): Mon..Fri
      daily(0, 100),
      daily(1, 101),
      daily(2, 102),
      daily(3, 103),
      daily(4, 104),
      // Mon 2024-01-22 (day 7) alone
      daily(7, 110),
    ];
    const out = aggregateWeekly(rows);
    expect(out.map((r) => r[0])).toEqual([ist(-7, 0), ist(0, 0), ist(7, 0)]);
    expect(out[0]).toEqual([ist(-7, 0), 90, 96, 88, 94, 4 * 1000 - 6 - 5 - 4 - 3]);
    expect(out[1]).toEqual([ist(0, 0), 100, 107, 98, 105, 5000 + 0 + 1 + 2 + 3 + 4]);
    expect(out[2][0]).toBe(ist(7, 0));
  });
  it('weekStart: Sunday belongs to the previous Monday', () => {
    expect(weekStart(ist(6, 12))).toBe(ist(0, 0));
    expect(weekStart(ist(7, 0))).toBe(ist(7, 0));
    expect(weekStart(ist(0, 0))).toBe(ist(0, 0));
  });
});

describe('clipRange', () => {
  it('inclusive bounds on the open time', () => {
    const rows: CandleRow[] = [10, 20, 30].map((t) => [t, 1, 1, 1, 1, 1]);
    expect(clipRange(rows, 20, 30).map((r) => r[0])).toEqual([20, 30]);
    expect(clipRange(rows, 11, 29).map((r) => r[0])).toEqual([20]);
  });
});
