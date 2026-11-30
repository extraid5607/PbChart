// Free-tier Indian market data adapter (Yahoo Finance public chart API).
// Used ONLY when the hub is in `none` mode with `FREE_INDIA_FEED` enabled and the visitor has not connected their own broker.
// Provides delayed/polled NSE & BSE stocks and indices; never claims to be exchange-tick LIVE.

import type { CandleRow, HubSymbol } from '../../shared/protocol';
import type { InstrumentRecord } from '../angel/instruments';
import type { HubConfig } from '../config';
import { TokenBucket } from '../util/bucket';
import { safeText, type Logger } from '../util/log';
import { BrokerError } from './errors';
import { GrowwPoller } from './growwPoll';
import { makeRecord, searchRecords, SEG } from './symbols';
import type { CandleBackend, SymbolMaster, UpstreamEvents, UpstreamLike } from './types';

const YAHOO_BASE = 'https://query1.finance.yahoo.com/v8/finance/chart';
const YAHOO_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

const INDEX_TO_YAHOO: Record<string, string> = {
  'NSE:NIFTY': '^NSEI',
  'NSE:BANKNIFTY': '^NSEBANK',
  'NSE:FINNIFTY': '^CNXFIN',
  'NSE:MIDCPNIFTY': '^NSEMDCP50',
  'NSE:INDIA_VIX': '^INDIAVIX',
  'BSE:SENSEX': '^BSESN',
  'BSE:BANKEX': '^BSEBANK',
};

