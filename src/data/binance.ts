// Binance spot provider — runs entirely in the browser (public market-data endpoints, no API key).
// Live bars come straight from the exchange kline stream (exact), trades from aggTrade, depth from a local book (diff stream + REST snapshot).
// UNVERIFIED: this sandbox cannot reach Binance, so request/response shapes are from the public API docs as recalled;
// they are exercised only against mocks in tests. If Binance is geo-blocked for a user the provider rotates to the
// data-api.binance.vision / data-stream.binance.vision mirrors.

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
import { LocalBook } from './orderBook';
import { decimalsOf, normalizeCandles } from './series';
import { ReconnectingSocket, type WsCtor } from './wsClient';

const REST_BASES = ['https://api.binance.com', 'https://data-api.binance.vision'];
const WS_URLS = ['wss://stream.binance.com:9443/stream', 'wss://data-stream.binance.vision/stream'];
const QUOTES = new Set(['USDT', 'USDC', 'FDUSD', 'BTC', 'ETH', 'BNB']);
const POPULAR = ['BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT', 'AVAXUSDT', 'LINKUSDT', 'TONUSDT'];

/** Used only when exchangeInfo cannot be fetched. Tick sizes are typical values — UNVERIFIED. */
const FALLBACK: BinanceSym[] = [
  ['BTCUSDT', 'BTC', 'USDT', 0.01],
  ['ETHUSDT', 'ETH', 'USDT', 0.01],
  ['BNBUSDT', 'BNB', 'USDT', 0.01],
  ['SOLUSDT', 'SOL', 'USDT', 0.01],
  ['XRPUSDT', 'XRP', 'USDT', 0.0001],
  ['DOGEUSDT', 'DOGE', 'USDT', 0.00001],
  ['ADAUSDT', 'ADA', 'USDT', 0.0001],
  ['AVAXUSDT', 'AVAX', 'USDT', 0.01],
  ['LINKUSDT', 'LINK', 'USDT', 0.001],
  ['TONUSDT', 'TON', 'USDT', 0.001],
].map(([s, b, q, t]) => ({ s: s as string, b: b as string, q: q as string, tick: t as number, fallback: true }));

interface BinanceSym {
  s: string;
  b: string;
  q: string;
  tick: number;
  fallback?: boolean;
}

export class ProviderError extends Error {}

export interface BinanceOptions {
  restBases?: string[];
  wsUrls?: string[];
  fetchImpl?: typeof fetch;
  WebSocketImpl?: WsCtor;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
}

type Listener = (data: any) => void; // eslint-disable-line @typescript-eslint/no-explicit-any

export class BinanceProvider implements MarketProvider {
  readonly id = 'binance' as const;
  readonly exactBars = true;

  private readonly restBases: string[];
  private readonly wsUrls: string[];
  private readonly fetchImpl: typeof fetch;
  private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  private restIdx = 0;
  private symbols: Promise<BinanceSym[]> | null = null;
  private socket: ReconnectingSocket;
  private subs = new Map<string, Set<Listener>>();
  private pendingSub = new Set<string>();
  private pendingUnsub = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private msgId = 1;
  private lastDataAt = 0;
  private clockOffset = 0;
  private latency: number | undefined;
  private statusListeners = new Set<(s: FeedStatus) => void>();
  private cur: FeedStatus = { state: 'connecting', detail: 'Binance · idle', lastTickAt: 0 };
  private statusTimer: ReturnType<typeof setInterval> | null = null;
  private timeSynced = false;

  constructor(opts: BinanceOptions = {}) {
    this.restBases = opts.restBases ?? REST_BASES;
    this.wsUrls = opts.wsUrls ?? WS_URLS;
    this.fetchImpl = opts.fetchImpl ?? ((...a) => fetch(...a));
    this.storage = opts.storage === undefined ? safeStorage() : opts.storage;
    this.socket = new ReconnectingSocket({
      urls: () => this.wsUrls,
      WebSocketImpl: opts.WebSocketImpl,
      onOpen: () => {
        this.resubscribeAll();
        void this.syncClock();
      },
      onMessage: (d) => this.onMessage(d),
      onState: () => this.recomputeStatus(),
      staleMs: 25000,
      watchdogActive: () => this.subs.size > 0,
    });
  }

