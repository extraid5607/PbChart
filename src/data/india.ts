// Indian markets provider — talks to the ZeroTerminal feed hub (server/*), never to the broker directly
// (browsers cannot set the HTTP headers Angel One's WebSocket requires). Wire format: shared/protocol.ts.
// Live bars are built from ticks locally (LiveBar) and reconciled against the hub's REST candles by the DataHub.

import type { BrokerInfo, ClientMsg, ConnectedInfo, HubSymbol, OpenInterestSnapshot, ServerMsg, SessionInfo, CandlesResponse, CandleRow } from '../../shared/protocol';
import type {
  BarUpdate,
  Candle,
  FeedStatus,
  HistoryRequest,
  Interval,
  MarketProvider,
  MarketSession,
  Quote,
  SymbolInfo,
  Trade,
  DepthSnapshot,
  Unsubscribe,
} from '../types';
import { TickRuleClassifier } from '../analytics/tickRule';
import { LiveBar, decimalsOf, normalizeCandles } from './series';
import { barsPerDay, marketPhase } from './time';
import { ConnectError } from './connect';
import { ReconnectingSocket, type WsCtor } from './wsClient';

export interface IndiaTick {
  sym: string;
  ltp: number;
  ts: number;
  /** volume traded since the previous tick of this symbol (0 if unknown / first tick) */
  dVol: number;
  cumVol?: number;
  o?: number;
  h?: number;
  l?: number;
  pc?: number;
}

export interface IndiaStatusInput {
  session: SessionInfo | null;
  sessionError: boolean;
  socket: 'connecting' | 'open' | 'closed';
  now: number;
  lastTickAt: number;
  rttMs?: number;
  subs: number;
  session24: MarketSession;
}

const sessionOfExchange = (e: HubSymbol['exchange']): MarketSession => (e === 'BSE' ? 'bse' : e === 'MCX' ? 'mcx' : 'nse');

/** Pure status derivation — unit-tested. Never claims "live" without fresh data or a healthy connection. */
export function computeIndiaStatus(i: IndiaStatusInput): FeedStatus {
  const base = { lastTickAt: i.lastTickAt };
  if (!i.session) {
    return { ...base, state: 'offline', detail: i.sessionError ? 'Indian feed needs the ZeroTerminal server — not reachable' : 'Indian feed · connecting…' };
  }
  const s = i.session;
  if (s.mock) return { ...base, state: 'simulated', detail: 'MOCK BROKER — not real prices' };
  if (s.feed === 'not_configured') return { ...base, state: 'offline', detail: 'Indian live feed is not configured on this server' };
  if (s.feed === 'unlock_required') return { ...base, state: 'login', detail: 'Enter the access code to unlock Indian live data' };
  if (s.feed === 'login_required') return { ...base, state: 'login', detail: s.personalLogin ? 'Connect a broker account to get live data' : 'Connect your Angel One account to get live data' };
  if (s.feed === 'error') return { ...base, state: 'offline', detail: s.message ? `Indian feed error — ${s.message}` : 'Indian feed error' };
  if (i.socket === 'connecting') return { ...base, state: 'connecting', detail: 'Indian feed · connecting…' };
  if (i.socket === 'closed') return { ...base, state: 'offline', detail: 'Indian feed · reconnecting…' };
  if (s.freeTier) {
    if (marketPhase(i.session24, i.now) === 'closed') return { ...base, state: 'closed', detail: 'Free feed (Yahoo Finance · delayed) · Market closed' };
    return { ...base, state: 'delayed', detail: 'Free feed (Yahoo Finance · delayed) · Connect broker for live', latencyMs: i.rttMs };
  }
  if (marketPhase(i.session24, i.now) === 'closed') return { ...base, state: 'closed', detail: 'Market closed' };
  if (i.subs === 0) return { ...base, state: 'connecting', detail: 'Indian feed · idle' };
  if (i.lastTickAt === 0) return { ...base, state: 'connecting', detail: 'Connected · waiting for first tick' };
  const age = i.now - i.lastTickAt;
  const rtt = i.rttMs !== undefined ? ` · ${Math.round(i.rttMs)} ms` : '';
  const who = s.connected?.name ?? 'Angel One';
  const how = s.connected?.feed === 'polled' ? ' · near-live (polled)' : '';
  if (age < 10000) return { ...base, state: 'live', detail: `${who} via hub${how}${rtt}`, latencyMs: i.rttMs };
  if (age < 60000) return { ...base, state: 'delayed', detail: `Connected · last tick ${Math.round(age / 1000)} s ago`, latencyMs: i.rttMs };
  return { ...base, state: 'stale', detail: `Connected · no tick for ${Math.round(age / 60000)} min (illiquid symbol or feed issue)`, latencyMs: i.rttMs };
}

