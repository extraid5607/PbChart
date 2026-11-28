// Simulated market — ALWAYS labelled SIMULATED in the UI. Used for demos, offline development and
// automated tests of the chart (history, live ticks, trades for footprint, depth for the heatmap).
// It is never presented as real data: FeedStatus.state === 'simulated' and every symbol name says so.

import type {
  BarUpdate,
  Candle,
  DepthSnapshot,
  FeedStatus,
  HistoryRequest,
  Interval,
  MarketProvider,
  Quote,
  SymbolInfo,
  Trade,
  Unsubscribe,
} from '../types';
import { LiveBar, decimalsOf } from './series';
import { barOpen } from './time';

function mulberry32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gauss(r: () => number): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = r();
  while (v === 0) v = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

interface SimDef {
  ticker: string;
  name: string;
  start: number;
  tick: number;
  /** per-minute volatility as a fraction of price */
  vol: number;
  seed: number;
  baseVol: number;
}

const DEFS: SimDef[] = [
  { ticker: 'DEMO', name: 'Demo Asset (SIMULATED)', start: 1000, tick: 0.05, vol: 0.0006, seed: 11, baseVol: 400 },
  { ticker: 'VOLATILE', name: 'Demo Volatile (SIMULATED)', start: 250, tick: 0.01, vol: 0.0016, seed: 23, baseVol: 900 },
  { ticker: 'INDEX', name: 'Demo Index (SIMULATED)', start: 22000, tick: 0.05, vol: 0.0004, seed: 37, baseVol: 5000 },
];

const ANCHOR = Date.UTC(2026, 8, 1) / 1000;

function infoOf(d: SimDef): SymbolInfo {
  return {
    id: `SIM:${d.ticker}`,
    provider: 'sim',
    ticker: d.ticker,
    name: d.name,
    exchange: 'SIM',
    kind: 'sim',
    currency: 'USD',
    tickSize: d.tick,
    precision: decimalsOf(d.tick),
    session: 'sim24x7',
    tz: 'UTC',
    hasTrades: true,
    hasDepth: true,
  };
}

const roundTo = (x: number, tick: number): number => Number((Math.round(x / tick) * tick).toFixed(decimalsOf(tick)));

/** deterministic 0..1 noise from an integer (so the same price level keeps the same size between snapshots) */
function levelNoise(n: number): number {
  let x = Math.imul(n | 0, 2654435761) ^ 0x9e3779b9;
  x ^= x >>> 15;
  x = Math.imul(x, 2246822519);
  x ^= x >>> 13;
  return (x >>> 0) / 4294967296;
}

/** Deterministic, extendable 1-minute history for one symbol. */
class MinuteGen {
  readonly candles: Candle[] = [];
  private r: () => number;
  private price: number;
  constructor(private readonly d: SimDef) {
    this.r = mulberry32(d.seed);
    this.price = d.start;
  }
  /** generate closed minutes up to (but excluding) endSec */
  extendTo(endSec: number): void {
    const d = this.d;
    const target = Math.floor((endSec - ANCHOR) / 60);
    for (let i = this.candles.length; i < target; i++) {
      const o = this.price;
      let c = o;
      let h = o;
      let l = o;
      for (let k = 0; k < 4; k++) {
        c = c * (1 + (gauss(this.r) * d.vol) / 2);
        h = Math.max(h, c);
        l = Math.min(l, c);
      }
      c += (d.start - c) * 2e-6; // gentle mean reversion keeps prices in a sane band over months
      const wick = d.vol * 0.4;
      h = Math.max(h, o, c) * (1 + this.r() * wick);
      l = Math.min(l, o, c) * (1 - this.r() * wick);
      const ro = roundTo(o, d.tick);
      const rc = roundTo(c, d.tick);
      const rh = Math.max(roundTo(h, d.tick), ro, rc);
      const rl = Math.max(d.tick, Math.min(roundTo(l, d.tick), ro, rc));
      const ret = Math.abs(c / o - 1);
      const v = Math.round(d.baseVol * (0.4 + this.r() * 1.2) * (1 + ret / d.vol));
      this.candles.push({ t: ANCHOR + i * 60, o: ro, h: rh, l: rl, c: rc, v });
      this.price = rc;
    }
  }
  /** append a minute that was built from live ticks so that later history matches what the user saw */
  pushLive(c: Candle): void {
    this.extendTo(c.t);
    if (ANCHOR + this.candles.length * 60 === c.t) {
      this.candles.push(c);
      this.price = c.c;
    }
  }
  lastClose(): number {
    return this.candles.length ? this.candles[this.candles.length - 1].c : this.d.start;
  }
}

