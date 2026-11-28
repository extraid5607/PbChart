// Shared helpers for every symbol master: record building with ZeroTerminal's canonical ids, index-name aliases, and the one
// search ranking used everywhere (so a search feels the same whichever broker is connected).

import type { HubSymbol } from '../../shared/protocol';
import type { InstrumentRecord } from '../angel/instruments';

export const SYM_ID_RE = /^[A-Z0-9_&-]{1,40}:[A-Za-z0-9._&-]{1,60}$/;

/** Canonical segment codes (the same numbers Angel's stream uses; other brokers just reuse them as a label). */
export const SEG = { NSE_CM: 1, NSE_FO: 2, BSE_CM: 3, BSE_FO: 4, MCX_FO: 5 } as const;

// Different brokers spell the main indices differently; ZeroTerminal ids always use the short market names.
const INDEX_ALIASES: Record<string, string> = {
  'NIFTY 50': 'NIFTY',
  NIFTY: 'NIFTY',
  NIFTY50: 'NIFTY',
  'NIFTY BANK': 'BANKNIFTY',
  'BANK NIFTY': 'BANKNIFTY',
  BANKNIFTY: 'BANKNIFTY',
  NIFTYBANK: 'BANKNIFTY',
  'NIFTY FIN SERVICE': 'FINNIFTY',
  'NIFTY FINANCIAL SERVICES': 'FINNIFTY',
  FINNIFTY: 'FINNIFTY',
  'NIFTY MID SELECT': 'MIDCPNIFTY',
  'NIFTY MIDCAP SELECT': 'MIDCPNIFTY',
  MIDCPNIFTY: 'MIDCPNIFTY',
  'NIFTY NEXT 50': 'NIFTYNXT50',
  NIFTYNXT50: 'NIFTYNXT50',
  'INDIA VIX': 'INDIA_VIX',
  INDIAVIX: 'INDIA_VIX',
  INDIA_VIX: 'INDIA_VIX',
  SENSEX: 'SENSEX',
  'S&P BSE SENSEX': 'SENSEX',
  'BSE SENSEX': 'SENSEX',
  BANKEX: 'BANKEX',
  'S&P BSE BANKEX': 'BANKEX',
};

/** "Nifty Bank" -> "BANKNIFTY"; unknown names become UPPER_CASE_WITH_UNDERSCORES. */
export function canonicalIndexTicker(name: string): string {
  const key = name.trim().replace(/\s+/g, ' ').toUpperCase();
  const alias = INDEX_ALIASES[key];
  if (alias) return alias;
  return key.replace(/[^A-Z0-9&_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
}

export interface RecordInput {
  exchange: HubSymbol['exchange'];
  kind: HubSymbol['kind'];
  ticker: string;
  name: string;
  /** the broker's own identifier for subscribing and for candle calls */
  token: string;
  tradingSymbol: string;
  exchangeType: number;
  tickSize?: number;
  lotSize?: number;
}

/** Build one record, or null if its id would not be a valid ZeroTerminal symbol id. */
export function makeRecord(i: RecordInput): InstrumentRecord | null {
  const ticker = i.ticker.trim();
  if (!ticker || !i.token) return null;
  const id = `${i.exchange}:${ticker}`;
  if (!SYM_ID_RE.test(id)) return null;
  const tick = i.tickSize !== undefined && Number.isFinite(i.tickSize) && i.tickSize > 0 ? i.tickSize : 0.05;
  const rec: InstrumentRecord = {
    id,
    ticker,
    name: i.name.trim() || ticker,
    exchange: i.exchange,
    kind: i.kind,
    token: i.token,
    tickSize: tick,
    exchangeType: i.exchangeType,
    tradingSymbol: i.tradingSymbol,
    tk: ticker.toUpperCase(),
    nm: (i.name.trim() || ticker).toUpperCase(),
  };
  if (i.lotSize !== undefined && i.lotSize > 0 && i.kind === 'future') rec.lotSize = Math.round(i.lotSize);
  return rec;
}

const KIND_ORDER: Record<string, number> = { index: 0, stock: 1, future: 2, forex: 3 };
const EXCH_ORDER: Record<string, number> = { NSE: 0, BSE: 1, NFO: 2, MCX: 3, CDS: 4 };

/** Strip a record to the public HubSymbol shape (what `/api/in/search` returns). */
export function toHubSymbol(r: InstrumentRecord): HubSymbol {
  const out: HubSymbol = { id: r.id, ticker: r.ticker, name: r.name, exchange: r.exchange, kind: r.kind, token: r.token, tickSize: r.tickSize };
  if (r.lotSize !== undefined) out.lotSize = r.lotSize;
  return out;
}

/** Case-insensitive search; rank: exact ticker > ticker prefix > name prefix > substring. `q` may be "NSE:REL" to filter by exchange. */
export function searchRecords(list: readonly InstrumentRecord[], q: string, limit = 20): HubSymbol[] {
  let query = q.trim().toUpperCase();
  if (!query || query.length > 64) return [];
  const lim = Math.min(50, Math.max(1, Math.floor(limit) || 20));
  let exch: string | undefined;
  const colon = query.indexOf(':');
  if (colon > 0) {
    exch = query.slice(0, colon);
    query = query.slice(colon + 1);
    if (!query) return [];
  }
  const scored: Array<{ r: InstrumentRecord; rank: number }> = [];
  for (const r of list) {
    if (exch && r.exchange !== exch) continue;
    let rank: number;
    if (r.tk === query) rank = 0;
    else if (r.tk.startsWith(query)) rank = 1;
    else if (r.nm.startsWith(query)) rank = 2;
    else if (r.tk.includes(query) || r.nm.includes(query)) rank = 3;
    else continue;
    scored.push({ r, rank });
  }
  scored.sort(
    (a, b) =>
      a.rank - b.rank ||
      (KIND_ORDER[a.r.kind] ?? 9) - (KIND_ORDER[b.r.kind] ?? 9) ||
      (EXCH_ORDER[a.r.exchange] ?? 9) - (EXCH_ORDER[b.r.exchange] ?? 9) ||
      a.r.tk.length - b.r.tk.length ||
      (a.r.tk < b.r.tk ? -1 : a.r.tk > b.r.tk ? 1 : 0),
  );
  return scored.slice(0, lim).map((s) => toHubSymbol(s.r));
}

/** A symbol master built from a finished list of records (what the Upstox / Kotak / Groww masters are). */
export class ListMaster {
  private readonly byId = new Map<string, InstrumentRecord>();
  readonly list: InstrumentRecord[] = [];

  constructor(records: Iterable<InstrumentRecord>) {
    for (const r of records) {
      if (this.byId.has(r.id)) continue; // first row wins on an id collision
      this.byId.set(r.id, r);
      this.list.push(r);
    }
  }

  get size(): number {
    return this.list.length;
  }

  resolve(id: string): InstrumentRecord | undefined {
    return this.byId.get(id);
  }

  search(q: string, limit = 20): HubSymbol[] {
    return searchRecords(this.list, q, limit);
  }
}

const byTokenCache = new WeakMap<ListMaster, Map<string, InstrumentRecord>>();

/** (exchangeType, token) → record, built once per master. How a stream frame is traced back to a symbol. */
export function recordByToken(master: ListMaster): Map<string, InstrumentRecord> {
  let m = byTokenCache.get(master);
  if (!m) {
    m = new Map();
    for (const r of master.list) {
      const k = `${r.exchangeType}|${r.token}`;
      if (!m.has(k)) m.set(k, r);
    }
    byTokenCache.set(master, m);
  }
  return m;
}
