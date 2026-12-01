// US Stocks, US Indices, and World Market Stocks & Indices provider (backed by Yahoo Finance).
// Provides curated major global symbols + live Yahoo Finance search so any US or international ticker works.

import type { CandleRow } from '../../shared/protocol';
import type { InstrumentRecord } from '../angel/instruments';
import { TokenBucket } from '../util/bucket';
import { safeText } from '../util/log';
import { BrokerError } from './errors';
import { makeRecord, SEG } from './symbols';
import type { CandleBackend } from './types';
import { fetchTradingViewCandles, fetchTradingViewLiveQuote } from './tradingview';
import { fetchYahooChart, parseYahooChart } from './yahoo';

const WORLD_TV_MAP: Record<string, string> = {
  'WORLD:GIFT_NIFTY': 'NSEIX:NIFTY1!',
  'WORLD:CL_FUT': 'NYMEX:CL1!',
  'WORLD:BZ_FUT': 'ICEEUR:BRN1!',
};

const YAHOO_SEARCH_URL = 'https://query1.finance.yahoo.com/v1/finance/search';
const YAHOO_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

export interface WorldSymbolMeta {
  id: string;
  ticker: string;
  name: string;
  market: 'US' | 'WORLD';
  exchangeLabel: string;
  kind: 'stock' | 'index' | 'future';
  currency: string;
  tz: string;
  tickSize: number;
  yahooSym: string;
}

export interface WorldQuote {
  sym: string;
  ltp: number;
  ts: number;
  prevClose?: number;
  source: 'yahoo' | 'tradingview';
}

const US_EXCHANGES = new Set([
  'NMS', 'NGM', 'NCM', 'NAS', 'NYQ', 'ASE', 'PCX', 'BTS', 'NIM', 'DJI', 'SNP', 'CBO', 'NYB', 'NYS',
  'CME', 'CBT', 'NYM', 'CMX',
]);

