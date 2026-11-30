// Wire protocol between the browser and the ZeroTerminal "feed hub" server (Indian markets).
// Crypto does NOT use the hub — browsers talk to exchange WebSockets directly.
// Symbol ids look like "NSE:RELIANCE", "NSE:NIFTY", "BSE:SENSEX".

export type HubMode = 'owner' | 'user' | 'none';
// owner = hub holds one broker session (env credentials) shared with unlocked visitors
// user  = each visitor connects their own Angel One account via Publisher Login
// none  = Indian live data not configured

export type HubFeedState = 'ready' | 'login_required' | 'unlock_required' | 'error' | 'not_configured';

// ---- "bring your own broker" (personal sessions) ----
export type BrokerId = 'angel' | 'upstox' | 'kotak' | 'groww';

/** One input of a broker's connect form. The server publishes the list, so the browser never hard-codes a broker. */
export interface FieldSpec {
  key: string;
  label: string;
  /** text = identifier (mobile, client code…); secret = password-style box; totp = authenticator code OR its secret key */
  kind: 'text' | 'secret' | 'totp';
  required: boolean;
  placeholder?: string;
  help: string;
  /** regular-expression source the value must match (checked in the browser and again on the server) */
  pattern?: string;
  maxLen?: number;
  /**
   * browser = never sent to the server (a TOTP secret is turned into a 6-digit code first);
   * server = sent to the hub over your connection and kept in the hub's memory only, never written to disk or logs.
   */
  stays: 'browser' | 'server';
  inputMode?: 'text' | 'numeric';
}

export interface BrokerInfo {
  id: BrokerId;
  name: string;
  tagline: string;
  fields: FieldSpec[];
  /** at least one of these field keys must be filled (Groww: authenticator code or API secret) */
  anyOf?: string[];
  /** where to find each value, in order */
  steps: string[];
  /** plain statement of price / plan requirement */
  cost: string;
  feed: 'stream' | 'polled';
  feedNote: string;
  /** how long one login lasts */
  loginLife: string;
  docsUrl: string;
  /** docs = written from the broker's published docs/SDK but never run against a live account here; none = not even that */
  verified: 'docs' | 'none';
  caveats: string[];
}

export interface ConnectRequest {
  broker: BrokerId;
  fields: Record<string, string>;
}

export interface ConnectedInfo {
  broker: BrokerId;
  name: string;
  /** short, secret-free description, e.g. "Upstox · analytics token" */
  label: string;
  /** UNIX ms when this login is known to end, if the broker says */
  expiresAt?: number;
  /** 'stream' = broker pushes every tick; 'polled' = prices are asked for every second or so (near-live) */
  feed?: 'stream' | 'polled';
  feedNote?: string;
}

export interface SessionInfo {
  mode: HubMode;
  feed: HubFeedState;
  /** shared-feed access code required (owner mode) */
  needsCode: boolean;
  /** URL to start Publisher Login (user mode) */
  loginUrl?: string;
  /** NSE regular session currently open (Mon–Fri 09:15–15:30 IST; holidays are NOT modelled) */
  marketOpen: boolean;
  serverTime: number;
  /** human-readable problem, if feed === 'error' */
  message?: string;
  /** true when the upstream is the built-in MOCK broker (dev/test). Never real prices; UI must label it SIMULATED. */
  mock?: boolean;
  /** visitors may connect their own broker account (POST /api/in/connect) */
  personalLogin?: boolean;
  /** true when using the free delayed fallback feed (Yahoo Finance) because no broker is connected */
  freeTier?: boolean;
  /** the broker this browser is connected to right now */
  connected?: ConnectedInfo;
}

export interface HubSymbol {
  /** "NSE:RELIANCE" */
  id: string;
  ticker: string;
  name: string;
  exchange: 'NSE' | 'BSE' | 'NFO' | 'MCX' | 'CDS';
  kind: 'stock' | 'index' | 'future' | 'forex';
  token: string;
  tickSize: number;
  lotSize?: number;
}

/** [t(sec), o, h, l, c, v] */
export type CandleRow = [number, number, number, number, number, number];

export interface CandlesResponse {
  sym: string;
  interval: string;
  candles: CandleRow[];
  /** true if the requested range could not be fully served (rate limit / API window) */
  partial?: boolean;
}

export interface QuoteResponse {
  sym: string;
  ltp: number;
  ts: number;
  prevClose?: number;
}

export interface OptionChainStrike {
  strike: number;
  ceOi: number;
  peOi: number;
  ceOiChg: number;
  peOiChg: number;
  ceLtp?: number;
  peLtp?: number;
  ceVol?: number;
  peVol?: number;
}

export interface OpenInterestSnapshot {
  sym: string;
  broker: BrokerId;
  expiry: string;
  expiries: string[];
  spot: number;
  totalCeOi: number;
  totalPeOi: number;
  totalOi: number;
  totalCeOiChg: number;
  totalPeOiChg: number;
  pcr: number;
  maxPain: number;
  updatedAt: number;
  strikes: OptionChainStrike[];
}

// ---- client -> server (WebSocket /ws) ----
export type ClientMsg =
  | { op: 'sub'; id: string; sym: string; mode: 'ltp' | 'quote' | 'depth' }
  | { op: 'unsub'; id: string }
  | { op: 'ping'; t: number };

// ---- server -> client ----
export type ServerMsg =
  | { type: 'hello'; session: SessionInfo }
  | {
      type: 'tick';
      sym: string;
      /** last traded price (rupees) */
      ltp: number;
      /** exchange timestamp, UNIX ms */
      ts: number;
      /** cumulative day volume (quote/snap modes) */
      vol?: number;
      lastQty?: number;
      o?: number;
      h?: number;
      l?: number;
      /** previous close */
      pc?: number;
      avg?: number;
    }
  | {
      type: 'depth';
      sym: string;
      ts: number;
      /** [price, qty, orders] best first */
      bids: [number, number, number][];
      asks: [number, number, number][];
    }
  | { type: 'status'; feed: 'connected' | 'reconnecting' | 'down' | 'market_closed'; detail?: string }
  | { type: 'error'; code: string; message: string; id?: string }
  | { type: 'pong'; t: number; serverTime: number };

export const HUB_WS_PATH = '/ws';
