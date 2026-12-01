// Live Forex & Precious Metals provider for the ZeroTerminal server.
// - Live quotes: Swissquote public institutional BBO feed (mid-price of bid/ask) for currency pairs, with Yahoo Finance fallback
//   for INR pairs and metals (Gold/Silver) or when Swissquote does not list a pair.
// - Historical & intraday candles (1m..1d, plus 3m/2h/4h/1w via CandleService): Yahoo Finance chart API.

import type { CandleRow, HubSymbol } from '../../shared/protocol';
import type { InstrumentRecord } from '../angel/instruments';
import { TokenBucket } from '../util/bucket';
import { safeText } from '../util/log';
import { BrokerError } from './errors';
import { makeRecord, searchRecords, SEG, toHubSymbol } from './symbols';
import type { CandleBackend } from './types';
import { fetchTradingViewCandles, fetchTradingViewLiveQuote } from './tradingview';
import { fetchYahooChart, parseYahooChart } from './yahoo';

const FX_TV_MAP: Record<string, string> = {
  XAUUSD: 'TVC:GOLD',
  XAGUSD: 'TVC:SILVER',
};

const SWISSQUOTE_BASE = 'https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument';

export interface ForexQuote {
  sym: string;
  ltp: number;
  ts: number;
  prevClose?: number;
  source: 'swissquote' | 'yahoo' | 'tradingview';
}

const FX_DEFS: Array<[string, string, number]> = [
  ['EURUSD', 'Euro / US Dollar', 0.00001],
  ['GBPUSD', 'British Pound / US Dollar', 0.00001],
  ['USDJPY', 'US Dollar / Japanese Yen', 0.001],
  ['USDCHF', 'US Dollar / Swiss Franc', 0.00001],
  ['AUDUSD', 'Australian Dollar / US Dollar', 0.00001],
  ['USDCAD', 'US Dollar / Canadian Dollar', 0.00001],
  ['NZDUSD', 'New Zealand Dollar / US Dollar', 0.00001],
  ['EURGBP', 'Euro / British Pound', 0.00001],
  ['EURJPY', 'Euro / Japanese Yen', 0.001],
  ['GBPJPY', 'British Pound / Japanese Yen', 0.001],
  ['EURCHF', 'Euro / Swiss Franc', 0.00001],
  ['AUDJPY', 'Australian Dollar / Japanese Yen', 0.001],
  ['EURAUD', 'Euro / Australian Dollar', 0.00001],
  ['CADJPY', 'Canadian Dollar / Japanese Yen', 0.001],
  ['USDINR', 'US Dollar / Indian Rupee', 0.001],
  ['EURINR', 'Euro / Indian Rupee', 0.001],
  ['GBPINR', 'British Pound / Indian Rupee', 0.001],
  ['JPYINR', 'Japanese Yen / Indian Rupee', 0.0001],
  ['XAUUSD', 'Gold / US Dollar', 0.01],
  ['XAGUSD', 'Silver / US Dollar', 0.001],
];

const FX_RECORDS: InstrumentRecord[] = [];
const FX_BY_ID = new Map<string, InstrumentRecord>();

for (const [ticker, name, tickSize] of FX_DEFS) {
  const rec = makeRecord({
    exchange: 'CDS',
    kind: 'forex',
    ticker,
    name,
    token: ticker,
    tradingSymbol: ticker,
    exchangeType: SEG.NSE_CM,
    tickSize,
  });
  if (rec) {
    // Public symbol ids for forex always use the FX: prefix.
    const fxRec: InstrumentRecord = { ...rec, id: `FX:${ticker}` };
    FX_RECORDS.push(fxRec);
    FX_BY_ID.set(fxRec.id, fxRec);
  }
}