const CURATED_DEFS: WorldSymbolMeta[] = [
  // ---- India Offshore / GIFT City ----
  { id: 'WORLD:GIFT_NIFTY', ticker: 'GIFT_NIFTY', name: 'GIFT Nifty 50 Futures (NSE IX)', market: 'WORLD', exchangeLabel: 'NSEIX', kind: 'future', currency: 'USD', tz: 'Asia/Kolkata', tickSize: 0.5, yahooSym: 'NSEIX:NIFTY1!' },

  // ---- US Futures (Index & Treasury) ----
  { id: 'US:ES_FUT', ticker: 'ES_FUT', name: 'S&P 500 E-Mini Futures (ES)', market: 'US', exchangeLabel: 'CME', kind: 'future', currency: 'USD', tz: 'America/New_York', tickSize: 0.25, yahooSym: 'ES=F' },
  { id: 'US:NQ_FUT', ticker: 'NQ_FUT', name: 'Nasdaq 100 E-Mini Futures (NQ)', market: 'US', exchangeLabel: 'CME', kind: 'future', currency: 'USD', tz: 'America/New_York', tickSize: 0.25, yahooSym: 'NQ=F' },
  { id: 'US:YM_FUT', ticker: 'YM_FUT', name: 'Dow Jones Mini Futures (YM / US30)', market: 'US', exchangeLabel: 'CBOT', kind: 'future', currency: 'USD', tz: 'America/New_York', tickSize: 1, yahooSym: 'YM=F' },
  { id: 'US:RTY_FUT', ticker: 'RTY_FUT', name: 'Russell 2000 E-Mini Futures (RTY)', market: 'US', exchangeLabel: 'CME', kind: 'future', currency: 'USD', tz: 'America/New_York', tickSize: 0.1, yahooSym: 'RTY=F' },
  { id: 'US:ZN_FUT', ticker: 'ZN_FUT', name: 'US 10-Year T-Note Futures (ZN)', market: 'US', exchangeLabel: 'CBOT', kind: 'future', currency: 'USD', tz: 'America/New_York', tickSize: 0.015625, yahooSym: 'ZN=F' },
  { id: 'US:ZB_FUT', ticker: 'ZB_FUT', name: 'US 30-Year T-Bond Futures (ZB)', market: 'US', exchangeLabel: 'CBOT', kind: 'future', currency: 'USD', tz: 'America/New_York', tickSize: 0.03125, yahooSym: 'ZB=F' },

  // ---- Commodity Futures (Metals & Energy) ----
  { id: 'WORLD:GOLD_FUT', ticker: 'GOLD_FUT', name: 'Gold Futures (COMEX / GC)', market: 'WORLD', exchangeLabel: 'COMEX', kind: 'future', currency: 'USD', tz: 'America/New_York', tickSize: 0.1, yahooSym: 'GC=F' },
  { id: 'WORLD:SILVER_FUT', ticker: 'SILVER_FUT', name: 'Silver Futures (COMEX / SI)', market: 'WORLD', exchangeLabel: 'COMEX', kind: 'future', currency: 'USD', tz: 'America/New_York', tickSize: 0.005, yahooSym: 'SI=F' },
  { id: 'WORLD:HG_FUT', ticker: 'HG_FUT', name: 'Copper Futures (COMEX / HG)', market: 'WORLD', exchangeLabel: 'COMEX', kind: 'future', currency: 'USD', tz: 'America/New_York', tickSize: 0.0005, yahooSym: 'HG=F' },
  { id: 'WORLD:CL_FUT', ticker: 'CL_FUT', name: 'Crude Oil WTI Futures (CL)', market: 'WORLD', exchangeLabel: 'NYMEX', kind: 'future', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: 'CL=F' },
  { id: 'WORLD:BZ_FUT', ticker: 'BZ_FUT', name: 'Brent Crude Oil Futures (BZ)', market: 'WORLD', exchangeLabel: 'ICE', kind: 'future', currency: 'USD', tz: 'Europe/London', tickSize: 0.01, yahooSym: 'BZ=F' },
  { id: 'WORLD:NG_FUT', ticker: 'NG_FUT', name: 'Natural Gas Futures (NG)', market: 'WORLD', exchangeLabel: 'NYMEX', kind: 'future', currency: 'USD', tz: 'America/New_York', tickSize: 0.001, yahooSym: 'NG=F' },

  // ---- US Indices ----
  { id: 'US:SPX', ticker: 'SPX', name: 'S&P 500 Index', market: 'US', exchangeLabel: 'SPX', kind: 'index', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: '^GSPC' },
  { id: 'US:NDX', ticker: 'NDX', name: 'Nasdaq 100 Index', market: 'US', exchangeLabel: 'NASDAQ', kind: 'index', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: '^NDX' },
  { id: 'US:IXIC', ticker: 'IXIC', name: 'Nasdaq Composite', market: 'US', exchangeLabel: 'NASDAQ', kind: 'index', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: '^IXIC' },
  { id: 'US:DJI', ticker: 'DJI', name: 'Dow Jones Industrial Average', market: 'US', exchangeLabel: 'DOW', kind: 'index', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: '^DJI' },
  { id: 'US:RUT', ticker: 'RUT', name: 'Russell 2000 Index', market: 'US', exchangeLabel: 'RUSSELL', kind: 'index', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: '^RUT' },
  { id: 'US:VIX', ticker: 'VIX', name: 'CBOE Volatility Index', market: 'US', exchangeLabel: 'CBOE', kind: 'index', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: '^VIX' },
  { id: 'US:DXY', ticker: 'DXY', name: 'US Dollar Index', market: 'US', exchangeLabel: 'ICE', kind: 'index', currency: 'USD', tz: 'America/New_York', tickSize: 0.001, yahooSym: 'DX-Y.NYB' },

  // ---- US Stocks & ETFs ----
  { id: 'US:AAPL', ticker: 'AAPL', name: 'Apple Inc.', market: 'US', exchangeLabel: 'NASDAQ', kind: 'stock', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: 'AAPL' },
  { id: 'US:MSFT', ticker: 'MSFT', name: 'Microsoft Corporation', market: 'US', exchangeLabel: 'NASDAQ', kind: 'stock', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: 'MSFT' },
  { id: 'US:NVDA', ticker: 'NVDA', name: 'NVIDIA Corporation', market: 'US', exchangeLabel: 'NASDAQ', kind: 'stock', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: 'NVDA' },
  { id: 'US:AMZN', ticker: 'AMZN', name: 'Amazon.com, Inc.', market: 'US', exchangeLabel: 'NASDAQ', kind: 'stock', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: 'AMZN' },
  { id: 'US:GOOGL', ticker: 'GOOGL', name: 'Alphabet Inc.', market: 'US', exchangeLabel: 'NASDAQ', kind: 'stock', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: 'GOOGL' },
  { id: 'US:META', ticker: 'META', name: 'Meta Platforms, Inc.', market: 'US', exchangeLabel: 'NASDAQ', kind: 'stock', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: 'META' },
  { id: 'US:TSLA', ticker: 'TSLA', name: 'Tesla, Inc.', market: 'US', exchangeLabel: 'NASDAQ', kind: 'stock', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: 'TSLA' },
  { id: 'US:BRK-B', ticker: 'BRK-B', name: 'Berkshire Hathaway Inc.', market: 'US', exchangeLabel: 'NYSE', kind: 'stock', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: 'BRK-B' },
  { id: 'US:AVGO', ticker: 'AVGO', name: 'Broadcom Inc.', market: 'US', exchangeLabel: 'NASDAQ', kind: 'stock', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: 'AVGO' },
  { id: 'US:AMD', ticker: 'AMD', name: 'Advanced Micro Devices', market: 'US', exchangeLabel: 'NASDAQ', kind: 'stock', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: 'AMD' },
  { id: 'US:NFLX', ticker: 'NFLX', name: 'Netflix, Inc.', market: 'US', exchangeLabel: 'NASDAQ', kind: 'stock', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: 'NFLX' },
  { id: 'US:JPM', ticker: 'JPM', name: 'JPMorgan Chase & Co.', market: 'US', exchangeLabel: 'NYSE', kind: 'stock', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: 'JPM' },
  { id: 'US:V', ticker: 'V', name: 'Visa Inc.', market: 'US', exchangeLabel: 'NYSE', kind: 'stock', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: 'V' },
  { id: 'US:WMT', ticker: 'WMT', name: 'Walmart Inc.', market: 'US', exchangeLabel: 'NYSE', kind: 'stock', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: 'WMT' },
  { id: 'US:SPY', ticker: 'SPY', name: 'SPDR S&P 500 ETF Trust', market: 'US', exchangeLabel: 'NYSE', kind: 'stock', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: 'SPY' },
  { id: 'US:QQQ', ticker: 'QQQ', name: 'Invesco QQQ Trust', market: 'US', exchangeLabel: 'NASDAQ', kind: 'stock', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: 'QQQ' },
  { id: 'US:INDY', ticker: 'INDY', name: 'iShares India 50 ETF (Nifty 50 US)', market: 'US', exchangeLabel: 'NASDAQ', kind: 'stock', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: 'INDY' },
  { id: 'US:INDA', ticker: 'INDA', name: 'iShares MSCI India ETF', market: 'US', exchangeLabel: 'BATS', kind: 'stock', currency: 'USD', tz: 'America/New_York', tickSize: 0.01, yahooSym: 'INDA' },

  // ---- World Indices ----
  { id: 'WORLD:FTSE', ticker: 'FTSE', name: 'FTSE 100 Index (UK)', market: 'WORLD', exchangeLabel: 'LSE', kind: 'index', currency: 'GBP', tz: 'Europe/London', tickSize: 0.01, yahooSym: '^FTSE' },
  { id: 'WORLD:DAX', ticker: 'DAX', name: 'DAX Performance Index (Germany)', market: 'WORLD', exchangeLabel: 'XETRA', kind: 'index', currency: 'EUR', tz: 'Europe/Berlin', tickSize: 0.01, yahooSym: '^GDAXI' },
  { id: 'WORLD:CAC', ticker: 'CAC', name: 'CAC 40 Index (France)', market: 'WORLD', exchangeLabel: 'EURONEXT', kind: 'index', currency: 'EUR', tz: 'Europe/Paris', tickSize: 0.01, yahooSym: '^FCHI' },
  { id: 'WORLD:STOXX50E', ticker: 'STOXX50E', name: 'EURO STOXX 50 Index', market: 'WORLD', exchangeLabel: 'STOXX', kind: 'index', currency: 'EUR', tz: 'Europe/Berlin', tickSize: 0.01, yahooSym: '^STOXX50E' },
  { id: 'WORLD:N225', ticker: 'N225', name: 'Nikkei 225 (Japan)', market: 'WORLD', exchangeLabel: 'TSE', kind: 'index', currency: 'JPY', tz: 'Asia/Tokyo', tickSize: 0.01, yahooSym: '^N225' },
  { id: 'WORLD:HSI', ticker: 'HSI', name: 'Hang Seng Index (Hong Kong)', market: 'WORLD', exchangeLabel: 'HKEX', kind: 'index', currency: 'HKD', tz: 'Asia/Hong_Kong', tickSize: 0.01, yahooSym: '^HSI' },
  { id: 'WORLD:000001.SS', ticker: '000001.SS', name: 'SSE Composite Index (China)', market: 'WORLD', exchangeLabel: 'SSE', kind: 'index', currency: 'CNY', tz: 'Asia/Shanghai', tickSize: 0.01, yahooSym: '000001.SS' },
  { id: 'WORLD:KOSPI', ticker: 'KOSPI', name: 'KOSPI Composite Index (Korea)', market: 'WORLD', exchangeLabel: 'KRX', kind: 'index', currency: 'KRW', tz: 'Asia/Seoul', tickSize: 0.01, yahooSym: '^KS11' },
  { id: 'WORLD:TWII', ticker: 'TWII', name: 'Taiwan Weighted Index', market: 'WORLD', exchangeLabel: 'TWSE', kind: 'index', currency: 'TWD', tz: 'Asia/Taipei', tickSize: 0.01, yahooSym: '^TWII' },
  { id: 'WORLD:ASX200', ticker: 'ASX200', name: 'S&P/ASX 200 (Australia)', market: 'WORLD', exchangeLabel: 'ASX', kind: 'index', currency: 'AUD', tz: 'Australia/Sydney', tickSize: 0.01, yahooSym: '^AXJO' },
  { id: 'WORLD:TSX', ticker: 'TSX', name: 'S&P/TSX Composite (Canada)', market: 'WORLD', exchangeLabel: 'TSX', kind: 'index', currency: 'CAD', tz: 'America/Toronto', tickSize: 0.01, yahooSym: '^GSPTSE' },
  { id: 'WORLD:BVSP', ticker: 'BVSP', name: 'IBOVESPA (Brazil)', market: 'WORLD', exchangeLabel: 'B3', kind: 'index', currency: 'BRL', tz: 'America/Sao_Paulo', tickSize: 1, yahooSym: '^BVSP' },

  // ---- Major World Stocks ----
  { id: 'WORLD:ASML.AS', ticker: 'ASML.AS', name: 'ASML Holding N.V. (Europe)', market: 'WORLD', exchangeLabel: 'AMS', kind: 'stock', currency: 'EUR', tz: 'Europe/Amsterdam', tickSize: 0.01, yahooSym: 'ASML.AS' },
  { id: 'WORLD:SAP.DE', ticker: 'SAP.DE', name: 'SAP SE (Germany)', market: 'WORLD', exchangeLabel: 'XETRA', kind: 'stock', currency: 'EUR', tz: 'Europe/Berlin', tickSize: 0.01, yahooSym: 'SAP.DE' },
  { id: 'WORLD:MC.PA', ticker: 'MC.PA', name: 'LVMH Moet Hennessy (France)', market: 'WORLD', exchangeLabel: 'PAR', kind: 'stock', currency: 'EUR', tz: 'Europe/Paris', tickSize: 0.01, yahooSym: 'MC.PA' },
  { id: 'WORLD:AZN.L', ticker: 'AZN.L', name: 'AstraZeneca PLC (UK)', market: 'WORLD', exchangeLabel: 'LSE', kind: 'stock', currency: 'GBP', tz: 'Europe/London', tickSize: 0.01, yahooSym: 'AZN.L' },
  { id: 'WORLD:SHEL.L', ticker: 'SHEL.L', name: 'Shell plc (UK)', market: 'WORLD', exchangeLabel: 'LSE', kind: 'stock', currency: 'GBP', tz: 'Europe/London', tickSize: 0.01, yahooSym: 'SHEL.L' },
  { id: 'WORLD:NESN.SW', ticker: 'NESN.SW', name: 'Nestle S.A. (Switzerland)', market: 'WORLD', exchangeLabel: 'SWX', kind: 'stock', currency: 'CHF', tz: 'Europe/Zurich', tickSize: 0.01, yahooSym: 'NESN.SW' },
  { id: 'WORLD:7203.T', ticker: '7203.T', name: 'Toyota Motor Corp (Japan)', market: 'WORLD', exchangeLabel: 'TSE', kind: 'stock', currency: 'JPY', tz: 'Asia/Tokyo', tickSize: 0.1, yahooSym: '7203.T' },
  { id: 'WORLD:6758.T', ticker: '6758.T', name: 'Sony Group Corp (Japan)', market: 'WORLD', exchangeLabel: 'TSE', kind: 'stock', currency: 'JPY', tz: 'Asia/Tokyo', tickSize: 0.1, yahooSym: '6758.T' },
  { id: 'WORLD:005930.KS', ticker: '005930.KS', name: 'Samsung Electronics (Korea)', market: 'WORLD', exchangeLabel: 'KRX', kind: 'stock', currency: 'KRW', tz: 'Asia/Seoul', tickSize: 1, yahooSym: '005930.KS' },
  { id: 'WORLD:2330.TW', ticker: '2330.TW', name: 'TSMC (Taiwan)', market: 'WORLD', exchangeLabel: 'TWSE', kind: 'stock', currency: 'TWD', tz: 'Asia/Taipei', tickSize: 0.5, yahooSym: '2330.TW' },
  { id: 'WORLD:9988.HK', ticker: '9988.HK', name: 'Alibaba Group (Hong Kong)', market: 'WORLD', exchangeLabel: 'HKEX', kind: 'stock', currency: 'HKD', tz: 'Asia/Hong_Kong', tickSize: 0.05, yahooSym: '9988.HK' },
  { id: 'WORLD:0700.HK', ticker: '0700.HK', name: 'Tencent Holdings (Hong Kong)', market: 'WORLD', exchangeLabel: 'HKEX', kind: 'stock', currency: 'HKD', tz: 'Asia/Hong_Kong', tickSize: 0.1, yahooSym: '0700.HK' },
];

