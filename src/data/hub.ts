// DataHub: one shared, ref-counted candle store per (symbol, interval), fed by a provider.
// Panels never talk to providers directly — they acquire a ManagedSeries and listen for SeriesEvents.
//
// Guarantees (the "no wrong prices" part):
//  - candles are sanitised and strictly ascending; every merge goes through the pure helpers in series.ts
//  - tick-built bars (India/Sim) are merged with history via `partial` updates and RECONCILED against REST
//    candles after each bar closes and after every reconnect; closed bars always end up equal to the REST data
//  - after a connection drop the missed bars are repaired from REST
//  - an integrity monitor cross-checks the live price against the provider's independent reference price

import { signal, type Signal } from '@preact/signals';
import type { BarUpdate, Candle, Interval, MarketProvider, Quote, SymbolInfo, Unsubscribe, FeedStatus } from '../types';
import { normalizeCandles, sanitizeCandle } from './series';

export type SeriesEvent =
  | { type: 'reset' }
  | { type: 'prepend'; count: number }
  | { type: 'bar'; candle: Candle; isNew: boolean }
  | { type: 'patch'; candles: Candle[] };

export const INITIAL_BARS: Record<Interval, number> = {
  '1m': 350,
  '3m': 350,
  '5m': 400,
  '15m': 400,
  '30m': 400,
  '1h': 400,
  '2h': 400,
  '4h': 400,
  '1d': 365,
  '1w': 260,
};

const DISPOSE_GRACE_MS = 30_000;
const INTEGRITY_EVERY_MS = 20_000;
const INTEGRITY_TOLERANCE = 0.005; // 0.5 %