/** Map a ZeroTerminal NSE/BSE instrument to a Yahoo Finance ticker, or null if unsupported (e.g. NFO/MCX). */
export function toYahooSymbol(rec: Pick<InstrumentRecord, 'id' | 'exchange' | 'kind' | 'ticker'>): string | null {
  const idx = INDEX_TO_YAHOO[rec.id];
  if (idx) return idx;
  if (rec.exchange === 'NSE' && rec.kind === 'stock') return `${rec.ticker}.NS`;
  if (rec.exchange === 'BSE' && rec.kind === 'stock') return `${rec.ticker}.BO`;
  return null;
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

// Popular NSE/BSE indices and stocks used as a fallback if Angel's master file has not loaded.
const FALLBACK_DEFS: Array<[HubSymbol['exchange'], HubSymbol['kind'], string, string, string]> = [
  ['NSE', 'index', 'NIFTY', 'Nifty 50', '99926000'],
  ['NSE', 'index', 'BANKNIFTY', 'Nifty Bank', '99926009'],
  ['NSE', 'index', 'FINNIFTY', 'Nifty Fin Service', '99926037'],
  ['NSE', 'index', 'MIDCPNIFTY', 'Nifty Midcap Select', '99926074'],
  ['NSE', 'index', 'INDIA_VIX', 'India VIX', '99926017'],
  ['BSE', 'index', 'SENSEX', 'S&P BSE SENSEX', '99919000'],
  ['BSE', 'index', 'BANKEX', 'S&P BSE BANKEX', '99919012'],
  ['NSE', 'stock', 'RELIANCE', 'Reliance Industries', '2885'],
  ['NSE', 'stock', 'TCS', 'Tata Consultancy Services', '11536'],
  ['NSE', 'stock', 'HDFCBANK', 'HDFC Bank', '1333'],
  ['NSE', 'stock', 'INFY', 'Infosys', '1594'],
  ['NSE', 'stock', 'ICICIBANK', 'ICICI Bank', '4963'],
  ['NSE', 'stock', 'SBIN', 'State Bank of India', '3045'],
  ['NSE', 'stock', 'BHARTIARTL', 'Bharti Airtel', '10604'],
  ['NSE', 'stock', 'ITC', 'ITC', '1660'],
  ['NSE', 'stock', 'LT', 'Larsen & Toubro', '11483'],
  ['NSE', 'stock', 'HINDUNILVR', 'Hindustan Unilever', '1394'],
  ['NSE', 'stock', 'KOTAKBANK', 'Kotak Mahindra Bank', '1922'],
  ['NSE', 'stock', 'AXISBANK', 'Axis Bank', '5900'],
  ['NSE', 'stock', 'TATAMOTORS', 'Tata Motors', '3456'],
  ['NSE', 'stock', 'MARUTI', 'Maruti Suzuki India', '10999'],
  ['NSE', 'stock', 'SUNPHARMA', 'Sun Pharmaceutical', '3351'],
  ['NSE', 'stock', 'WIPRO', 'Wipro', '3787'],
  ['NSE', 'stock', 'BAJFINANCE', 'Bajaj Finance', '317'],
  ['NSE', 'stock', 'TITAN', 'Titan Company', '3506'],
  ['NSE', 'stock', 'ADANIENT', 'Adani Enterprises', '25'],
  ['NSE', 'stock', 'ASIANPAINT', 'Asian Paints', '236'],
  ['NSE', 'stock', 'ULTRACEMCO', 'UltraTech Cement', '11532'],
  ['NSE', 'stock', 'NTPC', 'NTPC', '11630'],
  ['NSE', 'stock', 'POWERGRID', 'Power Grid Corp', '14977'],
  ['NSE', 'stock', 'ONGC', 'Oil & Natural Gas Corp', '2475'],
  ['NSE', 'stock', 'TATASTEEL', 'Tata Steel', '3499'],
  ['NSE', 'stock', 'JSWSTEEL', 'JSW Steel', '11723'],
  ['NSE', 'stock', 'HCLTECH', 'HCL Technologies', '7229'],
  ['NSE', 'stock', 'TECHM', 'Tech Mahindra', '13538'],
];

const FALLBACK_RECORDS: InstrumentRecord[] = [];
const FALLBACK_BY_ID = new Map<string, InstrumentRecord>();
for (const [exchange, kind, ticker, name, token] of FALLBACK_DEFS) {
  const exchangeType = exchange === 'BSE' ? SEG.BSE_CM : SEG.NSE_CM;
  const rec = makeRecord({ exchange, kind, ticker, name, token, tradingSymbol: kind === 'stock' && exchange === 'NSE' ? `${ticker}-EQ` : ticker, exchangeType });
  if (rec) {
    FALLBACK_RECORDS.push(rec);
    FALLBACK_BY_ID.set(rec.id, rec);
  }
}

/**
 * SymbolMaster for the free tier: uses the hub's InstrumentMaster when available, falls back to popular NSE/BSE symbols,
 * and allows resolving any `NSE:<TICKER>` or `BSE:<TICKER>` stock id dynamically.
 */
export class FreeSymbolMaster implements SymbolMaster {
  private readonly tokenToYahoo = new Map<string, string>();

  constructor(private readonly base: SymbolMaster) {
    for (const r of FALLBACK_RECORDS) {
      const y = toYahooSymbol(r);
      if (y) this.tokenToYahoo.set(`${r.exchangeType}|${r.token}`, y);
    }
  }

  resolve(id: string): InstrumentRecord | undefined {
    let rec = this.base.resolve(id) ?? FALLBACK_BY_ID.get(id);
    if (!rec) {
      const m = /^(NSE|BSE):([A-Z0-9._&-]{1,40})$/.exec(id);
      if (m) {
        const exchange = m[1] as 'NSE' | 'BSE';
        const ticker = m[2];
        const exchangeType = exchange === 'BSE' ? SEG.BSE_CM : SEG.NSE_CM;
        rec = makeRecord({ exchange, kind: 'stock', ticker, name: ticker, token: `Y_${exchange}_${ticker}`, tradingSymbol: ticker, exchangeType }) ?? undefined;
      }
    }
    if (rec) {
      const y = toYahooSymbol(rec);
      if (y) this.tokenToYahoo.set(`${rec.exchangeType}|${rec.token}`, y);
    }
    return rec;
  }

  search(q: string, limit = 20): HubSymbol[] {
    const primary = this.base.search(q, limit).filter((s) => s.exchange === 'NSE' || s.exchange === 'BSE');
    if (primary.length >= limit) return primary.slice(0, limit);
    const seen = new Set(primary.map((s) => s.id));
    const extra = searchRecords(FALLBACK_RECORDS, q, limit).filter((s) => !seen.has(s.id));
    return [...primary, ...extra].slice(0, limit);
  }

  yahooKeyOf(exchangeType: number, token: string): string | undefined {
    return this.tokenToYahoo.get(`${exchangeType}|${token}`);
  }
}

interface YahooChartPayload {
  chart?: {
    result?: Array<{
      meta?: {
        regularMarketPrice?: number;
        regularMarketTime?: number;
        chartPreviousClose?: number;
        previousClose?: number;
      };
      timestamp?: number[];
      indicators?: {
        quote?: Array<{
          open?: Array<number | null>;
          high?: Array<number | null>;
          low?: Array<number | null>;
          close?: Array<number | null>;
          volume?: Array<number | null>;
        }>;
      };
    }>;
    error?: { code?: string; description?: string } | null;
  };
}

export function parseYahooChart(payload: unknown): { rows: CandleRow[]; dropped: number; ltp?: number; marketTimeMs?: number; prevClose?: number } {
  const p = payload as YahooChartPayload | null;
  const res = p?.chart?.result?.[0];
  if (!res) return { rows: [], dropped: 0 };
  const ltp = typeof res.meta?.regularMarketPrice === 'number' && Number.isFinite(res.meta.regularMarketPrice) ? res.meta.regularMarketPrice : undefined;
  const marketTimeMs = typeof res.meta?.regularMarketTime === 'number' && Number.isFinite(res.meta.regularMarketTime) ? res.meta.regularMarketTime * 1000 : undefined;
  const pcRaw = res.meta?.chartPreviousClose ?? res.meta?.previousClose;
  const prevClose = typeof pcRaw === 'number' && Number.isFinite(pcRaw) && pcRaw > 0 ? pcRaw : undefined;

  const ts = res.timestamp ?? [];
  const q = res.indicators?.quote?.[0];
  if (!q || ts.length === 0) return { rows: [], dropped: 0, ltp, marketTimeMs, prevClose };

  const rows: CandleRow[] = [];
  let dropped = 0;
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i];
    const o = q.open?.[i];
    const h = q.high?.[i];
    const l = q.low?.[i];
    const c = q.close?.[i];
    const vRaw = q.volume?.[i];
    if (
      typeof t !== 'number' ||
      !Number.isFinite(t) ||
      typeof o !== 'number' ||
      typeof h !== 'number' ||
      typeof l !== 'number' ||
      typeof c !== 'number' ||
      !Number.isFinite(o) ||
      !Number.isFinite(h) ||
      !Number.isFinite(l) ||
      !Number.isFinite(c) ||
      o <= 0 ||
      h <= 0 ||
      l <= 0 ||
      c <= 0
    ) {
      dropped++;
      continue;
    }
    const v = typeof vRaw === 'number' && Number.isFinite(vRaw) && vRaw >= 0 ? vRaw : 0;
    rows.push([Math.floor(t), o, Math.max(h, o, c), Math.min(l, o, c), c, v]);
  }
  return { rows, dropped, ltp, marketTimeMs, prevClose };
}