const WORLD_BY_ID = new Map<string, WorldSymbolMeta>();
const WORLD_BY_YAHOO = new Map<string, WorldSymbolMeta>();
for (const m of CURATED_DEFS) {
  WORLD_BY_ID.set(m.id.toUpperCase(), m);
  WORLD_BY_YAHOO.set(m.yahooSym.toUpperCase(), m);
}

const DYNAMIC_WORLD = new Map<string, WorldSymbolMeta>();

function registerMeta(meta: WorldSymbolMeta): void {
  const key = meta.id.toUpperCase();
  if (!WORLD_BY_ID.has(key)) {
    DYNAMIC_WORLD.set(key, meta);
    if (DYNAMIC_WORLD.size > 1000) {
      const oldest = DYNAMIC_WORLD.keys().next().value;
      if (oldest) DYNAMIC_WORLD.delete(oldest);
    }
  }
}

export function getWorldMeta(id: string): WorldSymbolMeta | undefined {
  const upper = id.trim().toUpperCase();
  const hit = WORLD_BY_ID.get(upper) ?? DYNAMIC_WORLD.get(upper);
  if (hit) return hit;

  const m = /^(US|WORLD):([A-Za-z0-9._&-]{1,40})$/.exec(upper);
  if (!m) return undefined;
  const market = m[1] as 'US' | 'WORLD';
  const ticker = m[2];
  return {
    id: `${market}:${ticker}`,
    ticker,
    name: ticker,
    market,
    exchangeLabel: market,
    kind: 'stock',
    currency: market === 'US' ? 'USD' : 'USD',
    tz: market === 'US' ? 'America/New_York' : 'UTC',
    tickSize: 0.01,
    yahooSym: ticker,
  };
}

