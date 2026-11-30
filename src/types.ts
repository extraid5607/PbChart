// Core market-data types shared by providers, the data hub, charts and analytics.
// All timestamps: candle `t` is UNIX SECONDS (UTC) of the bar open; Trade/Depth `t` is UNIX MILLISECONDS.

export type Interval = '1m' | '3m' | '5m' | '15m' | '30m' | '1h' | '2h' | '4h' | '1d' | '1w';

export const INTERVALS: Interval[] = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '1d', '1w'];

export const INTERVAL_SECONDS: Record<Interval, number> = {
  '1m': 60,
  '3m': 180,
  '5m': 300,
  '15m': 900,
  '30m': 1800,
  '1h': 3600,
  '2h': 7200,
  '4h': 14400,
  '1d': 86400,
  '1w': 604800,
};

export interface Candle {
  /** bar open time, UNIX seconds UTC */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface Trade {
  /** UNIX milliseconds */
  t: number;
  p: number;
  q: number;
  /** aggressor side: 'buy' = buyer lifted the ask, 'sell' = seller hit the bid */
  side: 'buy' | 'sell';
  /** true when side/size was inferred (tick rule) rather than reported by the exchange */
  approx?: boolean;
}

export interface DepthLevel {
  p: number;
  q: number;
}

export interface DepthSnapshot {
  /** UNIX milliseconds */
  t: number;
  /** best (highest) bid first */
  bids: DepthLevel[];
  /** best (lowest) ask first */
  asks: DepthLevel[];
}

/** A live price update for watchlists / alerts / status bar (not bar-aligned). */
export interface Quote {
  sym: string;
  /** last traded price */
  last: number;
  /** UNIX ms of the exchange timestamp when known, otherwise local receive time */
  ts: number;
  /** local receive time (UNIX ms) – used for staleness checks */
  rx: number;
  /** previous session close / 24h-ago price used for % change, if known */
  prevClose?: number;
  open?: number;
  high?: number;
  low?: number;
  /** cumulative volume for the session/24h if known */
  volume?: number;
}

export type SymbolKind = 'crypto' | 'stock' | 'index' | 'future' | 'forex' | 'sim';
export type MarketSession = 'crypto24x7' | 'forex24x5' | 'global' | 'nse' | 'bse' | 'mcx' | 'sim24x7';
export type ProviderId = 'binance' | 'india' | 'forex' | 'world' | 'sim';

export interface SymbolInfo {
  /** globally unique id, e.g. "BINANCE:BTCUSDT", "NSE:RELIANCE", "SIM:DEMO" */
  id: string;
  provider: ProviderId;
  ticker: string;
  name: string;
  exchange: string;
  kind: SymbolKind;
  currency: string;
  /** minimum price increment, used for price formatting and footprint bucketing */
  tickSize: number;
  /** number of decimals to display */
  precision: number;
  session: MarketSession;
  /** IANA timezone of the exchange, e.g. "Asia/Kolkata" or "UTC" */
  tz: string;
  /** whether this symbol can stream real trades (needed for exact footprint) */
  hasTrades: boolean;
  /** whether level-2 depth is available (needed for the heatmap) */
  hasDepth: boolean;
  /** footprint can be ESTIMATED from quote ticks (tick rule) even though real trades are unavailable */
  tradesApprox?: boolean;
  /** provider-private fields (e.g. Angel One instrument token) */
  meta?: Record<string, string | number>;
}

/** Health of a data stream as the user sees it. Never show a price without one of these. */
export type FeedState =
  | 'live' // ticks arriving normally
  | 'delayed' // connected but last tick is older than the expected cadence
  | 'stale' // connected but nothing for a long time during an open market
  | 'closed' // market closed (expected silence)
  | 'connecting'
  | 'offline' // connection lost, retrying
  | 'simulated' // synthetic demo data — never real prices
  | 'login'; // needs user login / unlock (Indian feed)

export interface FeedStatus {
  state: FeedState;
  /** human readable detail, e.g. "Binance · 42 ms" */
  detail: string;
  /** local receive time of the last tick (UNIX ms), 0 if none */
  lastTickAt: number;
  /** estimated exchange→browser latency in ms if measurable */
  latencyMs?: number;
  /** price integrity warning from cross-check, if any */
  warning?: string;
}

export type Unsubscribe = () => void;

export interface HistoryRequest {
  /** return candles with t < before (UNIX s); omit for "latest" */
  before?: number;
  /** max candles wanted (providers may return fewer) */
  limit: number;
}

export interface BarUpdate {
  candle: Candle;
  /** true when this update opened a NEW bar (previous bar is now final) */
  isNew: boolean;
  /**
   * true when `candle` was built from ticks seen since the subscription started (o/h/l/c/v cover ONLY those ticks).
   * The DataHub then merges it into history (keeps the historical open, widens high/low, adds volume)
   * and later reconciles against REST candles. Exchange kline feeds send complete bars (partial omitted/false).
   */
  partial?: boolean;
}

export interface MarketProvider {
  readonly id: ProviderId;
  /** true if live bars come straight from the exchange (kline stream); false if built from ticks locally */
  readonly exactBars: boolean;
  search(query: string, limit?: number): Promise<SymbolInfo[]>;
  resolve(id: string): Promise<SymbolInfo | null>;
  /** oldest→newest, strictly ascending t, no duplicates */
  history(sym: SymbolInfo, interval: Interval, req: HistoryRequest): Promise<Candle[]>;
  subscribeBars(sym: SymbolInfo, interval: Interval, cb: (u: BarUpdate) => void): Unsubscribe;
  subscribeQuote(sym: SymbolInfo, cb: (q: Quote) => void): Unsubscribe;
  subscribeTrades?(sym: SymbolInfo, cb: (t: Trade) => void): Unsubscribe;
  subscribeDepth?(sym: SymbolInfo, cb: (d: DepthSnapshot) => void): Unsubscribe;
  /** current feed health, updated by the provider; subscribe for changes */
  onStatus(cb: (s: FeedStatus) => void): Unsubscribe;
  status(): FeedStatus;
  /** optional independent price used to cross-check the stream (integrity monitor) */
  referencePrice?(sym: SymbolInfo): Promise<number | null>;
}