function aggregate(minutes: Candle[], interval: Interval): Candle[] {
  if (interval === '1m') return minutes;
  const out: Candle[] = [];
  let cur: Candle | null = null;
  for (const m of minutes) {
    const open = barOpen('sim24x7', interval, m.t)!;
    if (!cur || cur.t !== open) {
      if (cur) out.push(cur);
      cur = { t: open, o: m.o, h: m.h, l: m.l, c: m.c, v: m.v };
    } else {
      if (m.h > cur.h) cur.h = m.h;
      if (m.l < cur.l) cur.l = m.l;
      cur.c = m.c;
      cur.v += m.v;
    }
  }
  if (cur) out.push(cur);
  return out;
}

interface Live {
  def: SimDef;
  info: SymbolInfo;
  gen: MinuteGen;
  r: () => number;
  price: number;
  minute: LiveBar;
  lastMinute: Candle | null;
  barSubs: Set<{ lb: LiveBar; cb: (u: BarUpdate) => void }>;
  quoteSubs: Set<(q: Quote) => void>;
  tradeSubs: Set<(t: Trade) => void>;
  depthSubs: Set<(d: DepthSnapshot) => void>;
  dayOpen: number;
  dayHigh: number;
  dayLow: number;
  dayVol: number;
  prevClose: number;
}

const STATUS: FeedStatus = { state: 'simulated', detail: 'SIMULATED DATA — not real prices', lastTickAt: 0 };

export class SimProvider implements MarketProvider {
  readonly id = 'sim' as const;
  readonly exactBars = false;
  private gens = new Map<string, MinuteGen>();
  private lives = new Map<string, Live>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private statusListeners = new Set<(s: FeedStatus) => void>();

  private gen(d: SimDef): MinuteGen {
    let g = this.gens.get(d.ticker);
    if (!g) {
      g = new MinuteGen(d);
      this.gens.set(d.ticker, g);
    }
    return g;
  }

  async search(query: string, limit = 20): Promise<SymbolInfo[]> {
    const q = query.trim().toUpperCase();
    return DEFS.filter((d) => !q || d.ticker.includes(q) || d.name.toUpperCase().includes(q))
      .slice(0, limit)
      .map(infoOf);
  }

  async resolve(id: string): Promise<SymbolInfo | null> {
    const t = id.replace(/^SIM:/, '').toUpperCase();
    const d = DEFS.find((x) => x.ticker === t);
    return d ? infoOf(d) : null;
  }

  async history(sym: SymbolInfo, interval: Interval, req: HistoryRequest): Promise<Candle[]> {
    const d = DEFS.find((x) => x.ticker === sym.ticker);
    if (!d) return [];
    const g = this.gen(d);
    g.extendTo(Math.floor(Date.now() / 1000 / 60) * 60);
    let bars = aggregate(g.candles, interval);
    if (req.before !== undefined) bars = bars.filter((b) => b.t < req.before!);
    return bars.slice(-req.limit).map((b) => ({ ...b }));
  }

  async referencePrice(sym: SymbolInfo): Promise<number | null> {
    return this.lives.get(sym.id)?.price ?? null;
  }

  private live(sym: SymbolInfo): Live {
    let l = this.lives.get(sym.id);
    if (l) return l;
    const d = DEFS.find((x) => x.ticker === sym.ticker)!;
    const gen = this.gen(d);
    gen.extendTo(Math.floor(Date.now() / 1000 / 60) * 60);
    const price = gen.lastClose();
    const dayStart = Math.floor(Date.now() / 86400000) * 86400;
    const today = gen.candles.filter((c) => c.t >= dayStart);
    const before = gen.candles.filter((c) => c.t < dayStart);
    l = {
      def: d,
      info: sym,
      gen,
      r: mulberry32((d.seed * 7919 + Math.floor(Date.now() / 1000)) | 0),
      price,
      minute: new LiveBar('sim24x7', '1m'),
      lastMinute: null,
      barSubs: new Set(),
      quoteSubs: new Set(),
      tradeSubs: new Set(),
      depthSubs: new Set(),
      dayOpen: today.length ? today[0].o : price,
      dayHigh: today.length ? Math.max(...today.map((c) => c.h)) : price,
      dayLow: today.length ? Math.min(...today.map((c) => c.l)) : price,
      dayVol: today.reduce((s, c) => s + c.v, 0),
      prevClose: before.length ? before[before.length - 1].c : d.start,
    };
    this.lives.set(sym.id, l);
    return l;
  }