export function worldMetaToRecord(meta: WorldSymbolMeta): InstrumentRecord | null {
  const rec = makeRecord({
    exchange: 'NSE',
    kind: meta.kind,
    ticker: meta.ticker,
    name: meta.name,
    token: meta.yahooSym,
    tradingSymbol: meta.yahooSym,
    exchangeType: SEG.NSE_CM,
    tickSize: meta.tickSize,
  });
  return rec ? { ...rec, id: meta.id } : null;
}

export function resolveWorldSync(id: string): { rec: InstrumentRecord; meta: WorldSymbolMeta } | null {
  const meta = getWorldMeta(id);
  if (!meta) return null;
  const rec = worldMetaToRecord(meta);
  if (!rec) return null;
  return { rec, meta };
}

function scoreMatch(meta: WorldSymbolMeta, qUpper: string): number {
  const tk = meta.ticker.toUpperCase();
  const nm = meta.name.toUpperCase();
  const idU = meta.id.toUpperCase();
  const ex = meta.exchangeLabel.toUpperCase();
  const ys = meta.yahooSym.toUpperCase();
  if (tk === qUpper || idU === qUpper || ys === qUpper) return 5;
  if (tk.startsWith(qUpper)) return 4;
  if (tk.includes(qUpper) || nm.startsWith(qUpper)) return 3;
  if (nm.includes(qUpper) || ex.includes(qUpper)) return 2;
  const words = qUpper.split(/\s+/).filter(Boolean);
  if (words.length > 1) {
    const hay = `${tk} ${nm} ${ex} ${ys} ${meta.kind.toUpperCase()}`;
    if (words.every((w) => hay.includes(w))) return 1;
  }
  return 0;
}

