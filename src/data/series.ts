// Pure helpers for candle arrays and live bar building from ticks. No DOM, no I/O.

import type { Candle, Interval, MarketSession } from '../types';
import { barOpen, isTickAccepted } from './time';

/** Reject garbage; repair tiny inconsistencies (o/c outside h/l) by widening the range. */
export function sanitizeCandle(c: Candle): Candle | null {
  if (!Number.isFinite(c.t) || !Number.isFinite(c.o) || !Number.isFinite(c.h) || !Number.isFinite(c.l) || !Number.isFinite(c.c)) {
    return null;
  }
  if (c.o <= 0 || c.h <= 0 || c.l <= 0 || c.c <= 0) return null;
  const v = Number.isFinite(c.v) && c.v >= 0 ? c.v : 0;
  const h = Math.max(c.h, c.l, c.o, c.c);
  const l = Math.min(c.h, c.l, c.o, c.c);
  return { t: c.t, o: c.o, h, l, c: c.c, v };
}

/** Sanitise + sort ascending + de-duplicate by `t` (later entries win). */
export function normalizeCandles(input: Candle[]): Candle[] {
  const out: Candle[] = [];
  for (const c of input) {
    const s = sanitizeCandle(c);
    if (s) out.push(s);
  }
  out.sort((a, b) => a.t - b.t);
  const res: Candle[] = [];
  for (const c of out) {
    if (res.length && res[res.length - 1].t === c.t) res[res.length - 1] = c;
    else res.push(c);
  }
  return res;
}

/** Merge `incoming` into `existing` by `t`; incoming wins. Both inputs may be unsorted. */
export function mergeCandles(existing: Candle[], incoming: Candle[]): Candle[] {
  if (incoming.length === 0) return existing;
  const map = new Map<number, Candle>();
  for (const c of existing) map.set(c.t, c);
  for (const c of normalizeCandles(incoming)) map.set(c.t, c);
  return [...map.values()].sort((a, b) => a.t - b.t);
}

/** Developer/integrity check of a series; returns human-readable issues (empty = fine). */
export function validateSeries(cs: Candle[]): string[] {
  const issues: string[] = [];
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i];
    if (i > 0 && cs[i - 1].t >= c.t) issues.push(`not strictly ascending at index ${i} (t=${c.t})`);
    if (c.h < c.l) issues.push(`high < low at t=${c.t}`);
    if (c.o > c.h || c.o < c.l || c.c > c.h || c.c < c.l) issues.push(`open/close outside range at t=${c.t}`);
    if (issues.length > 20) break;
  }
  return issues;
}

/**
 * Builds bars from a tick stream (providers without an exchange kline feed: Indian hub, simulator).
 * Emits `partial` candles: o/h/l/c/v cover only the ticks this builder has seen for that bar.
 * The DataHub merges them with history and reconciles against REST candles afterwards.
 */
export class LiveBar {
  private cur: Candle | null = null;
  /** count of ticks dropped for being older than the current bar */
  lateTicks = 0;
  /** count of ticks dropped for being outside trading hours */
  offHours = 0;

  constructor(
    private readonly session: MarketSession,
    private readonly interval: Interval,
  ) {}

  /**
   * @param price last traded price
   * @param tsMs exchange timestamp (UNIX ms)
   * @param qty volume traded since the previous tick (0 if unknown)
   * @returns the updated partial candle and whether it opened a new bar, or null if the tick was ignored
   */
  push(price: number, tsMs: number, qty = 0): { candle: Candle; isNew: boolean } | null {
    if (!Number.isFinite(price) || price <= 0) return null;
    const tSec = tsMs / 1000;
    if (!isTickAccepted(this.session, tSec)) {
      this.offHours++;
      return null;
    }
    const open = barOpen(this.session, this.interval, tSec);
    if (open === null) {
      this.offHours++;
      return null;
    }
    const q = Number.isFinite(qty) && qty > 0 ? qty : 0;
    if (!this.cur || open > this.cur.t) {
      this.cur = { t: open, o: price, h: price, l: price, c: price, v: q };
      return { candle: { ...this.cur }, isNew: true };
    }
    if (open < this.cur.t) {
      this.lateTicks++;
      return null;
    }
    const c = this.cur;
    if (price > c.h) c.h = price;
    if (price < c.l) c.l = price;
    c.c = price;
    c.v += q;
    return { candle: { ...c }, isNew: false };
  }

  current(): Candle | null {
    return this.cur ? { ...this.cur } : null;
  }

  reset(): void {
    this.cur = null;
  }
}

/** Number of decimals needed to display multiples of `tick` exactly (0.05 → 2, 0.00001 → 5, 1 → 0). */
export function decimalsOf(tick: number): number {
  if (!Number.isFinite(tick) || tick <= 0) return 2;
  const s = tick.toFixed(10).replace(/0+$/, '');
  const dot = s.indexOf('.');
  return dot < 0 ? 0 : Math.min(10, s.length - dot - 1);
}
