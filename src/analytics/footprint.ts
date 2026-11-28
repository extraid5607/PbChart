// Footprint (order-flow) aggregation: per bar, per price row, volume traded by sell aggressors (bid) and buy aggressors (ask).
// Memory is bounded by maxBars. Rows are integer buckets idx = round(price / rowSize) with a float-noise guard.

import type { Candle, Trade } from '../types';
import { roundToStep } from './helpers';
import type { FootprintBar, FootprintLevel } from './types';

export interface FootprintOptions {
  /** price height of one row (e.g. tick size * N) */
  rowSize: number;
  /** bar length in seconds; trades are bucketed by floor(t/intervalSec)*intervalSec (UTC) unless `barTime` is given */
  intervalSec: number;
  /** custom bar-open resolver (Indian sessions align to 09:15 IST) */
  barTime?: (tSec: number) => number;
  /** diagonal imbalance ratio (default 3) */
  imbalanceRatio?: number;
  /** keep the most recent N bars (default 300) */
  maxBars?: number;
}

interface Acc {
  t: number;
  /** idx -> [bid, ask] */
  rows: Map<number, [number, number]>;
  firstT: number;
  lastT: number;
  fp: number;
  lp: number;
  hi: number;
  lo: number;
  candle?: Candle;
  approx: boolean;
}

const EPS = 1e-9;

export class FootprintAggregator {
  private rowSize: number;
  private readonly bars = new Map<number, Acc>();
  /** ascending bar times */
  private order: number[] = [];
  private readonly maxBars: number;
  private readonly ratio: number;

  constructor(private readonly opts: FootprintOptions) {
    if (!(opts.rowSize > 0)) throw new Error('rowSize must be > 0');
    this.rowSize = opts.rowSize;
    this.maxBars = Math.max(1, Math.floor(opts.maxBars ?? 300));
    this.ratio = opts.imbalanceRatio ?? 3;
  }

  get size(): number {
    return this.order.length;
  }

  private bucket(price: number): number {
    return Math.floor(price / this.rowSize + 0.5 + EPS);
  }

  private barOpen(tSec: number): number {
    return this.opts.barTime ? this.opts.barTime(tSec) : Math.floor(tSec / this.opts.intervalSec) * this.opts.intervalSec;
  }