export function searchCuratedWorld(q: string, limit = 20): WorldSymbolMeta[] {
  const clean = q.trim().toUpperCase().replace(/^(US:|WORLD:)/, '');
  if (!clean) return CURATED_DEFS.slice(0, limit);
  const scored: Array<{ s: number; m: WorldSymbolMeta }> = [];
  const all = [...CURATED_DEFS, ...DYNAMIC_WORLD.values()];
  const seen = new Set<string>();
  for (const m of all) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    const s = scoreMatch(m, clean);
    if (s > 0) scored.push({ s, m });
  }
  scored.sort((a, b) => b.s - a.s || a.m.ticker.length - b.m.ticker.length);
  return scored.slice(0, limit).map((x) => x.m);
}

interface YahooSearchResponse {
  quotes?: Array<{
    symbol?: string;
    shortname?: string;
    longname?: string;
    quoteType?: string;
    exchange?: string;
    exchDisp?: string;
  }>;
}

const searchCache = new Map<string, { at: number; items: WorldSymbolMeta[] }>();

function mapYahooQuoteToMeta(row: NonNullable<YahooSearchResponse['quotes']>[number]): WorldSymbolMeta | null {
  const rawSym = typeof row.symbol === 'string' ? row.symbol.trim() : '';
  if (!rawSym) return null;
  const qt = (row.quoteType ?? '').toUpperCase();
  if (qt !== 'EQUITY' && qt !== 'ETF' && qt !== 'INDEX' && qt !== 'FUTURE') return null;

  // Avoid duplicates with Binance (crypto) & India (.NS/.BO) & FX (=X)
  const upperSym = rawSym.toUpperCase();
  if (upperSym.endsWith('.NS') || upperSym.endsWith('.BO') || upperSym.endsWith('=X')) return null;

  const curatedHit = WORLD_BY_YAHOO.get(upperSym);
  if (curatedHit) return curatedHit;

  const isIndex = qt === 'INDEX';
  const isFuture = qt === 'FUTURE';
  const cleanTicker = rawSym.replace(/^\^/, '').replace(/=F$/i, '_FUT').toUpperCase();
  if (!/^[A-Z0-9._&-]{1,36}$/.test(cleanTicker)) return null;

  const exch = (row.exchange ?? '').toUpperCase();
  const isUS = US_EXCHANGES.has(exch) || (!upperSym.includes('.') && !upperSym.startsWith('^'));
  const market: 'US' | 'WORLD' = isUS ? 'US' : 'WORLD';
  const id = `${market}:${cleanTicker}`;
  const name = (row.shortname || row.longname || cleanTicker).trim();
  const exchangeLabel = (row.exchDisp || row.exchange || market).toUpperCase().slice(0, 14);

  const meta: WorldSymbolMeta = {
    id,
    ticker: cleanTicker,
    name,
    market,
    exchangeLabel,
    kind: isFuture ? 'future' : isIndex ? 'index' : 'stock',
    currency: isUS ? 'USD' : 'USD',
    tz: isUS ? 'America/New_York' : 'UTC',
    tickSize: 0.01,
    yahooSym: rawSym,
  };
  registerMeta(meta);
  return meta;
}