export interface HubClientOptions {
  /** '' = same origin (recommended). Otherwise e.g. "https://my-hub.example.com" (cookies then need SameSite=None) */
  base?: string;
  fetchImpl?: typeof fetch;
  WebSocketImpl?: WsCtor;
  /** location lookup, injectable for tests */
  location?: { protocol: string; host: string };
}

export class HubClient {
  readonly base: string;
  session: SessionInfo | null = null;
  sessionError = false;
  lastTickAt = 0;
  rttMs: number | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly loc: { protocol: string; host: string } | undefined;
  private socket: ReconnectingSocket;
  private tickSubs = new Map<string, Set<(t: IndiaTick) => void>>();
  private depthSubs = new Map<string, Set<(d: DepthSnapshot) => void>>();
  private lastVol = new Map<string, number>();
  private listeners = new Set<() => void>();
  private pingSentAt = 0;

  constructor(opts: HubClientOptions = {}) {
    this.base = (opts.base ?? '').replace(/\/+$/, '');
    this.fetchImpl = opts.fetchImpl ?? ((...a) => fetch(...a));
    this.loc = opts.location ?? (typeof location !== 'undefined' ? location : undefined);
    this.socket = new ReconnectingSocket({
      urls: () => [this.wsUrl()],
      WebSocketImpl: opts.WebSocketImpl,
      onMessage: (d) => this.onMessage(d),
      onState: () => this.emit(),
      pingMs: 10000,
      pingMessage: () => {
        this.pingSentAt = Date.now();
        return JSON.stringify({ op: 'ping', t: this.pingSentAt } satisfies ClientMsg);
      },
      staleMs: 35000,
      watchdogActive: () => this.tickSubs.size > 0,
    });
  }

  private wsUrl(): string {
    if (this.base) return this.base.replace(/^http/, 'ws') + '/ws';
    const secure = this.loc?.protocol === 'https:';
    return `${secure ? 'wss' : 'ws'}://${this.loc?.host ?? 'localhost'}/ws`;
  }

  get socketState(): 'connecting' | 'open' | 'closed' {
    return this.socket.state;
  }

  onChange(cb: () => void): Unsubscribe {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(): void {
    for (const l of [...this.listeners]) l();
  }

  async json<T>(path: string, init?: RequestInit): Promise<T> {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 20_000);
    let res: Response;
    try {
      res = await this.fetchImpl(this.base + path, {
        credentials: this.base ? 'include' : 'same-origin',
        signal: ac.signal,
        ...init,
      });
    } finally {
      clearTimeout(t);
    }
    if (!res.ok) {
      let msg = `Server error ${res.status}`;
      try {
        const body = (await res.json()) as { error?: string; message?: string };
        msg = body.message ?? body.error ?? msg;
      } catch {
        /* ignore */
      }
      throw new Error(msg);
    }
    return (await res.json()) as T;
  }

  async refreshSession(): Promise<SessionInfo | null> {
    try {
      this.session = await this.json<SessionInfo>('/api/in/session');
      this.sessionError = false;
    } catch {
      this.sessionError = true;
    }
    this.emit();
    return this.session;
  }