function indexOfTime(cs: Candle[], t: number): number {
  let lo = 0;
  let hi = cs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = cs[mid].t;
    if (v === t) return mid;
    if (v < t) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

const same = (a: Candle, b: Candle): boolean => a.o === b.o && a.h === b.h && a.l === b.l && a.c === b.c && a.v === b.v;

export class ManagedSeries {
  candles: Candle[] = [];
  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  private lastState: FeedStatus['state'] | null = null;
  /** set when the live price disagrees with the independent reference price */
  readonly integrity = signal<string | null>(null);
  exhausted = false;
  refs = 0;

  private listeners = new Set<(e: SeriesEvent) => void>();
  private unsubBars: Unsubscribe | null = null;
  private unsubStatus: Unsubscribe | null = null;
  private buffer: BarUpdate[] | null = [];
  private disposed = false;
  private loadingMore = false;
  private wasDown = false;
  private base: { t: number; v: number } | null = null;
  private reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  private integrityTimer: ReturnType<typeof setInterval> | null = null;
  private badChecks = 0;
  lastTickAt = 0;

  constructor(
    readonly provider: MarketProvider,
    readonly sym: SymbolInfo,
    readonly interval: Interval,
  ) {}

  on(cb: (e: SeriesEvent) => void): Unsubscribe {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(e: SeriesEvent): void {
    for (const l of [...this.listeners]) l(e);
  }

  async start(): Promise<void> {
    // subscribe first and buffer, so no update is lost while history is loading
    this.unsubBars = this.provider.subscribeBars(this.sym, this.interval, (u) => {
      if (this.buffer) this.buffer.push(u);
      else this.onUpdate(u);
    });
    this.unsubStatus = this.provider.onStatus((s) => this.onStatus(s));
    try {
      const hist = await this.provider.history(this.sym, this.interval, { limit: INITIAL_BARS[this.interval] });
      if (this.disposed) return;
      this.candles = normalizeCandles(hist);
      this.exhausted = hist.length === 0;
      this.error.value = null;
    } catch (e) {
      if (this.disposed) return;
      this.error.value = e instanceof Error ? e.message : 'Could not load history';
    }
    const buffered = this.buffer ?? [];
    this.buffer = null;
    this.loading.value = false;
    this.emit({ type: 'reset' });
    for (const u of buffered) this.onUpdate(u);
    this.startIntegrity();
  }

  /** reload history from scratch (e.g. after an error or "retry") */
  async reload(): Promise<void> {
    this.loading.value = true;
    try {
      const hist = await this.provider.history(this.sym, this.interval, { limit: INITIAL_BARS[this.interval] });
      this.candles = normalizeCandles(hist);
      this.exhausted = hist.length === 0;
      this.error.value = null;
    } catch (e) {
      this.error.value = e instanceof Error ? e.message : 'Could not load history';
    }
    this.loading.value = false;
    this.emit({ type: 'reset' });
  }

  async loadMore(n = 1000): Promise<number> {
    if (this.loadingMore || this.exhausted || this.candles.length === 0) return 0;
    this.loadingMore = true;
    try {
      const first = this.candles[0].t;
      const older = normalizeCandles(await this.provider.history(this.sym, this.interval, { before: first, limit: n })).filter((c) => c.t < first);
      if (this.disposed) return 0;
      if (older.length === 0) {
        this.exhausted = true;
        return 0;
      }
      this.candles = older.concat(this.candles);
      this.emit({ type: 'prepend', count: older.length });
      return older.length;
    } catch (e) {
      this.error.value = e instanceof Error ? e.message : 'Could not load more history';
      return 0;
    } finally {
      this.loadingMore = false;
    }
  }

  // ---------- live updates ----------

  private onUpdate(u: BarUpdate): void {
    const c = sanitizeCandle(u.candle);
    if (!c) return;
    this.lastTickAt = Date.now();
    const cs = this.candles;
    const last = cs[cs.length - 1];
    if (!last || c.t > last.t) {
      cs.push(c);
      this.base = { t: c.t, v: 0 };
      this.emit({ type: 'bar', candle: c, isNew: !!last });
      if (last && !this.provider.exactBars) this.scheduleReconcile();
      return;
    }
    if (c.t === last.t) {
      let merged: Candle;
      if (u.partial) {
        if (!this.base || this.base.t !== last.t) this.base = { t: last.t, v: last.v - 0 }; // first partial for a history bar: volume so far is the base
        merged = { t: last.t, o: last.o, h: Math.max(last.h, c.h), l: Math.min(last.l, c.l), c: c.c, v: this.base.v + c.v };
      } else {
        merged = c;
      }
      cs[cs.length - 1] = merged;
      this.emit({ type: 'bar', candle: merged, isNew: false });
      return;
    }
    // update for an older bar (exchange corrected a closed bar)
    const i = indexOfTime(cs, c.t);
    if (i >= 0 && !u.partial) {
      cs[i] = c;
      this.emit({ type: 'patch', candles: [c] });
    }
  }

  private onStatus(s: FeedStatus): void {
    // History failed because the feed was unusable (not signed in / unreachable) and now it is usable → load it again. Only on that
    // transition, so a feed that keeps refusing history is not hammered on every status update.
    const unusable = s.state === 'login' || s.state === 'offline';
    const was = this.lastState;
    this.lastState = s.state;
    if (this.error.value !== null && !this.loading.value && (was === 'login' || was === 'offline') && !unusable) void this.reload();
    if (s.state === 'offline' || s.state === 'stale') this.wasDown = true;
    else if ((s.state === 'live' || s.state === 'simulated') && this.wasDown && !this.buffer) {
      this.wasDown = false;
      void this.repair();
    }
  }

  private scheduleReconcile(): void {
    if (this.reconcileTimer) return;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      void this.repair();
    }, 4000);
  }

  /** Fetch the most recent bars from REST and merge them in (authoritative for closed bars). */
  async repair(): Promise<void> {
    if (this.disposed || this.candles.length === 0) return;
    let rest: Candle[];
    try {
      rest = normalizeCandles(await this.provider.history(this.sym, this.interval, { limit: 200 }));
    } catch {
      return; // try again at the next opportunity
    }
    if (this.disposed) return;
    this.mergeRecent(rest);
  }

  /** exposed for tests */
  mergeRecent(rest: Candle[]): void {
    const cs = this.candles;
    const patched: Candle[] = [];
    for (const r of rest) {
      const last = cs[cs.length - 1];
      if (!last) return;
      if (r.t > last.t) {
        cs.push(r);
        this.emit({ type: 'bar', candle: r, isNew: true });
        continue;
      }
      const i = indexOfTime(cs, r.t);
      if (i < 0) {
        // a gap in the middle of our data: insert and tell the chart to reload everything
        cs.push(r);
        cs.sort((a, b) => a.t - b.t);
        this.emit({ type: 'reset' });
        continue;
      }
      if (i === cs.length - 1) {
        if (this.provider.exactBars) continue; // live stream is authoritative for the forming bar
        const m: Candle = { t: last.t, o: r.o, h: Math.max(last.h, r.h), l: Math.min(last.l, r.l), c: last.c, v: Math.max(last.v, r.v) };
        if (!same(m, last)) {
          cs[i] = m;
          this.emit({ type: 'bar', candle: m, isNew: false });
        }
        continue;
      }
      if (!same(cs[i], r)) {
        cs[i] = r;
        patched.push(r);
      }
    }
    if (patched.length) this.emit({ type: 'patch', candles: patched });
  }

  // ---------- integrity monitor ----------

  private startIntegrity(): void {
    if (!this.provider.referencePrice || this.integrityTimer) return;
    this.integrityTimer = setInterval(() => void this.checkIntegrity(), INTEGRITY_EVERY_MS);
  }

  private async checkIntegrity(): Promise<void> {
    if (this.disposed || !this.provider.referencePrice) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const last = this.candles[this.candles.length - 1];
    // only judge when the stream says it is live; staleness is reported by the feed badge
    if (!last || Date.now() - this.lastTickAt > 10_000) {
      this.badChecks = 0;
      this.integrity.value = null;
      return;
    }
    const ref = await this.provider.referencePrice(this.sym);
    if (ref === null || !Number.isFinite(ref) || ref <= 0) return;
    const diff = Math.abs(last.c - ref) / ref;
    if (diff > INTEGRITY_TOLERANCE) {
      this.badChecks++;
      if (this.badChecks >= 2) this.integrity.value = `Stream price differs from the exchange reference by ${(diff * 100).toFixed(2)}%`;
    } else {
      this.badChecks = 0;
      this.integrity.value = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.unsubBars?.();
    this.unsubStatus?.();
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
    if (this.integrityTimer) clearInterval(this.integrityTimer);
    this.listeners.clear();
  }
}

export interface QuoteHandle {
  quote: Signal<Quote | undefined>;
  release(): void;
}

export class DataHub {
  private series = new Map<string, ManagedSeries>();
  private disposeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private quotes = new Map<string, { sig: Signal<Quote | undefined>; refs: number; off: Unsubscribe }>();
  private lastQuotes = new Map<string, Quote>();
  private quoteDisposeTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly providerFor: (sym: SymbolInfo) => MarketProvider) {}

  acquire(sym: SymbolInfo, interval: Interval): ManagedSeries {
    const key = `${sym.id}|${interval}`;
    const pending = this.disposeTimers.get(key);
    if (pending) {
      clearTimeout(pending);
      this.disposeTimers.delete(key);
    }
    let s = this.series.get(key);
    if (!s) {
      s = new ManagedSeries(this.providerFor(sym), sym, interval);
      this.series.set(key, s);
      void s.start();
    }
    s.refs++;
    return s;
  }

  release(s: ManagedSeries): void {
    s.refs = Math.max(0, s.refs - 1);
    if (s.refs > 0) return;
    const key = `${s.sym.id}|${s.interval}`;
    if (this.disposeTimers.has(key)) return;
    this.disposeTimers.set(
      key,
      setTimeout(() => {
        this.disposeTimers.delete(key);
        if (s.refs === 0) {
          this.series.delete(key);
          s.dispose();
        }
      }, DISPOSE_GRACE_MS),
    );
  }

  peekQuote(symId: string): Quote | undefined {
    return this.quotes.get(symId)?.sig.peek() ?? this.lastQuotes.get(symId);
  }

  watchQuote(sym: SymbolInfo): QuoteHandle {
    const pending = this.quoteDisposeTimers.get(sym.id);
    if (pending) {
      clearTimeout(pending);
      this.quoteDisposeTimers.delete(sym.id);
    }
    let q = this.quotes.get(sym.id);
    if (!q) {
      const sig = signal<Quote | undefined>(this.lastQuotes.get(sym.id));
      const off = this.providerFor(sym).subscribeQuote(sym, (v) => {
        this.lastQuotes.set(sym.id, v);
        sig.value = v;
      });
      q = { sig, refs: 0, off };
      this.quotes.set(sym.id, q);
    }
    q.refs++;
    const entry = q;
    return {
      quote: entry.sig,
      release: () => {
        entry.refs = Math.max(0, entry.refs - 1);
        if (entry.refs > 0 || this.quoteDisposeTimers.has(sym.id)) return;
        this.quoteDisposeTimers.set(
          sym.id,
          setTimeout(() => {
            this.quoteDisposeTimers.delete(sym.id);
            if (entry.refs <= 0 && this.quotes.get(sym.id) === entry) {
              entry.off();
              this.quotes.delete(sym.id);
            }
          }, DISPOSE_GRACE_MS),
        );
      },
    };
  }

  provider(sym: SymbolInfo): MarketProvider {
    return this.providerFor(sym);
  }

  /** test/diagnostics */
  activeSeriesCount(): number {
    return this.series.size;
  }
}
