// US Stocks, US Indices, and World Market Stocks & Indices provider (talks to /api/world/*).

import type { CandlesResponse } from '../../shared/protocol';
import type { BarUpdate, Candle, FeedStatus, HistoryRequest, Interval, MarketProvider, Quote, SymbolInfo, Unsubscribe } from '../types';
import { LiveBar, decimalsOf, normalizeCandles } from './series';
import { barsPerDay, isForexOpen } from './time';

interface WorldSymbolMsg {
  id: string;
  ticker: string;
  name: string;
  market: 'US' | 'WORLD';
  exchangeLabel: string;
  kind: 'stock' | 'index' | 'future';
  currency: string;
  tz: string;
  tickSize: number;
}

interface WorldQuoteMsg {
  sym: string;
  ltp: number;
  ts: number;
  prevClose?: number;
}

const POLL_MS = 3_000;

function toSymbolInfo(m: WorldSymbolMsg): SymbolInfo {
  const tick = m.tickSize > 0 ? m.tickSize : 0.01;
  return {
    id: m.id,
    provider: 'world',
    ticker: m.ticker,
    name: m.name,
    exchange: m.exchangeLabel || m.market,
    kind: m.kind,
    currency: m.currency || 'USD',
    tickSize: tick,
    precision: decimalsOf(tick),
    session: 'global',
    tz: m.tz || 'America/New_York',
    hasTrades: false,
    hasDepth: false,
  };
}

export class WorldProvider implements MarketProvider {
  readonly id = 'world' as const;
  readonly exactBars = false;

  private readonly cache = new Map<string, SymbolInfo>();
  private readonly quoteSubs = new Map<string, Set<(q: Quote) => void>>();
  private readonly barSubs = new Map<string, Set<{ interval: Interval; live: LiveBar; cb: (u: BarUpdate) => void }>>();
  private readonly statusListeners = new Set<(s: FeedStatus) => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private inflight = false;
  private lastTickAt = 0;
  private lastError = false;