  private maybeStop(l: Live): void {
    if (l.barSubs.size + l.quoteSubs.size + l.tradeSubs.size + l.depthSubs.size > 0) return;
    this.lives.delete(l.info.id);
    if (this.lives.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      for (const l of this.lives.values()) this.step(l);
    }, 250);
  }

  private step(l: Live): void {
    const d = l.def;
    const now = Date.now();
    const old = l.price;
    l.price = Math.max(d.tick, roundTo(l.price * (1 + (gauss(l.r) * d.vol) / Math.sqrt(240)), d.tick));
    const up = l.price > old;
    const down = l.price < old;
    const nTr = 1 + Math.floor(l.r() * 3);
    let tickVol = 0;
    for (let i = 0; i < nTr; i++) {
      const q = Math.max(1, Math.round((Math.exp(gauss(l.r) * 0.9) * d.baseVol) / 40));
      const buyP = up ? 0.7 : down ? 0.3 : 0.5;
      const side: Trade['side'] = l.r() < buyP ? 'buy' : 'sell';
      tickVol += q;
      for (const cb of l.tradeSubs) cb({ t: now, p: l.price, q, side });
    }
    l.dayHigh = Math.max(l.dayHigh, l.price);
    l.dayLow = Math.min(l.dayLow, l.price);
    l.dayVol += tickVol;

    // 1-minute bar kept so that later history matches what was drawn live
    const m = l.minute.push(l.price, now, tickVol);
    if (m?.isNew && l.lastMinute) l.gen.pushLive(l.lastMinute);
    if (m) l.lastMinute = m.candle;

    for (const s of l.barSubs) {
      const r = s.lb.push(l.price, now, tickVol);
      if (r) s.cb({ candle: r.candle, isNew: r.isNew, partial: true });
    }
    if (l.quoteSubs.size) {
      const q: Quote = { sym: l.info.id, last: l.price, ts: now, rx: now, prevClose: l.prevClose, open: l.dayOpen, high: l.dayHigh, low: l.dayLow, volume: l.dayVol };
      for (const cb of l.quoteSubs) cb(q);
    }
    if (l.depthSubs.size) {
      const spacing = d.tick * Math.max(1, Math.round((l.price * 0.0001) / d.tick));
      const bids: DepthSnapshot['bids'] = [];
      const asks: DepthSnapshot['asks'] = [];
      const best = Math.floor(l.price / spacing) * spacing;
      // resting size per price level is stable for ~15 s (a level keeps its size, walls persist) with a little jitter, like a real book
      const bucket = Math.floor(now / 15000);
      const sizeAt = (p: number): number => {
        const k = Math.round(p / spacing);
        const wall = k % 7 === 0 ? 4 : 1;
        return Math.max(1, Math.round(d.baseVol * (0.3 + levelNoise(k * 31 + bucket) * 1.4) * wall * (0.92 + l.r() * 0.16)));
      };
      for (let i = 0; i < 20; i++) {
        const pb = roundTo(best - i * spacing, d.tick);
        const pa = roundTo(best + spacing + i * spacing, d.tick);
        bids.push({ p: pb, q: sizeAt(pb) });
        asks.push({ p: pa, q: sizeAt(pa) });
      }
      const snap = { t: now, bids, asks };
      for (const cb of l.depthSubs) cb(snap);
    }
    STATUS.lastTickAt = now;
  }

  subscribeBars(sym: SymbolInfo, interval: Interval, cb: (u: BarUpdate) => void): Unsubscribe {
    const l = this.live(sym);
    const entry = { lb: new LiveBar('sim24x7', interval), cb };
    l.barSubs.add(entry);
    this.ensureTimer();
    return () => {
      l.barSubs.delete(entry);
      this.maybeStop(l);
    };
  }

  subscribeQuote(sym: SymbolInfo, cb: (q: Quote) => void): Unsubscribe {
    const l = this.live(sym);
    l.quoteSubs.add(cb);
    this.ensureTimer();
    return () => {
      l.quoteSubs.delete(cb);
      this.maybeStop(l);
    };
  }

  subscribeTrades(sym: SymbolInfo, cb: (t: Trade) => void): Unsubscribe {
    const l = this.live(sym);
    l.tradeSubs.add(cb);
    this.ensureTimer();
    return () => {
      l.tradeSubs.delete(cb);
      this.maybeStop(l);
    };
  }

  subscribeDepth(sym: SymbolInfo, cb: (d: DepthSnapshot) => void): Unsubscribe {
    const l = this.live(sym);
    l.depthSubs.add(cb);
    this.ensureTimer();
    return () => {
      l.depthSubs.delete(cb);
      this.maybeStop(l);
    };
  }

  onStatus(cb: (s: FeedStatus) => void): Unsubscribe {
    this.statusListeners.add(cb);
    cb(STATUS);
    return () => this.statusListeners.delete(cb);
  }

  status(): FeedStatus {
    return STATUS;
  }
}