  private insertOrder(t: number): void {
    const o = this.order;
    if (o.length === 0 || t > o[o.length - 1]) {
      o.push(t);
      return;
    }
    let lo = 0;
    let hi = o.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (o[m] < t) lo = m + 1;
      else hi = m;
    }
    o.splice(lo, 0, t);
  }

  /** returns the accumulator for bar `t`, creating it unless it would be older than everything retained at capacity */
  private acc(t: number): Acc | null {
    let a = this.bars.get(t);
    if (a) return a;
    if (this.order.length >= this.maxBars && t < this.order[0]) return null;
    a = { t, rows: new Map(), firstT: Infinity, lastT: -Infinity, fp: NaN, lp: NaN, hi: -Infinity, lo: Infinity, approx: false };
    this.bars.set(t, a);
    this.insertOrder(t);
    while (this.order.length > this.maxBars) this.bars.delete(this.order.shift()!);
    return a;
  }

  addTrade(tr: Trade): void {
    if (!Number.isFinite(tr.p) || !Number.isFinite(tr.q) || tr.q <= 0 || !Number.isFinite(tr.t)) return;
    const a = this.acc(this.barOpen(tr.t / 1000));
    if (!a) return;
    const idx = this.bucket(tr.p);
    let r = a.rows.get(idx);
    if (!r) a.rows.set(idx, (r = [0, 0]));
    if (tr.side === 'buy') r[1] += tr.q;
    else r[0] += tr.q;
    if (tr.t < a.firstT) {
      a.firstT = tr.t;
      a.fp = tr.p;
    }
    if (tr.t >= a.lastT) {
      a.lastT = tr.t;
      a.lp = tr.p;
    }
    if (tr.p > a.hi) a.hi = tr.p;
    if (tr.p < a.lo) a.lo = tr.p;
    if (tr.approx) a.approx = true;
  }

  addTrades(trs: Trade[]): void {
    for (const t of trs) this.addTrade(t);
  }

  /** Pin exact OHLC from the chart's own candle store (otherwise o/h/l/c are derived from the trades seen). */
  setCandle(c: Candle): void {
    const a = this.acc(this.barOpen(c.t));
    if (a) a.candle = c;
  }

  getBar(t: number): FootprintBar | undefined {
    if (!this.bars.has(t)) return undefined;
    return this.getBars(t, t)[0];
  }

  /** Ascending bars with cumDelta, imbalances and POC. cumDelta starts at the oldest RETAINED bar. */
  getBars(fromT = -Infinity, toT = Infinity): FootprintBar[] {
    const out: FootprintBar[] = [];
    let cum = 0;
    for (const t of this.order) {
      const a = this.bars.get(t)!;
      const bar = this.build(a);
      cum += bar.delta;
      bar.cumDelta = cum;
      if (t >= fromT && t <= toT) out.push(bar);
    }
    return out;
  }

  private build(a: Acc): FootprintBar {
    const rs = this.rowSize;
    const idxs = [...a.rows.keys()].sort((x, y) => x - y);
    const levels: FootprintLevel[] = idxs.map((idx) => {
      const [bid, ask] = a.rows.get(idx)!;
      return { idx, price: roundToStep(idx * rs, rs), bid, ask };
    });
    let bidT = 0;
    let askT = 0;
    for (const l of levels) {
      bidT += l.bid;
      askT += l.ask;
    }
    const hasTrades = levels.length > 0;
    const c = a.candle;
    const o = c ? c.o : hasTrades ? a.fp : NaN;
    const h = c ? c.h : hasTrades ? a.hi : NaN;
    const l = c ? c.l : hasTrades ? a.lo : NaN;
    const cl = c ? c.c : hasTrades ? a.lp : NaN;

    // POC: max total volume; ties -> closest to the bar midpoint, then the lower price
    let pocPrice = NaN;
    if (hasTrades) {
      const mid = Number.isFinite(h) && Number.isFinite(l) ? (h + l) / 2 : levels[0].price;
      let best = levels[0];
      for (const lv of levels) {
        const v = lv.bid + lv.ask;
        const bv = best.bid + best.ask;
        if (v > bv || (v === bv && Math.abs(lv.price - mid) < Math.abs(best.price - mid))) best = lv;
      }
      pocPrice = best.price;
    }

    // diagonal imbalances
    const byIdx = new Map(levels.map((lv) => [lv.idx, lv]));
    const buyImbalances: number[] = [];
    const sellImbalances: number[] = [];
    for (const lv of levels) {
      const below = byIdx.get(lv.idx - 1);
      const above = byIdx.get(lv.idx + 1);
      if (lv.ask > 0 && lv.ask >= this.ratio * (below ? below.bid : 0)) buyImbalances.push(lv.price);
      if (lv.bid > 0 && lv.bid >= this.ratio * (above ? above.ask : 0)) sellImbalances.push(lv.price);
    }

    return { t: a.t, o, h, l, c: cl, levels, delta: askT - bidT, volume: askT + bidT, pocPrice, cumDelta: 0, buyImbalances, sellImbalances, approx: a.approx };
  }

  /** Change the row height. Lossless only for integer multiples of the old size; any other value clears the data. */
  setRowSize(rowSize: number): void {
    if (!(rowSize > 0) || rowSize === this.rowSize) return;
    const ratio = rowSize / this.rowSize;
    const mult = Math.abs(ratio - Math.round(ratio)) < 1e-9 && Math.round(ratio) >= 1;
    if (!mult) {
      this.clear();
      this.rowSize = rowSize;
      return;
    }
    const old = this.rowSize;
    this.rowSize = rowSize;
    for (const a of this.bars.values()) {
      const merged = new Map<number, [number, number]>();
      for (const [idx, [bid, ask]] of a.rows) {
        const ni = this.bucket(roundToStep(idx * old, old));
        const m = merged.get(ni);
        if (m) {
          m[0] += bid;
          m[1] += ask;
        } else merged.set(ni, [bid, ask]);
      }
      a.rows = merged;
    }
  }

  clear(): void {
    this.bars.clear();
    this.order = [];
  }
}

export interface ImbalanceRun {
  side: 'buy' | 'sell';
  /** lowest and highest price of the run */
  from: number;
  to: number;
  count: number;
}

/** Runs of >= minRun consecutive rows that carry the same-side imbalance ("stacked imbalances"). */
export function stackedImbalances(bar: FootprintBar, minRun = 3): ImbalanceRun[] {
  const runs: ImbalanceRun[] = [];
  const scan = (side: 'buy' | 'sell', prices: number[]): void => {
    const set = new Set(prices);
    let start: FootprintLevel | null = null;
    let prev: FootprintLevel | null = null;
    let count = 0;
    const flush = (): void => {
      if (start && prev && count >= minRun) runs.push({ side, from: start.price, to: prev.price, count });
      start = null;
      count = 0;
    };
    for (const lv of bar.levels) {
      if (set.has(lv.price)) {
        if (start && prev && lv.idx === prev.idx + 1) count++;
        else {
          flush();
          start = lv;
          count = 1;
        }
        prev = lv;
      } else {
        flush();
        prev = null;
      }
    }
    flush();
  };
  scan('buy', bar.buyImbalances);
  scan('sell', bar.sellImbalances);
  return runs.sort((a, b) => a.from - b.from);
}