export async function fetchYahooChart(fetchImpl: typeof fetch, ysym: string, params: Record<string, string>, timeoutMs = 15_000): Promise<YahooChartPayload> {
  const u = new URL(`${YAHOO_BASE}/${encodeURIComponent(ysym)}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(u.toString(), {
      headers: { 'User-Agent': YAHOO_UA, Accept: 'application/json' },
      signal: ac.signal,
    });
    if (res.status === 429) throw new BrokerError('Yahoo Finance rate limit reached.', 'rate');
    if (res.status >= 400 && res.status < 500) throw new BrokerError(`Yahoo Finance rejected request (${res.status})`, 'bad_request');
    if (!res.ok) throw new BrokerError(`Yahoo Finance returned HTTP ${res.status}`, 'network');
    const json = (await res.json()) as YahooChartPayload;
    if (json?.chart?.error) {
      throw new BrokerError(safeText(json.chart.error.description ?? json.chart.error.code ?? 'Yahoo chart error', 120), 'bad_request');
    }
    return json;
  } catch (e) {
    if (e instanceof BrokerError) throw e;
    throw new BrokerError(safeText(e, 120), 'network');
  } finally {
    clearTimeout(timer);
  }
}

export class YahooCandleBackend implements CandleBackend {
  readonly key = 'yahoo';
  readonly native = ['1m', '5m', '15m', '30m', '1h', '1d'] as const;
  private readonly bucket: TokenBucket;

  constructor(
    private readonly fetchImpl: typeof fetch,
    now: () => number = Date.now,
  ) {
    this.bucket = new TokenBucket(6, 12, now);
  }

  maxDays(base: string): number {
    return MAX_DAYS[base] ?? 55;
  }

  pace(): Promise<void> {
    return this.bucket.take();
  }

  async fetch(rec: InstrumentRecord, base: string, from: number, to: number): Promise<{ rows: CandleRow[]; dropped: number }> {
    const ysym = toYahooSymbol(rec);
    if (!ysym) throw new BrokerError('Futures and commodities require a connected broker.', 'bad_request');
    const yint = YAHOO_INTERVAL[base];
    if (!yint) throw new BrokerError(`Unsupported interval: ${base}`, 'bad_request');
    const maxSec = (MAX_DAYS[base] ?? 55) * 86_400;
    const clampedFrom = Math.min(to - 60, Math.max(from, to - maxSec));
    const payload = await fetchYahooChart(this.fetchImpl, ysym, {
      period1: String(clampedFrom),
      period2: String(to),
      interval: yint,
      includePrePost: 'false',
    });
    const { rows, dropped } = parseYahooChart(payload);
    return { rows, dropped };
  }

  authFailed(): void {
    /* free tier has no auth session */
  }
}

export async function fetchYahooQuote(fetchImpl: typeof fetch, ysym: string): Promise<{ ltp: number; prevClose?: number }> {
  const payload = await fetchYahooChart(fetchImpl, ysym, { interval: '1m', range: '1d' }, 10_000);
  const { ltp, prevClose } = parseYahooChart(payload);
  if (ltp === undefined || !(ltp > 0)) throw new BrokerError(`No price returned for ${ysym}`, 'network');
  return { ltp, prevClose };
}

export async function fetchYahooLtp(fetchImpl: typeof fetch, ysym: string): Promise<number> {
  return (await fetchYahooQuote(fetchImpl, ysym)).ltp;
}

export function makeYahooUpstream(
  cfg: HubConfig,
  log: Logger,
  fetchImpl: typeof fetch,
  master: FreeSymbolMaster,
  events: UpstreamEvents,
  now: () => number,
): UpstreamLike {
  // Poll slightly slower than a paid broker API (at least 3s) to be polite to Yahoo Finance.
  const freeCfg: HubConfig = { ...cfg, timing: { ...cfg.timing, pollMs: Math.max(3_000, cfg.timing.pollMs) } };
  return new GrowwPoller({
    cfg: freeCfg,
    log,
    events,
    now,
    keyOf: (exchangeType, token) => master.yahooKeyOf(exchangeType, token),
    fetchLtp: async (keys) => {
      const out = new Map<string, { ltp: number; close?: number }>();
      // Fetch up to 6 symbols concurrently so full watchlist + active chart stay snappy
      for (let i = 0; i < keys.length; i += 6) {
        const batch = keys.slice(i, i + 6);
        await Promise.all(
          batch.map(async (k) => {
            try {
              const q = await fetchYahooQuote(fetchImpl, k);
              out.set(k, { ltp: q.ltp, ...(q.prevClose ? { close: q.prevClose } : {}) });
            } catch {
              /* skip single symbol failure so others still update */
            }
          }),
        );
      }
      if (keys.length > 0 && out.size === 0) throw new BrokerError('Could not fetch free-tier prices.', 'network');
      return out;
    },
  });
}
