// Live order-flow state for ONE symbol: a bounded raw trade log, the footprint aggregated from it, and the depth heatmap buffer.
// The footprint can only be built from trades received while the chart is open (exchanges give no free historical trade tape in
// the browser), so `startedMs` is kept and bars that began before it are flagged partial in the UI.
// Keeping the raw log (not just the aggregate) makes every setting change lossless: switching interval or row size simply
// re-aggregates the log.

import { FootprintAggregator } from '../../analytics/footprint';
import { DepthHeatmapBuffer } from '../../analytics/heatmap';
import { roundToStep } from '../../analytics/helpers';
import type { FootprintBar, HeatmapGrid } from '../../analytics/types';
import { barOpen } from '../../data/time';
import { INTERVAL_SECONDS, type Candle, type DepthSnapshot, type Interval, type MarketProvider, type SymbolInfo, type Trade, type Unsubscribe } from '../../types';

export const LOG_CAPACITY = 200_000;
export const MAX_FOOTPRINT_BARS = 300;
const HEAT_ROWS = 160;
const HEAT_COLS = 3000;
/** minimum time between rebuilding derived data while trades stream in */
const REBUILD_MS = 100;

/** Fixed-size ring buffer of trades in arrival order (typed arrays: ~25 bytes per trade). */
export class TradeLog {
  private readonly t: Float64Array;
  private readonly p: Float64Array;
  private readonly q: Float64Array;
  private readonly s: Uint8Array;
  private readonly a: Uint8Array;
  private head = 0;
  private len = 0;

  constructor(readonly capacity: number) {
    this.t = new Float64Array(capacity);
    this.p = new Float64Array(capacity);
    this.q = new Float64Array(capacity);
    this.s = new Uint8Array(capacity);
    this.a = new Uint8Array(capacity);
  }

  get length(): number {
    return this.len;
  }

  push(tr: Trade): void {
    const i = (this.head + this.len) % this.capacity;
    if (this.len === this.capacity) this.head = (this.head + 1) % this.capacity;
    else this.len++;
    this.t[i] = tr.t;
    this.p[i] = tr.p;
    this.q[i] = tr.q;
    this.s[i] = tr.side === 'buy' ? 1 : 0;
    this.a[i] = tr.approx ? 1 : 0;
  }

  /** oldest → newest */
  forEach(cb: (tr: Trade) => void): void {
    for (let k = 0; k < this.len; k++) {
      const i = (this.head + k) % this.capacity;
      cb({ t: this.t[i], p: this.p[i], q: this.q[i], side: this.s[i] ? 'buy' : 'sell', approx: this.a[i] === 1 });
    }
  }

  clear(): void {
    this.head = 0;
    this.len = 0;
  }
}

/** Smallest "nice" (1/2/5 × 10^k) multiple of `tick` that is >= raw. */
export function niceRowSize(raw: number, tick: number): number {
  if (!(tick > 0)) return raw > 0 ? raw : 1;
  const k = Math.max(1, raw / tick);
  const pow = 10 ** Math.floor(Math.log10(k) + 1e-9);
  for (const m of [1, 2, 5, 10]) if (m * pow >= k - 1e-9) return roundToStep(m * pow * tick, tick);
  return roundToStep(10 * pow * tick, tick);
}

/** Row height that gives a bar of typical size about `rowsPerBar` rows. */
export function autoRowSize(candles: readonly Candle[], tick: number, rowsPerBar = 12): number {
  const n = Math.min(60, candles.length);
  let sum = 0;
  let cnt = 0;
  for (let i = candles.length - n; i < candles.length; i++) {
    const r = candles[i].h - candles[i].l;
    if (Number.isFinite(r) && r > 0) {
      sum += r;
      cnt++;
    }
  }
  const avg = cnt ? sum / cnt : tick * rowsPerBar;
  return niceRowSize(avg / rowsPerBar, tick);
}

export interface FlowConfig {
  interval: Interval;
  /** footprint row height (price units) */
  fpRow: number;
  /** heatmap row height (price units) */
  heatRow: number;
}

export interface FlowInfo {
  /** trades are being received */
  trades: boolean;
  /** footprint side is estimated (tick rule) instead of exchange-reported */
  approx: boolean;
  /** UNIX ms when trade collection began (0 = never) */
  since: number;
  tradeCount: number;
  depth: boolean;
  depthCount: number;
}

export class OrderFlowFeed {
  private fp: FootprintAggregator;
  private heat: DepthHeatmapBuffer | null = null;
  private readonly log = new TradeLog(LOG_CAPACITY);
  private cfg: FlowConfig;
  private offT: Unsubscribe | null = null;
  private offD: Unsubscribe | null = null;
  private startedMs = 0;
  private tradeCount = 0;
  private depthCount = 0;
  private dirty = false;
  private builtAt = 0;
  private cache: { list: FootprintBar[]; byT: Map<number, FootprintBar> } | null = null;
  private heatCenter = NaN;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  readonly approx: boolean;

  constructor(
    private readonly provider: MarketProvider,
    private readonly sym: SymbolInfo,
    cfg: FlowConfig,
    private readonly onChange: () => void,
  ) {
    this.cfg = { ...cfg };
    this.approx = !sym.hasTrades && sym.tradesApprox === true;
    this.fp = this.newAggregator();
  }

  get canTrades(): boolean {
    return !!this.provider.subscribeTrades && (this.sym.hasTrades || this.sym.tradesApprox === true);
  }
  get canDepth(): boolean {
    return !!this.provider.subscribeDepth && this.sym.hasDepth;
  }
  get symbolId(): string {
    return this.sym.id;
  }
  get config(): FlowConfig {
    return this.cfg;
  }

