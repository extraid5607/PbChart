// Candle post-processing: Angel row conversion/validation, merge+dedupe, and hub-side aggregation of 2h/4h (from 1h)
// and 1w (from 1d). Pure functions, no I/O.

import type { CandleRow } from '../../shared/protocol';
import { DAY_SEC, NSE_OPEN_MIN, istMidnight, istWeekdayMon0, parseIstTimestamp } from '../util/time';

export interface ConvertResult {
  rows: CandleRow[];
  /** rows dropped because they were malformed or physically impossible */
  dropped: number;
}

/**
 * Convert Angel `getCandleData` rows `[ "2024-01-15T09:15:00+05:30", o, h, l, c, v ]` into `[t(sec UTC), o, h, l, c, v]`.
 * Rows that are not 6 elements, have a bad timestamp, non-finite/non-positive prices, or an impossible OHLC relation
 * (high below open/close/low, low above open/close) are DROPPED — a gap is better than a wrong candle.
 * UNVERIFIED: column order [ts, o, h, l, c, v] (recalled from the SDK docs).
 */
export function convertAngelRows(raw: unknown): ConvertResult {
  const rows: CandleRow[] = [];
  let dropped = 0;
  if (!Array.isArray(raw)) return { rows, dropped: 0 };
  for (const r of raw) {
    if (!Array.isArray(r) || r.length < 6) {
      dropped++;
      continue;
    }
    // text stamps ("2024-01-15T09:15:00+05:30", also "+0530") or a numeric UNIX time (seconds, or milliseconds from some brokers)
    const t = typeof r[0] === 'number' ? (r[0] > 1e11 ? Math.floor(r[0] / 1000) : r[0]) : parseIstTimestamp(r[0]);
    const o = Number(r[1]);
    const h = Number(r[2]);
    const l = Number(r[3]);
    const c = Number(r[4]);
    const v = Number(r[5]);
    if (
      !Number.isFinite(t) ||
      ![o, h, l, c].every((x) => Number.isFinite(x) && x > 0) ||
      !Number.isFinite(v) ||
      v < 0 ||
      h < l ||
      h < Math.max(o, c) ||
      l > Math.min(o, c)
    ) {
      dropped++;
      continue;
    }
    rows.push([t, o, h, l, c, v]);
  }
  return { rows, dropped };
}

/** The same conversion under a broker-neutral name (Upstox, Kotak and Groww rows share the [time, o, h, l, c, v, …] layout). */
export const convertRows = convertAngelRows;

/** Merge several chunks: de-duplicate by `t` (the LAST occurrence wins) and sort ascending. */
export function mergeCandles(chunks: CandleRow[][]): CandleRow[] {
  const byT = new Map<number, CandleRow>();
  for (const ch of chunks) for (const r of ch) byT.set(r[0], r);
  return [...byT.values()].sort((a, b) => a[0] - b[0]);
}

/** Start (UNIX sec) of the intraday aggregation bucket containing `t`: aligned to the 09:15 IST open of that IST day. */
export function intradayBucketStart(t: number, bucketSec: number): number {
  const open = istMidnight(t) + NSE_OPEN_MIN * 60;
  return open + Math.floor((t - open) / bucketSec) * bucketSec;
}

/** Monday 00:00 IST of the week containing `t`. */
export function weekStart(t: number): number {
  return istMidnight(t) - istWeekdayMon0(t) * DAY_SEC;
}

function aggregateBy(rows: CandleRow[], keyOf: (t: number) => number): CandleRow[] {
  const out: CandleRow[] = [];
  let cur: CandleRow | null = null;
  for (const r of rows) {
    const k = keyOf(r[0]);
    if (cur && cur[0] === k) {
      if (r[2] > cur[2]) cur[2] = r[2];
      if (r[3] < cur[3]) cur[3] = r[3];
      cur[4] = r[4];
      cur[5] += r[5];
    } else {
      cur = [k, r[1], r[2], r[3], r[4], r[5]];
      out.push(cur);
    }
  }
  return out;
}

/**
 * Aggregate ascending 1h candles into `bucketSec` buckets (7200 / 14400), aligned to the 09:15 IST session open and never
 * spanning two IST days. 4h -> 09:15 [09:15–13:15) and 13:15 [13:15–15:30, partial). 2h -> 09:15, 11:15, 13:15 and a 15:15
 * stub that holds only the last (15-minute) hourly bar.
 * Input MUST be sorted ascending and de-duplicated (use mergeCandles first).
 */
export function aggregateIntraday(rows: CandleRow[], bucketSec: number): CandleRow[] {
  return aggregateBy(rows, (t) => intradayBucketStart(t, bucketSec));
}

/** Aggregate ascending daily candles (stamped IST midnight) into weeks starting Monday 00:00 IST. */
export function aggregateWeekly(rows: CandleRow[]): CandleRow[] {
  return aggregateBy(rows, weekStart);
}

/** keep candles whose OPEN time is within [from, to] */
export function clipRange(rows: CandleRow[], from: number, to: number): CandleRow[] {
  return rows.filter((r) => r[0] >= from && r[0] <= to);
}