export async function searchWorld(fetchImpl: typeof fetch, q: string, limit = 20): Promise<WorldSymbolMeta[]> {
  const clean = q.trim();
  const local = searchCuratedWorld(clean, limit);
  if (!clean) return local;

  const key = clean.toUpperCase();
  const cached = searchCache.get(key);
  let remote: WorldSymbolMeta[] = [];
  if (cached && Date.now() - cached.at < 60_000) {
    remote = cached.items;
  } else {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 5_000);
    try {
      const u = `${YAHOO_SEARCH_URL}?q=${encodeURIComponent(clean)}&quotesCount=20&newsCount=0&enableFuzzyQuery=true`;
      const res = await fetchImpl(u, {
        headers: { 'User-Agent': YAHOO_UA, Accept: 'application/json' },
        signal: ac.signal,
      });
      if (res.ok) {
        const json = (await res.json()) as YahooSearchResponse;
        for (const row of json.quotes ?? []) {
          const meta = mapYahooQuoteToMeta(row);
          if (meta) remote.push(meta);
        }
        searchCache.set(key, { at: Date.now(), items: remote });
        if (searchCache.size > 200) {
          const first = searchCache.keys().next().value;
          if (first) searchCache.delete(first);
        }
      }
    } catch {
      /* offline or throttled: fall back cleanly to local curated catalog */
    } finally {
      clearTimeout(timer);
    }
  }

  const out: WorldSymbolMeta[] = [];
  const seen = new Set<string>();
  for (const item of [...local, ...remote]) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