  async unlock(code: string): Promise<boolean> {
    const res = await this.fetchImpl(this.base + '/api/in/unlock', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: this.base ? 'include' : 'same-origin',
      body: JSON.stringify({ code }),
    });
    if (!res.ok) return false;
    await this.refreshSession();
    this.socket.forceReconnect(); // re-handshake so the cookie takes effect
    return true;
  }

  /** the brokers this hub can connect to, with what each one needs (the form is built from this) */
  async brokers(): Promise<{ enabled: boolean; brokers: BrokerInfo[] }> {
    return this.json<{ enabled: boolean; brokers: BrokerInfo[] }>('/api/in/brokers');
  }

  /**
   * Sign this browser in to a broker through the hub. On success the hub sets a session cookie; the socket is re-opened so the
   * cookie takes effect, and the session is refreshed. Throws ConnectError with the hub's own words on failure.
   */
  async connect(broker: string, fields: Record<string, string>): Promise<ConnectedInfo> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.base + '/api/in/connect', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: this.base ? 'include' : 'same-origin',
        body: JSON.stringify({ broker, fields }),
      });
    } catch {
      throw new ConnectError('Could not reach the ZeroTerminal server. Check your connection and try again.', 'network', 0);
    }
    let body: { connected?: ConnectedInfo; error?: string; message?: string } = {};
    try {
      body = (await res.json()) as typeof body;
    } catch {
      /* not JSON */
    }
    if (!res.ok || !body.connected) throw new ConnectError(body.message ?? `The server refused the sign-in (${res.status}).`, body.error ?? 'error', res.status);
    await this.refreshSession();
    this.socket.forceReconnect();
    return body.connected;
  }

  /** end this browser's broker session on the hub (the saved details on this device are NOT touched) */
  async disconnect(): Promise<void> {
    try {
      await this.fetchImpl(this.base + '/api/in/disconnect', { method: 'POST', credentials: this.base ? 'include' : 'same-origin' });
    } catch {
      /* the cookie may already be gone; refresh below shows the truth */
    }
    await this.refreshSession();
    this.socket.forceReconnect();
  }

  /** Option Chain Open Interest snapshot for an Indian underlying. */
  async openInterest(sym: string, expiry?: string, span?: number): Promise<OpenInterestSnapshot> {
    const q = new URLSearchParams({ sym });
    if (expiry) q.set('expiry', expiry);
    if (span !== undefined) q.set('span', String(span));
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 20_000);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}/api/in/oi?${q.toString()}`, {
        credentials: this.base ? 'include' : 'same-origin',
        signal: ac.signal,
      });
    } catch {
      throw new ConnectError('Could not reach the ZeroTerminal server. Check your connection and try again.', 'network', 0);
    } finally {
      clearTimeout(t);
    }
    if (!res.ok) {
      let body: { error?: string; message?: string } = {};
      try {
        body = (await res.json()) as typeof body;
      } catch {
        /* non-JSON */
      }
      if (body.error === 'login_required') void this.refreshSession();
      throw new ConnectError(body.message ?? `Option chain error (${res.status}).`, body.error ?? 'error', res.status);
    }
    return (await res.json()) as OpenInterestSnapshot;
  }

  subscribeTicks(sym: string, cb: (t: IndiaTick) => void): Unsubscribe {
    let set = this.tickSubs.get(sym);
    if (!set) {
      set = new Set();
      this.tickSubs.set(sym, set);
      this.send({ op: 'sub', id: sym, sym, mode: 'quote' });
    }
    set.add(cb);
    this.socket.start();
    if (!this.session) void this.refreshSession();
    return () => {
      const s = this.tickSubs.get(sym);
      if (!s) return;
      s.delete(cb);
      if (s.size === 0) {
        this.tickSubs.delete(sym);
        this.lastVol.delete(sym);
        this.send({ op: 'unsub', id: sym });
        this.emit();
      }
    };
  }

  /** level-2 depth (NSE cash only — the hub answers `depth_unsupported` otherwise, in which case no data simply arrives) */
  subscribeDepth(sym: string, cb: (d: DepthSnapshot) => void): Unsubscribe {
    const id = sym + '#d';
    let set = this.depthSubs.get(sym);
    if (!set) {
      set = new Set();
      this.depthSubs.set(sym, set);
      this.send({ op: 'sub', id, sym, mode: 'depth' });
    }
    set.add(cb);
    this.socket.start();
    return () => {
      const s = this.depthSubs.get(sym);
      if (!s) return;
      s.delete(cb);
      if (s.size === 0) {
        this.depthSubs.delete(sym);
        this.send({ op: 'unsub', id });
      }
    };
  }

  get subscriptionCount(): number {
    return this.tickSubs.size;
  }

  private send(m: ClientMsg): void {
    this.socket.send(JSON.stringify(m)); // silently dropped when not open; hello handler re-sends everything
  }

  private onMessage(raw: string): void {
    let m: ServerMsg;
    try {
      m = JSON.parse(raw) as ServerMsg;
    } catch {
      return;
    }
    switch (m.type) {
      case 'hello':
        this.session = m.session;
        this.sessionError = false;
        for (const sym of this.tickSubs.keys()) this.send({ op: 'sub', id: sym, sym, mode: 'quote' });
        for (const sym of this.depthSubs.keys()) this.send({ op: 'sub', id: sym + '#d', sym, mode: 'depth' });
        this.emit();
        break;
      case 'tick': {
        if (!Number.isFinite(m.ltp) || m.ltp <= 0) return;
        const set = this.tickSubs.get(m.sym);
        if (!set) return;
        let dVol = 0;
        if (m.vol !== undefined && Number.isFinite(m.vol)) {
          const prev = this.lastVol.get(m.sym);
          if (prev !== undefined && m.vol >= prev) dVol = m.vol - prev;
          this.lastVol.set(m.sym, m.vol); // a decrease = new session / reset: just re-baseline
        }
        this.lastTickAt = Date.now();
        const t: IndiaTick = { sym: m.sym, ltp: m.ltp, ts: m.ts, dVol, cumVol: m.vol, o: m.o, h: m.h, l: m.l, pc: m.pc };
        for (const cb of [...set]) cb(t);
        break;
      }
      case 'pong':
        this.rttMs = Math.max(0, Date.now() - m.t);
        this.emit();
        break;
      case 'status':
      case 'error':
        if (m.type === 'error' && (m.code === 'unlock_required' || m.code === 'login_required' || m.code === 'not_configured')) void this.refreshSession();
        this.emit();
        break;
      case 'depth': {
        const set = this.depthSubs.get(m.sym);
        if (!set || set.size === 0) return;
        const conv = (rows: [number, number, number][]) => (Array.isArray(rows) ? rows : []).map((r) => ({ p: r[0], q: r[1] })).filter((l) => Number.isFinite(l.p) && l.p > 0 && Number.isFinite(l.q) && l.q > 0);
        const snap: DepthSnapshot = { t: Number.isFinite(m.ts) ? m.ts : Date.now(), bids: conv(m.bids), asks: conv(m.asks) };
        for (const cb of [...set]) cb(snap);
        break;
      }
    }
  }

  stop(): void {
    this.socket.close();
  }
}

export interface IndiaProviderOptions extends HubClientOptions {
  client?: HubClient;
}

export class IndiaProvider implements MarketProvider {
  readonly id = 'india' as const;
  readonly exactBars = false;
  readonly client: HubClient;
  private infoCache = new Map<string, SymbolInfo>();
  private prevCloseCache = new Map<string, number>();
  private prevCloseInflight = new Map<string, Promise<number | undefined>>();
  private statusListeners = new Set<(s: FeedStatus) => void>();
  private cur: FeedStatus = { state: 'connecting', detail: 'Indian feed · idle', lastTickAt: 0 };
  private statusTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: IndiaProviderOptions = {}) {
    this.client = opts.client ?? new HubClient(opts);
    this.client.onChange(() => this.recompute());
  }

  private toInfo(h: HubSymbol): SymbolInfo {
    const cached = this.infoCache.get(h.id);
    if (cached) return cached;
    const session = sessionOfExchange(h.exchange);
    const info: SymbolInfo = {
      id: h.id,
      provider: 'india',
      ticker: h.ticker,
      name: h.name,
      exchange: h.exchange,
      kind: h.kind,
      currency: 'INR',
      tickSize: h.tickSize,
      precision: Math.max(2, decimalsOf(h.tickSize)),
      session,
      tz: 'Asia/Kolkata',
      hasTrades: false, // no exchange trade feed: aggressor side is ESTIMATED from quote updates (tradesApprox)
      hasDepth: h.exchange === 'NSE' && h.kind === 'stock',
      tradesApprox: true,
      meta: { token: h.token },
    };
    this.infoCache.set(h.id, info);
    return info;
  }

  async search(query: string, limit = 20): Promise<SymbolInfo[]> {
    try {
      const rows = await this.client.json<HubSymbol[]>(`/api/in/search?q=${encodeURIComponent(query)}&limit=${limit}`);
      return rows.map((r) => this.toInfo(r));
    } catch {
      return [];
    }
  }

  async resolve(id: string): Promise<SymbolInfo | null> {
    const hit = this.infoCache.get(id);
    if (hit) return hit;
    const ticker = id.split(':')[1] ?? '';
    const rows = await this.search(ticker, 10);
    return rows.find((r) => r.id === id) ?? null;
  }

  async history(sym: SymbolInfo, interval: Interval, req: HistoryRequest): Promise<Candle[]> {
    const to = req.before !== undefined ? req.before : Math.floor(Date.now() / 1000) + 3600;
    const perDay = Math.max(barsPerDay(sym.session, interval), 0.1);
    const spanDays = Math.ceil((req.limit / perDay) * 1.45) + 3;
    const from = to - spanDays * 86400;
    const q = `/api/in/candles?sym=${encodeURIComponent(sym.id)}&interval=${interval}&from=${Math.floor(from)}&to=${Math.floor(to)}`;
    const res = await this.client.json<CandlesResponse>(q);
    const cs = (res.candles as CandleRow[]).map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }));
    let out = normalizeCandles(cs);
    if (req.before !== undefined) out = out.filter((c) => c.t < req.before!);
    return out.slice(-req.limit);
  }

  async referencePrice(sym: SymbolInfo): Promise<number | null> {
    try {
      const r = await this.client.json<{ ltp: number }>(`/api/in/quote?sym=${encodeURIComponent(sym.id)}`);
      return Number.isFinite(r.ltp) && r.ltp > 0 ? r.ltp : null;
    } catch {
      return null;
    }
  }

  subscribeBars(sym: SymbolInfo, interval: Interval, cb: (u: BarUpdate) => void): Unsubscribe {
    const lb = new LiveBar(sym.session, interval);
    this.startStatusTimer();
    const off = this.client.subscribeTicks(sym.id, (t) => {
      const r = lb.push(t.ltp, t.ts, t.dVol);
      if (r) cb({ candle: r.candle, isNew: r.isNew, partial: true });
    });
    return () => {
      off();
      this.maybeStopTimer();
    };
  }

  private ensurePrevClose(sym: SymbolInfo): Promise<number | undefined> {
    const hit = this.prevCloseCache.get(sym.id);
    if (hit !== undefined) return Promise.resolve(hit);
    let p = this.prevCloseInflight.get(sym.id);
    if (!p) {
      p = (async () => {
        try {
          const qr = await this.client.json<{ ltp?: number; prevClose?: number }>(`/api/in/quote?sym=${encodeURIComponent(sym.id)}`);
          if (typeof qr.prevClose === 'number' && qr.prevClose > 0) {
            this.prevCloseCache.set(sym.id, qr.prevClose);
            return qr.prevClose;
          }
        } catch {
          /* fall back to daily candles */
        }
        try {
          const rows = await this.history(sym, '1d', { limit: 6 });
          if (rows.length >= 2) {
            // If the latest daily bar matches today in IST, the previous bar's close is previous session close;
            // otherwise the previous bar or earlier close is used cleanly.
            const latest = rows[rows.length - 1];
            const prev = rows[rows.length - 2];
            const pc = latest && prev ? prev.c : undefined;
            if (pc && pc > 0) {
              this.prevCloseCache.set(sym.id, pc);
              return pc;
            }
          }
        } catch {
          /* optional */
        }
        return undefined;
      })().finally(() => this.prevCloseInflight.delete(sym.id));
      this.prevCloseInflight.set(sym.id, p);
    }
    return p;
  }

  subscribeQuote(sym: SymbolInfo, cb: (q: Quote) => void): Unsubscribe {
    this.startStatusTimer();
    let active = true;
    let lastTick: IndiaTick | null = null;
    let requestedPc = false;
    const emit = (t: IndiaTick, pc?: number) => {
      cb({ sym: sym.id, last: t.ltp, ts: t.ts, rx: Date.now(), prevClose: pc, open: t.o, high: t.h, low: t.l, volume: t.cumVol });
    };
    const off = this.client.subscribeTicks(sym.id, (t) => {
      lastTick = t;
      if (t.pc !== undefined && t.pc > 0) {
        this.prevCloseCache.set(sym.id, t.pc);
        emit(t, t.pc);
        return;
      }
      const cached = this.prevCloseCache.get(sym.id);
      if (cached !== undefined) {
        emit(t, cached);
        return;
      }
      emit(t, undefined);
      if (!requestedPc) {
        requestedPc = true;
        void this.ensurePrevClose(sym).then((pc) => {
          if (active && pc !== undefined && lastTick) emit(lastTick, pc);
        });
      }
    });
    // If market is closed or WS tick hasn't arrived yet (e.g. newly attached broker), seed price + prevClose from REST once
    const seedTimer = setTimeout(() => {
      if (!active || lastTick) return;
      void Promise.allSettled([
        this.client.json<{ ltp: number; ts?: number; prevClose?: number }>(`/api/in/quote?sym=${encodeURIComponent(sym.id)}`),
        this.ensurePrevClose(sym),
      ]).then(([qRes, pcRes]) => {
        if (!active || lastTick) return;
        const qr = qRes.status === 'fulfilled' ? qRes.value : null;
        const pc = qr?.prevClose ?? (pcRes.status === 'fulfilled' ? pcRes.value : undefined);
        if (qr && Number.isFinite(qr.ltp) && qr.ltp > 0) {
          cb({ sym: sym.id, last: qr.ltp, ts: qr.ts ?? Date.now(), rx: Date.now(), ...(pc ? { prevClose: pc } : {}) });
        }
      });
    }, 900);
    return () => {
      active = false;
      clearTimeout(seedTimer);
      off();
      this.maybeStopTimer();
    };
  }

  /**
   * ESTIMATED trades: the broker sends quote snapshots (last price + cumulative volume), not individual trades. Volume that
   * appeared between two snapshots is assigned to one side by the tick rule (see TickRuleClassifier). Every trade has approx:true.
   */
  subscribeTrades(sym: SymbolInfo, cb: (t: Trade) => void): Unsubscribe {
    const clf = new TickRuleClassifier();
    this.startStatusTimer();
    const off = this.client.subscribeTicks(sym.id, (t) => {
      if (t.cumVol === undefined) return;
      const tr = clf.push(t.ltp, t.cumVol, t.ts);
      if (tr) cb(tr);
    });
    return () => {
      off();
      this.maybeStopTimer();
    };
  }

  subscribeDepth(sym: SymbolInfo, cb: (d: DepthSnapshot) => void): Unsubscribe {
    return this.client.subscribeDepth(sym.id, cb);
  }

  openInterest(sym: string, expiry?: string, span?: number): Promise<OpenInterestSnapshot> {
    return this.client.openInterest(sym, expiry, span);
  }

  private startStatusTimer(): void {
    if (this.statusTimer) return;
    this.statusTimer = setInterval(() => this.recompute(), 1000);
  }

  private maybeStopTimer(): void {
    if (this.client.subscriptionCount === 0 && this.statusTimer) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
    this.recompute();
  }

  private recompute(): void {
    const s = computeIndiaStatus({
      session: this.client.session,
      sessionError: this.client.sessionError,
      socket: this.client.socketState,
      now: Date.now(),
      lastTickAt: this.client.lastTickAt,
      rttMs: this.client.rttMs,
      subs: this.client.subscriptionCount,
      session24: 'nse',
    });
    if (s.state === this.cur.state && s.detail === this.cur.detail) return;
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
}