  info(): FlowInfo {
    return { trades: this.offT !== null, approx: this.approx, since: this.startedMs, tradeCount: this.tradeCount, depth: this.offD !== null, depthCount: this.depthCount };
  }

  // ---------------------------------------------------------------- bar time

  private barTime(tSec: number): number | null {
    return barOpen(this.sym.session, this.cfg.interval, tSec);
  }

  private newAggregator(): FootprintAggregator {
    return new FootprintAggregator({
      rowSize: this.cfg.fpRow,
      intervalSec: INTERVAL_SECONDS[this.cfg.interval],
      barTime: (tSec) => this.barTime(tSec) ?? Math.floor(tSec / INTERVAL_SECONDS[this.cfg.interval]) * INTERVAL_SECONDS[this.cfg.interval],
      maxBars: MAX_FOOTPRINT_BARS,
    });
  }

  // ---------------------------------------------------------------- trades

  startTrades(): void {
    if (this.offT || this.stopped || !this.canTrades) return;
    if (this.startedMs === 0) this.startedMs = Date.now();
    this.offT = this.provider.subscribeTrades!(this.sym, (tr) => this.onTrade(tr));
  }

  stopTrades(): void {
    this.offT?.();
    this.offT = null;
  }

  /** public for tests and the replay of recorded trades */
  onTrade(tr: Trade): void {
    if (this.stopped || !Number.isFinite(tr.t) || !Number.isFinite(tr.p) || !Number.isFinite(tr.q) || tr.q <= 0) return;
    if (this.barTime(tr.t / 1000) === null) return; // outside the exchange session
    this.log.push(tr);
    this.fp.addTrade(tr);
    this.tradeCount++;
    this.markDirty();
  }

  private markDirty(): void {
    this.dirty = true;
    if (this.timer) return;
    const wait = Math.max(0, this.builtAt + REBUILD_MS - performance.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.stopped) this.onChange();
    }, wait);
  }

  /** Footprint bars (ascending) plus a time lookup. Rebuilt at most every 100 ms while trades stream in. */
  footprint(): { list: FootprintBar[]; byT: Map<number, FootprintBar> } {
    const now = performance.now();
    if (!this.cache || (this.dirty && now - this.builtAt >= REBUILD_MS)) {
      const list = this.fp.getBars();
      this.cache = { list, byT: new Map(list.map((b) => [b.t, b])) };
      this.builtAt = now;
      this.dirty = false;
    }
    return this.cache;
  }

  /** UNIX s of the first bar that is fully covered by collected trades (earlier bars are partial). */
  get firstCompleteBar(): number {
    if (this.startedMs === 0) return Infinity;
    const open = this.barTime(this.startedMs / 1000);
    if (open === null) return Math.floor(this.startedMs / 1000);
    return open * 1000 >= this.startedMs ? open : open + INTERVAL_SECONDS[this.cfg.interval];
  }

  // ---------------------------------------------------------------- depth

  startDepth(): void {
    if (this.offD || this.stopped || !this.canDepth) return;
    this.offD = this.provider.subscribeDepth!(this.sym, (d) => this.onDepth(d));
  }

  stopDepth(): void {
    this.offD?.();
    this.offD = null;
    this.heat = null;
    this.heatCenter = NaN;
    this.depthCount = 0;
  }

  private heatColMs(): number {
    return Math.min(60_000, Math.max(500, Math.round((INTERVAL_SECONDS[this.cfg.interval] * 1000) / 30 / 500) * 500));
  }

  onDepth(d: DepthSnapshot): void {
    if (this.stopped) return;
    const bb = d.bids[0]?.p;
    const ba = d.asks[0]?.p;
    if (!(bb > 0) || !(ba > 0) || bb >= ba) return;
    const mid = (bb + ba) / 2;
    if (!this.heat) {
      this.heat = new DepthHeatmapBuffer({ colMs: this.heatColMs(), maxCols: HEAT_COLS, rows: HEAT_ROWS });
      this.heatCenter = NaN;
    }
    const span = (HEAT_ROWS * this.cfg.heatRow) / 2;
    if (Number.isNaN(this.heatCenter) || Math.abs(mid - this.heatCenter) > span * 0.35) {
      this.heat.setWindow(mid, this.cfg.heatRow);
      this.heatCenter = mid;
    }
    this.heat.push(d);
    this.depthCount++;
    this.markDirty();
  }

  heatmap(): HeatmapGrid | null {
    return this.heat?.grid() ?? null;
  }

  // ---------------------------------------------------------------- config

  configure(next: FlowConfig): void {
    const prev = this.cfg;
    if (next.interval === prev.interval && next.fpRow === prev.fpRow && next.heatRow === prev.heatRow) return;
    this.cfg = { ...next };
    if (next.interval !== prev.interval || next.fpRow !== prev.fpRow) {
      this.fp = this.newAggregator();
      this.log.forEach((tr) => {
        if (this.barTime(tr.t / 1000) !== null) this.fp.addTrade(tr);
      });
      this.cache = null;
    }
    if (next.interval !== prev.interval || next.heatRow !== prev.heatRow) {
      // the heatmap keeps no raw depth history: a different time or price grid starts it over
      this.heat = null;
      this.heatCenter = NaN;
    }
    this.markDirty();
  }

  stop(): void {
    this.stopped = true;
    this.stopTrades();
    this.stopDepth();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.log.clear();
  }
}