export function resolveForex(id: string): InstrumentRecord | undefined {
  const upper = id.trim().toUpperCase();
  const hit = FX_BY_ID.get(upper);
  if (hit) return hit;
  const m = /^FX:([A-Z]{6})$/.exec(upper);
  if (!m) return undefined;
  const ticker = m[1];
  const tickSize = ticker.endsWith('JPY') || ticker.endsWith('INR') ? 0.001 : 0.00001;
  const rec = makeRecord({
    exchange: 'CDS',
    kind: 'forex',
    ticker,
    name: `${ticker.slice(0, 3)} / ${ticker.slice(3)}`,
    token: ticker,
    tradingSymbol: ticker,
    exchangeType: SEG.NSE_CM,
    tickSize,
  });
  return rec ? { ...rec, id: `FX:${ticker}` } : undefined;
}

export function searchForex(q: string, limit = 20): HubSymbol[] {
  const clean = q.trim().toUpperCase().replace(/^FX:/, '');
  const list = searchRecords(FX_RECORDS, clean, limit).map((s) => ({ ...s, exchange: 'CDS' as const }));
  if (list.length === 0 && /^[A-Z]{6}$/.test(clean)) {
    const dyn = resolveForex(`FX:${clean}`);
    if (dyn) return [toHubSymbol(dyn)];
  }
  return list;
}

export function toYahooForexSymbol(ticker: string): string {
  if (ticker === 'XAUUSD') return 'GC=F';
  if (ticker === 'XAGUSD') return 'SI=F';
  return `${ticker}=X`;
}

const YAHOO_INTERVAL: Record<string, string> = {
  '1m': '1m',
  '5m': '5m',
  '15m': '15m',
  '30m': '30m',
  '1h': '60m',
  '1d': '1d',
};

const MAX_DAYS: Record<string, number> = {
  '1m': 7,
  '5m': 55,
  '15m': 55,
  '30m': 55,
  '1h': 55,
  '1d': 3650,
};

export class ForexCandleBackend implements CandleBackend {
  readonly key = 'fx';
  readonly native = ['1m', '5m', '15m', '30m', '1h', '1d'] as const;
  private readonly bucket: TokenBucket;

  constructor(
    private readonly fetchImpl: typeof fetch,
    now: () => number = Date.now,
  ) {
    this.bucket = new TokenBucket(5, 10, now);
  }

  maxDays(base: string): number {
    return MAX_DAYS[base] ?? 55;
  }

  pace(): Promise<void> {
    return this.bucket.take();
  }

  async fetch(rec: InstrumentRecord, base: string, from: number, to: number): Promise<{ rows: CandleRow[]; dropped: number }> {
    const yint = YAHOO_INTERVAL[base];
    if (!yint) throw new BrokerError(`Unsupported interval: ${base}`, 'bad_request');
    const tvSym = FX_TV_MAP[rec.ticker];
    if (tvSym) {
      const rows = await fetchTradingViewCandles(tvSym, base, from, to);
      if (rows.length > 0) return { rows, dropped: 0 };
    }
    const ysym = toYahooForexSymbol(rec.ticker);
    const payload = await fetchYahooChart(this.fetchImpl, ysym, {
      period1: String(from),
      period2: String(to),
      interval: yint,
      includePrePost: 'false',
    });
    const { rows, dropped } = parseYahooChart(payload);
    return { rows, dropped };
  }

  authFailed(): void {
    /* public feed */
  }
}

interface SwissquoteEntry {
  ts?: number;
  spreadProfilePrices?: Array<{ spreadProfile?: string; bid?: number; ask?: number }>;
}

export function parseSwissquoteBbo(payload: unknown): { ltp: number; ts: number } | null {
  if (!Array.isArray(payload) || payload.length === 0) return null;
  for (const entry of payload as SwissquoteEntry[]) {
    const profiles = entry?.spreadProfilePrices;
    if (!Array.isArray(profiles) || profiles.length === 0) continue;
    const picked = profiles.find((p) => p.spreadProfile === 'elite') ?? profiles.find((p) => p.spreadProfile === 'prime') ?? profiles[0];
    if (typeof picked?.bid === 'number' && typeof picked?.ask === 'number' && picked.bid > 0 && picked.ask > 0) {
      const mid = (picked.bid + picked.ask) / 2;
      const ts = typeof entry.ts === 'number' && Number.isFinite(entry.ts) ? entry.ts : Date.now();
      return { ltp: Number(mid.toFixed(6)), ts };
    }
  }
  return null;
}