export async function resolveWorldLive(fetchImpl: typeof fetch, id: string): Promise<WorldSymbolMeta | null> {
  const upper = id.trim().toUpperCase();
  const known = WORLD_BY_ID.get(upper) ?? DYNAMIC_WORLD.get(upper);
  if (known) return known;

  const fallback = getWorldMeta(upper);
  if (!fallback) return null;

  // Enrich dynamic US:<TICKER> / WORLD:<TICKER> from Yahoo chart metadata once
  try {
    const payload = await fetchYahooChart(fetchImpl, fallback.yahooSym, { interval: '1d', range: '5d' }, 5_000);
    const metaRaw = payload.chart?.result?.[0]?.meta as
      | { currency?: string; exchangeTimezoneName?: string; fullExchangeName?: string; exchangeName?: string; shortName?: string; longName?: string; instrumentType?: string }
      | undefined;
    if (metaRaw) {
      const enriched: WorldSymbolMeta = {
        ...fallback,
        name: (metaRaw.shortName || metaRaw.longName || fallback.name).trim(),
        exchangeLabel: (metaRaw.exchangeName || fallback.exchangeLabel).toUpperCase().slice(0, 14),
        kind: metaRaw.instrumentType === 'FUTURE' ? 'future' : metaRaw.instrumentType === 'INDEX' ? 'index' : 'stock',
        currency: metaRaw.currency || fallback.currency,
        tz: metaRaw.exchangeTimezoneName || fallback.tz,
      };
      registerMeta(enriched);
      return enriched;
    }
  } catch {
    /* keep fallback metadata */
  }
  registerMeta(fallback);
  return fallback;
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

export class WorldCandleBackend implements CandleBackend {
  readonly key = 'world';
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
    const maxSec = (MAX_DAYS[base] ?? 55) * 86_400;
    const clampedFrom = Math.min(to - 60, Math.max(from, to - maxSec));

    const tvSym = WORLD_TV_MAP[rec.id];
    if (tvSym) {
      const rows = await fetchTradingViewCandles(tvSym, base, clampedFrom, to);
      if (rows.length > 0) return { rows, dropped: 0 };
      if (rec.id === 'WORLD:GIFT_NIFTY') return { rows: [], dropped: 0 };
    }

    const payload = await fetchYahooChart(this.fetchImpl, rec.token, {
      period1: String(clampedFrom),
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

export async function fetchWorldLiveQuote(
  fetchImpl: typeof fetch,
  rec: InstrumentRecord,
  prevCloseCache: Map<string, { v: number; at: number }>,
  now: () => number,
): Promise<WorldQuote> {
  const tvSym = WORLD_TV_MAP[rec.id];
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
    if (rec.id === 'WORLD:GIFT_NIFTY') {
      throw new BrokerError(`No TradingView quote available for ${rec.id}`, 'network');
    }
  }

  const cachedPc = prevCloseCache.get(rec.id);
  let prevClose = cachedPc && now() - cachedPc.at < 300_000 ? cachedPc.v : undefined;
  try {
    const payload = await fetchYahooChart(fetchImpl, rec.token, { interval: '1m', range: '1d' }, 8_000);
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