  // ---------------- REST ----------------

  private async rest<T>(path: string, timeoutMs = 10000): Promise<T> {
    let lastErr: unknown;
    for (let i = 0; i < this.restBases.length; i++) {
      const base = this.restBases[(this.restIdx + i) % this.restBases.length];
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), timeoutMs);
      try {
        const res = await this.fetchImpl(base + path, { signal: ctl.signal });
        if (res.ok) {
          this.restIdx = (this.restIdx + i) % this.restBases.length;
          return (await res.json()) as T;
        }
        if (res.status === 429 || res.status === 418) throw new ProviderError('Binance rate limit reached — slow down for a moment');
        lastErr = new ProviderError(`Binance HTTP ${res.status}`); // 451 = geo-block → try the mirror
      } catch (e) {
        if (e instanceof ProviderError && /rate limit/.test(e.message)) throw e;
        lastErr = e;
      } finally {
        clearTimeout(to);
      }
    }
    throw lastErr instanceof Error ? lastErr : new ProviderError('Could not reach Binance');
  }

  private async syncClock(): Promise<void> {
    if (this.timeSynced) return;
    try {
      const t0 = Date.now();
      const r = await this.rest<{ serverTime: number }>('/api/v3/time', 5000);
      const t1 = Date.now();
      this.clockOffset = r.serverTime - (t0 + t1) / 2;
      this.timeSynced = true;
    } catch {
      /* latency just stays unknown */
    }
  }

  private loadSymbols(): Promise<BinanceSym[]> {
    if (this.symbols) return this.symbols;
    this.symbols = (async () => {
      const KEY = 'zt.binance.symbols.v1';
      try {
        const raw = this.storage?.getItem(KEY);
        if (raw) {
          const c = JSON.parse(raw) as { t: number; list: BinanceSym[] };
          if (Date.now() - c.t < 12 * 3600 * 1000 && Array.isArray(c.list) && c.list.length > 50) return c.list;
        }
      } catch {
        /* ignore cache problems */
      }
      try {
        const info = await this.rest<{ symbols: { symbol: string; status: string; baseAsset: string; quoteAsset: string; filters: { filterType: string; tickSize?: string }[] }[] }>(
          '/api/v3/exchangeInfo?permissions=SPOT',
          20000,
        );
        const list: BinanceSym[] = [];
        for (const s of info.symbols) {
          if (s.status !== 'TRADING' || !QUOTES.has(s.quoteAsset)) continue;
          const pf = s.filters.find((f) => f.filterType === 'PRICE_FILTER');
          const tick = pf?.tickSize ? parseFloat(pf.tickSize) : NaN;
          if (!Number.isFinite(tick) || tick <= 0) continue;
          list.push({ s: s.symbol, b: s.baseAsset, q: s.quoteAsset, tick });
        }
        if (list.length > 0) {
          try {
            this.storage?.setItem(KEY, JSON.stringify({ t: Date.now(), list }));
          } catch {
            /* quota — ignore */
          }
          return list;
        }
      } catch {
        /* fall through to the fallback list */
      }
      this.symbols = null; // allow a retry next time
      return FALLBACK;
    })();
    return this.symbols;
  }

  private toInfo(s: BinanceSym): SymbolInfo {
    return {
      id: `BINANCE:${s.s}`,
      provider: 'binance',
      ticker: s.s,
      name: `${s.b}/${s.q}`,
      exchange: 'Binance',
      kind: 'crypto',
      currency: s.q,
      tickSize: s.tick,
      precision: decimalsOf(s.tick),
      session: 'crypto24x7',
      tz: 'UTC',
      hasTrades: true,
      hasDepth: true,
      meta: s.fallback ? { fallback: 1 } : undefined,
    };
  }

  async search(query: string, limit = 20): Promise<SymbolInfo[]> {
    // never let a slow/blocked exchangeInfo request freeze the search box: fall back to the built-in list after 3 s
    const list = await Promise.race([this.loadSymbols(), new Promise<BinanceSym[]>((r) => setTimeout(() => r(FALLBACK), 3000))]);
    const q = query.trim().toUpperCase().replace(/[\/\s-]/g, '');
    if (!q) {
      const byId = new Map(list.map((s) => [s.s, s]));
      return POPULAR.map((p) => byId.get(p)).filter((s): s is BinanceSym => !!s).slice(0, limit).map((s) => this.toInfo(s));
    }
    const scored: [number, BinanceSym][] = [];
    for (const s of list) {
      let score = -1;
      if (s.s === q) score = 100;
      else if (s.b === q) score = s.q === 'USDT' ? 90 : 80;
      else if (s.s.startsWith(q)) score = s.q === 'USDT' ? 70 : 60;
      else if (s.b.startsWith(q)) score = s.q === 'USDT' ? 50 : 40;
      else if (s.s.includes(q)) score = 20;
      if (score >= 0) scored.push([score, s]);
    }
    scored.sort((a, b) => b[0] - a[0] || a[1].s.localeCompare(b[1].s));
    return scored.slice(0, limit).map(([, s]) => this.toInfo(s));
  }

  async resolve(id: string): Promise<SymbolInfo | null> {
    const ticker = id.replace(/^BINANCE:/, '').toUpperCase();
    const list = await this.loadSymbols();
    const s = list.find((x) => x.s === ticker);
    if (s) return this.toInfo(s);
    return null;
  }

  async history(sym: SymbolInfo, interval: Interval, req: HistoryRequest): Promise<Candle[]> {
    const want = Math.max(1, Math.min(req.limit, 5000));
    let end = req.before !== undefined ? req.before * 1000 - 1 : undefined;
    const out: Candle[] = [];
    while (out.length < want) {
      const n = Math.min(1000, want - out.length);
      const q = `/api/v3/klines?symbol=${encodeURIComponent(sym.ticker)}&interval=${interval}&limit=${n}` + (end !== undefined ? `&endTime=${end}` : '');
      const rows = await this.rest<unknown[][]>(q);
      if (!Array.isArray(rows) || rows.length === 0) break;
      const cs: Candle[] = rows.map((r) => ({
        t: Math.floor(Number(r[0]) / 1000),
        o: parseFloat(r[1] as string),
        h: parseFloat(r[2] as string),
        l: parseFloat(r[3] as string),
        c: parseFloat(r[4] as string),
        v: parseFloat(r[5] as string),
      }));
      out.unshift(...cs);
      if (rows.length < n) break;
      end = Number(rows[0][0]) - 1;
    }
    return normalizeCandles(out);
  }

  async referencePrice(sym: SymbolInfo): Promise<number | null> {
    try {
      const r = await this.rest<{ price: string }>(`/api/v3/ticker/price?symbol=${encodeURIComponent(sym.ticker)}`, 5000);
      const p = parseFloat(r.price);
      return Number.isFinite(p) ? p : null;
    } catch {
      return null;
    }
  }

  // ---------------- streams ----------------

  private sub(stream: string, cb: Listener): Unsubscribe {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    let set = this.subs.get(stream);
    if (!set) {
      set = new Set();
      this.subs.set(stream, set);
      this.pendingUnsub.delete(stream);
      this.pendingSub.add(stream);
      this.flushSoon();
    }
    set.add(cb);
    this.socket.start();
    this.startStatusTimer();
    return () => {
      const s = this.subs.get(stream);
      if (!s) return;
      s.delete(cb);
      if (s.size === 0) {
        this.subs.delete(stream);
        this.pendingSub.delete(stream);
        this.pendingUnsub.add(stream);
        this.flushSoon();
        if (this.subs.size === 0) this.scheduleIdleClose();
      }
    };
  }

  private scheduleIdleClose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.subs.size === 0) {
        this.socket.close();
        this.lastDataAt = 0;
        this.recomputeStatus();
      }
    }, 20000);
  }

  private flushSoon(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      const sub = [...this.pendingSub];
      const unsub = [...this.pendingUnsub];
      this.pendingSub.clear();
      this.pendingUnsub.clear();
      if (!this.socket.isOpen) return; // onOpen re-sends everything
      if (sub.length) this.socket.send(JSON.stringify({ method: 'SUBSCRIBE', params: sub, id: this.msgId++ }));
      if (unsub.length) this.socket.send(JSON.stringify({ method: 'UNSUBSCRIBE', params: unsub, id: this.msgId++ }));
    }, 0);
  }

  private resubscribeAll(): void {
    this.pendingSub.clear();
    this.pendingUnsub.clear();
    const all = [...this.subs.keys()];
    for (let i = 0; i < all.length; i += 150) {
      this.socket.send(JSON.stringify({ method: 'SUBSCRIBE', params: all.slice(i, i + 150), id: this.msgId++ }));
    }
  }

  private onMessage(raw: string): void {
    let msg: { stream?: string; data?: { E?: number } };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg.stream || msg.data === undefined) return; // control replies ({result:null,id})
    const now = Date.now();
    this.lastDataAt = now;
    const E = msg.data.E;
    if (typeof E === 'number' && this.timeSynced) {
      const l = Math.max(0, now + this.clockOffset - E);
      this.latency = this.latency === undefined ? l : this.latency * 0.8 + l * 0.2;
    }
    const set = this.subs.get(msg.stream);
    if (set) for (const cb of [...set]) cb(msg.data);
  }

  subscribeBars(sym: SymbolInfo, interval: Interval, cb: (u: BarUpdate) => void): Unsubscribe {
    let lastT = 0;
    return this.sub(`${sym.ticker.toLowerCase()}@kline_${interval}`, (d) => {
      const k = d?.k;
      if (!k) return;
      const t = Math.floor(Number(k.t) / 1000);
      const candle: Candle = { t, o: parseFloat(k.o), h: parseFloat(k.h), l: parseFloat(k.l), c: parseFloat(k.c), v: parseFloat(k.v) };
      if (![candle.o, candle.h, candle.l, candle.c].every(Number.isFinite)) return;
      const isNew = lastT !== 0 && t > lastT;
      lastT = Math.max(lastT, t);
      cb({ candle, isNew });
    });
  }

  subscribeQuote(sym: SymbolInfo, cb: (q: Quote) => void): Unsubscribe {
    return this.sub(`${sym.ticker.toLowerCase()}@miniTicker`, (d) => {
      const last = parseFloat(d.c);
      if (!Number.isFinite(last)) return;
      // NOTE: Binance's 24h-ticker "open" (o) is the price 24 h ago — used for the % change, labelled "24h" in the UI.
      cb({ sym: sym.id, last, ts: Number(d.E) || Date.now(), rx: Date.now(), prevClose: parseFloat(d.o), open: parseFloat(d.o), high: parseFloat(d.h), low: parseFloat(d.l), volume: parseFloat(d.v) });
    });
  }

  subscribeTrades(sym: SymbolInfo, cb: (t: Trade) => void): Unsubscribe {
    return this.sub(`${sym.ticker.toLowerCase()}@aggTrade`, (d) => {
      const p = parseFloat(d.p);
      const q = parseFloat(d.q);
      if (!Number.isFinite(p) || !Number.isFinite(q)) return;
      // m = buyer is the market maker → the SELLER was the aggressor
      cb({ t: Number(d.T), p, q, side: d.m ? 'sell' : 'buy' });
    });
  }

  /**
   * Depth for the heatmap: a LOCAL order book built from the diff stream + a REST snapshot (see orderBook.ts), emitted at
   * most 4×/s and limited to ±3 % around the mid price. A continuity gap triggers a fresh snapshot (≥ 2 s apart).
   */
  subscribeDepth(sym: SymbolInfo, cb: (d: DepthSnapshot) => void): Unsubscribe {
    const book = new LocalBook();
    const pair = sym.ticker.toUpperCase();
    let stopped = false;
    let loading = false;
    let lastTry = 0;
    let retry: ReturnType<typeof setTimeout> | null = null;

    const resync = (): void => {
      if (stopped || loading) return;
      const wait = Math.max(0, lastTry + 2000 - Date.now());
      if (wait > 0) {
        if (!retry) retry = setTimeout(() => ((retry = null), resync()), wait);
        return;
      }
      loading = true;
      lastTry = Date.now();
      this.rest<{ lastUpdateId: number; bids: [string, string][]; asks: [string, string][] }>(`/api/v3/depth?symbol=${pair}&limit=1000`)
        .then((s) => {
          if (stopped) return;
          if (book.loadSnapshot(s.lastUpdateId, s.bids ?? [], s.asks ?? []) === 'gap') {
            loading = false;
            resync();
          }
        })
        .catch(() => {
          // network trouble: try again later; the heatmap simply stops updating meanwhile
          if (!stopped && !retry) retry = setTimeout(() => ((retry = null), resync()), 4000);
        })
        .finally(() => {
          loading = false;
        });
    };

    const off = this.sub(`${sym.ticker.toLowerCase()}@depth@100ms`, (d) => {
      const r = book.onDiff({ U: Number(d.U), u: Number(d.u), b: d.b, a: d.a });
      if (r === 'gap') {
        book.reset();
        resync();
      }
    });
    resync();
    const timer = setInterval(() => {
      const snap = book.snapshot(Date.now());
      if (snap) cb(snap);
    }, 250);
    return () => {
      stopped = true;
      clearInterval(timer);
      if (retry) clearTimeout(retry);
      off();
    };
  }

  // ---------------- status ----------------

  private startStatusTimer(): void {
    if (this.statusTimer) return;
    this.statusTimer = setInterval(() => this.recomputeStatus(), 1000);
  }

  private recomputeStatus(): void {
    const now = Date.now();
    let s: FeedStatus;
    const lat = this.latency !== undefined ? ` · ${Math.round(this.latency)} ms` : '';
    if (this.subs.size === 0) s = { state: 'connecting', detail: 'Binance · idle', lastTickAt: this.lastDataAt };
    else if (this.socket.state === 'connecting') s = { state: 'connecting', detail: 'Binance · connecting…', lastTickAt: this.lastDataAt };
    else if (this.socket.state === 'closed') s = { state: 'offline', detail: 'Binance · reconnecting…', lastTickAt: this.lastDataAt };
    else if (this.lastDataAt === 0) s = { state: 'connecting', detail: 'Binance · waiting for data…', lastTickAt: 0 };
    else {
      const age = now - this.lastDataAt;
      if (age < 15000) s = { state: 'live', detail: `Binance${lat}`, lastTickAt: this.lastDataAt, latencyMs: this.latency };
      else if (age < 60000) s = { state: 'delayed', detail: `Binance · no data for ${Math.round(age / 1000)} s`, lastTickAt: this.lastDataAt };
      else s = { state: 'stale', detail: `Binance · no data for ${Math.round(age / 1000)} s`, lastTickAt: this.lastDataAt };
    }
    const prev = this.cur;
    if (prev.state === s.state && prev.detail === s.detail) return;
    this.cur = s;
    for (const l of [...this.statusListeners]) l(s);
  }

  onStatus(cb: (s: FeedStatus) => void): Unsubscribe {
    this.statusListeners.add(cb);
    cb(this.cur);
    return () => this.statusListeners.delete(cb);
  }

  status(): FeedStatus {
    return this.cur;
  }

  /** test/diagnostic hook */
  activeStreams(): string[] {
    return [...this.subs.keys()];
  }

  dispose(): void {
    this.socket.close();
    if (this.statusTimer) clearInterval(this.statusTimer);
    this.statusTimer = null;
  }
}

function safeStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}