  private async json<T>(path: string): Promise<T> {
    const res = await fetch(path);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  async search(query: string, limit = 25): Promise<SymbolInfo[]> {
    const q = query.trim();
    const list = await this.json<WorldSymbolMsg[]>(`/api/world/search?q=${encodeURIComponent(q)}&limit=${encodeURIComponent(String(limit))}`);
    const out = list.map(toSymbolInfo);
    for (const s of out) this.cache.set(s.id.toUpperCase(), s);
    return out;
  }

  async resolve(id: string): Promise<SymbolInfo | null> {
    const upper = id.trim().toUpperCase();
    const hit = this.cache.get(upper);
    if (hit) return hit;
    try {
      const m = await this.json<WorldSymbolMsg>(`/api/world/resolve?sym=${encodeURIComponent(upper)}`);
      const s = toSymbolInfo(m);
      this.cache.set(s.id.toUpperCase(), s);
      return s;
    } catch {
      return null;
    }
  }

  async history(sym: SymbolInfo, interval: Interval, req: HistoryRequest): Promise<Candle[]> {
    const to = req.before ?? Math.floor(Date.now() / 1000);
    const perDay = Math.max(0.2, barsPerDay(sym.session, interval));
    const days = Math.min(3650, Math.max(5, Math.ceil((req.limit / perDay) * 1.6)));
    const from = Math.max(946_684_800, to - days * 86_400);
    const res = await this.json<CandlesResponse>(
      `/api/world/candles?sym=${encodeURIComponent(sym.id)}&interval=${encodeURIComponent(interval)}&from=${from}&to=${to}`,
    );
    const rows: Candle[] = res.candles.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }));
    return normalizeCandles(rows).slice(-req.limit);
  }

  private ensurePolling(): void {
    const active = this.quoteSubs.size > 0 || this.barSubs.size > 0;
    if (active && !this.timer) {
      void this.pollOnce();
      this.timer = setInterval(() => {
        if (isForexOpen(Date.now() / 1000)) void this.pollOnce();
        else this.emitStatus();
      }, POLL_MS);
    } else if (!active && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async pollOnce(): Promise<void> {
    if (this.inflight) return;
    const syms = new Set<string>([...this.quoteSubs.keys(), ...this.barSubs.keys()]);
    if (syms.size === 0) return;
    this.inflight = true;
    try {
      const res = await this.json<{ quotes: WorldQuoteMsg[] }>(`/api/world/quotes?syms=${encodeURIComponent([...syms].slice(0, 30).join(','))}`);
      const rx = Date.now();
      this.lastError = false;
      for (const item of res.quotes) {
        this.lastTickAt = rx;
        const q: Quote = {
          sym: item.sym,
          last: item.ltp,
          ts: item.ts || rx,
          rx,
          ...(item.prevClose ? { prevClose: item.prevClose } : {}),
        };
        const qListeners = this.quoteSubs.get(item.sym);
        if (qListeners) for (const cb of [...qListeners]) cb(q);

        const bListeners = this.barSubs.get(item.sym);
        if (bListeners && isForexOpen(q.ts / 1000)) {
          for (const sub of [...bListeners]) {
            const u = sub.live.push(item.ltp, q.ts, 0);
            if (u) sub.cb({ ...u, partial: true });
          }
        }
      }
    } catch {
      this.lastError = true;
    } finally {
      this.inflight = false;
      this.emitStatus();
    }
  }

  subscribeBars(sym: SymbolInfo, interval: Interval, cb: (u: BarUpdate) => void): Unsubscribe {
    let set = this.barSubs.get(sym.id);
    if (!set) {
      set = new Set();
      this.barSubs.set(sym.id, set);
    }
    const entry = { interval, live: new LiveBar(sym.session, interval), cb };
    set.add(entry);
    this.ensurePolling();
    return () => {
      set!.delete(entry);
      if (set!.size === 0) this.barSubs.delete(sym.id);
      this.ensurePolling();
    };
  }

  subscribeQuote(sym: SymbolInfo, cb: (q: Quote) => void): Unsubscribe {
    let set = this.quoteSubs.get(sym.id);
    if (!set) {
      set = new Set();
      this.quoteSubs.set(sym.id, set);
    }
    set.add(cb);
    this.ensurePolling();
    return () => {
      set!.delete(cb);
      if (set!.size === 0) this.quoteSubs.delete(sym.id);
      this.ensurePolling();
    };
  }

  status(): FeedStatus {
    const now = Date.now();
    if (!isForexOpen(now / 1000)) {
      return { state: 'closed', detail: 'US & World markets closed (weekend)', lastTickAt: this.lastTickAt };
    }
    if (this.lastError && now - this.lastTickAt > 15_000) {
      return { state: 'offline', detail: 'Global feed unreachable — retrying…', lastTickAt: this.lastTickAt };
    }
    if (this.lastTickAt === 0) {
      return { state: 'connecting', detail: 'US & World feed · connecting…', lastTickAt: 0 };
    }
    const age = now - this.lastTickAt;
    if (age < 12_000) return { state: 'delayed', detail: 'Yahoo Finance · US & World (near-live)', lastTickAt: this.lastTickAt };
    return { state: 'delayed', detail: `US & World feed · updated ${Math.round(age / 1000)} s ago`, lastTickAt: this.lastTickAt };
  }

  onStatus(cb: (s: FeedStatus) => void): Unsubscribe {
    this.statusListeners.add(cb);
    return () => this.statusListeners.delete(cb);
  }

  private emitStatus(): void {
    const s = this.status();
    for (const cb of [...this.statusListeners]) cb(s);
  }

  async referencePrice(sym: SymbolInfo): Promise<number | null> {
    try {
      const q = await this.json<WorldQuoteMsg>(`/api/world/quote?sym=${encodeURIComponent(sym.id)}`);
      return q.ltp > 0 ? q.ltp : null;
    } catch {
      return null;
    }
  }
}