const SWISSQUOTE_SKIP = new Set(['XAUUSD', 'XAGUSD', 'USDINR', 'EURINR', 'GBPINR', 'JPYINR']);

export async function fetchSwissquoteQuote(fetchImpl: typeof fetch, ticker: string, timeoutMs = 6_000): Promise<{ ltp: number; ts: number } | null> {
  if (ticker.length !== 6 || SWISSQUOTE_SKIP.has(ticker)) return null;
  const base = ticker.slice(0, 3);
  const quote = ticker.slice(3, 6);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${SWISSQUOTE_BASE}/${base}/${quote}`, {
      headers: { Accept: 'application/json' },
      signal: ac.signal,
    });
    if (!res.ok) return null;
    const json = (await res.json()) as unknown;
    return parseSwissquoteBbo(json);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchForexLiveQuote(
  fetchImpl: typeof fetch,
  rec: InstrumentRecord,
  prevCloseCache: Map<string, { v: number; at: number }>,
  now: () => number,
): Promise<ForexQuote> {
  const tvSym = FX_TV_MAP[rec.ticker];
  if (tvSym) {
    const tvq = await fetchTradingViewLiveQuote(fetchImpl, tvSym);
    if (tvq && tvq.ltp > 0) {
      if (tvq.prevClose && tvq.prevClose > 0) {
        prevCloseCache.set(rec.id, { v: tvq.prevClose, at: now() });
      }
      return {
        sym: rec.id,
        ltp: tvq.ltp,
        ts: tvq.ts,
        ...(tvq.prevClose ? { prevClose: tvq.prevClose } : {}),
        source: 'tradingview',
      };
    }
  }

  const cachedPc = prevCloseCache.get(rec.id);
  let prevClose = cachedPc && now() - cachedPc.at < 300_000 ? cachedPc.v : undefined;

  const sq = await fetchSwissquoteQuote(fetchImpl, rec.ticker);
  if (sq) {
    // Lazily populate prevClose once every 5 min from Yahoo so % change displays in watchlist
    if (prevClose === undefined) {
      try {
        const y = await fetchYahooChart(fetchImpl, toYahooForexSymbol(rec.ticker), { interval: '1d', range: '5d' }, 5_000);
        const pc = (y.chart?.result?.[0]?.meta as { chartPreviousClose?: number } | undefined)?.chartPreviousClose;
        if (typeof pc === 'number' && pc > 0) {
          prevClose = pc;
          prevCloseCache.set(rec.id, { v: pc, at: now() });
        }
      } catch {
        /* optional */
      }
    }
    return { sym: rec.id, ltp: sq.ltp, ts: sq.ts, ...(prevClose ? { prevClose } : {}), source: 'swissquote' };
  }

  try {
    const payload = await fetchYahooChart(fetchImpl, toYahooForexSymbol(rec.ticker), { interval: '1m', range: '1d' }, 8_000);
    const { ltp, marketTimeMs } = parseYahooChart(payload);
    const pc = (payload.chart?.result?.[0]?.meta as { chartPreviousClose?: number } | undefined)?.chartPreviousClose;
    if (typeof pc === 'number' && pc > 0) {
      prevClose = pc;
      prevCloseCache.set(rec.id, { v: pc, at: now() });
    }
    if (ltp !== undefined && ltp > 0) {
      return { sym: rec.id, ltp, ts: marketTimeMs ?? now(), ...(prevClose ? { prevClose } : {}), source: 'yahoo' };
    }
  } catch (e) {
    throw new BrokerError(safeText(e, 120), 'network');
  }
  throw new BrokerError(`No quote available for ${rec.id}`, 'network');
}
