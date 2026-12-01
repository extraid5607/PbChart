// TradingView real-time WebSocket quote stream & historical candle provider.
// Powers GIFT NIFTY (NSEIX:NIFTY1!), Spot Gold (TVC:GOLD), Spot Silver (TVC:SILVER),
// WTI Crude (NYMEX:CL1!), and Brent Crude (ICEEUR:BRN1!) with HTTP scanner fallback.

import WebSocket from 'ws';
import type { CandleRow } from '../../shared/protocol';

const TV_WS_URL = 'wss://data.tradingview.com/socket.io/websocket';
const TV_SCANNER_URL = 'https://scanner.tradingview.com/global/scan';
const TV_ORIGIN = 'https://www.tradingview.com';
const TV_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

export interface TvQuote {
  tvSym: string;
  ltp: number;
  prevClose?: number;
  ts: number;
  fetchedAt: number;
}

const TV_STREAM_SYMBOLS = [
  'NSEIX:NIFTY1!',
  'TVC:GOLD',
  'TVC:SILVER',
  'NYMEX:CL1!',
  'ICEEUR:BRN1!',
];

const tvQuotes = new Map<string, TvQuote>();
const tvRawState = new Map<
  string,
  { lp?: number; prevClose?: number; ch?: number }
>();

let tvWs: WebSocket | null = null;
let tvReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let lastScannerFetch = 0;
let scannerInflight: Promise<void> | null = null;

function formatTvMsg(m: string, p: unknown[]): string {
  const payload = JSON.stringify({ m, p });
  return `~m~${payload.length}~m~${payload}`;
}

/** Start (or return if already running) the persistent TradingView WebSocket quote stream. */
export function ensureTradingViewQuoteStream(): void {
  if (tvWs && (tvWs.readyState === WebSocket.OPEN || tvWs.readyState === WebSocket.CONNECTING)) {
    return;
  }

  try {
    const ws = new WebSocket(TV_WS_URL, {
      headers: {
        Origin: TV_ORIGIN,
        'User-Agent': TV_UA,
      },
    });
    tvWs = ws;

    ws.on('open', () => {
      const qs = 'qs_' + Math.random().toString(36).substring(2, 10);
      ws.send(formatTvMsg('set_auth_token', ['unauthorized_user_token']));
      ws.send(formatTvMsg('quote_create_session', [qs]));
      ws.send(formatTvMsg('quote_set_fields', [qs, 'lp', 'ch', 'chp', 'prev_close_price']));
      ws.send(formatTvMsg('quote_add_symbols', [qs, ...TV_STREAM_SYMBOLS]));
    });

    ws.on('message', (data) => {
      const str = data.toString();
      if (str.startsWith('~h~')) {
        try {
          ws.send('~h~' + str.slice(3));
        } catch {
          /* ignore */
        }
        return;
      }
      if (!str.includes('"qsd"')) return;

      const now = Date.now();
      const msgs = str.split(/~m~\d+~m~/).filter(Boolean);
      for (const m of msgs) {
        try {
          if (m.startsWith('~h~')) {
            ws.send(m);
            continue;
          }
          const j = JSON.parse(m) as {
            m?: string;
            p?: [string, { n?: string; s?: string; v?: { lp?: number; ch?: number; prev_close_price?: number } }];
          };
          if (j.m !== 'qsd' || !Array.isArray(j.p) || !j.p[1]) continue;
          const item = j.p[1];
          const tvSym = item.n;
          const v = item.v;
          if (!tvSym || !v || item.s === 'error') continue;

          const state = tvRawState.get(tvSym) ?? {};
          if (typeof v.lp === 'number' && Number.isFinite(v.lp) && v.lp > 0) state.lp = v.lp;
          if (typeof v.prev_close_price === 'number' && Number.isFinite(v.prev_close_price) && v.prev_close_price > 0) {
            state.prevClose = v.prev_close_price;
          }
          if (typeof v.ch === 'number' && Number.isFinite(v.ch)) state.ch = v.ch;
          tvRawState.set(tvSym, state);

          if (typeof state.lp === 'number' && state.lp > 0) {
            const prevClose =
              state.prevClose ??
              (typeof state.ch === 'number' ? Number((state.lp - state.ch).toFixed(4)) : tvQuotes.get(tvSym)?.prevClose);
            tvQuotes.set(tvSym, {
              tvSym,
              ltp: state.lp,
              ...(prevClose && prevClose > 0 ? { prevClose } : {}),
              ts: now,
              fetchedAt: now,
            });
          }
        } catch {
          /* ignore malformed frame */
        }
      }
    });

    const scheduleReconnect = () => {
      if (tvWs === ws) tvWs = null;
      if (tvReconnectTimer) return;
      tvReconnectTimer = setTimeout(() => {
        tvReconnectTimer = null;
        ensureTradingViewQuoteStream();
      }, 3_000);
      if (typeof tvReconnectTimer.unref === 'function') tvReconnectTimer.unref();
    };

    ws.on('error', scheduleReconnect);
    ws.on('close', scheduleReconnect);
  } catch {
    /* ignore */
  }
}

async function refreshTradingViewScanner(fetchImpl: typeof fetch): Promise<void> {
  const now = Date.now();
  if (now - lastScannerFetch < 2_000) return;
  if (scannerInflight) return scannerInflight;

  scannerInflight = (async () => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 3_500);
    try {
      const resp = await fetchImpl(TV_SCANNER_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': TV_UA,
        },
        body: JSON.stringify({
          symbols: { tickers: TV_STREAM_SYMBOLS },
          columns: ['close', 'change', 'change_abs'],
        }),
        signal: ac.signal,
      });
      if (!resp.ok) return;
      const json = (await resp.json()) as { data?: Array<{ s?: string; d?: number[] }> };
      if (!Array.isArray(json.data) || json.data.length === 0) return;
      const fetchedAt = Date.now();
      for (const item of json.data) {
        if (!item.s || !Array.isArray(item.d)) continue;
        const ltp = item.d[0];
        const chg = item.d[2];
        if (typeof ltp !== 'number' || !Number.isFinite(ltp) || ltp <= 0) continue;
        const prevClose = typeof chg === 'number' && Number.isFinite(chg) ? Number((ltp - chg).toFixed(4)) : undefined;
        tvQuotes.set(item.s, {
          tvSym: item.s,
          ltp,
          ...(prevClose && prevClose > 0 ? { prevClose } : {}),
          ts: fetchedAt,
          fetchedAt,
        });
      }
      lastScannerFetch = fetchedAt;
    } catch {
      /* optional fallback */
    } finally {
      clearTimeout(timer);
      scannerInflight = null;
    }
  })();

  return scannerInflight;
}

/** Get the freshest live quote for a TradingView symbol (WebSocket primary, HTTP scanner fallback). */
export async function fetchTradingViewLiveQuote(fetchImpl: typeof fetch, tvSym: string): Promise<TvQuote | null> {
  ensureTradingViewQuoteStream();
  const cached = tvQuotes.get(tvSym);
  if (cached && Date.now() - cached.fetchedAt < 10_000) {
    return cached;
  }
  await refreshTradingViewScanner(fetchImpl);
  return tvQuotes.get(tvSym) ?? null;
}

function mapIntervalToTv(base: string): string {
  switch (base) {
    case '1m':
      return '1';
    case '5m':
      return '5';
    case '15m':
      return '15';
    case '30m':
      return '30';
    case '1h':
      return '60';
    case '1d':
      return '1D';
    default:
      return '5';
  }
}

/** Fetch historical & intraday OHLCV bars from TradingView's WebSocket data feed. */
export async function fetchTradingViewCandles(
  tvSym: string,
  base: string,
  fromSec: number,
  toSec: number,
  barCount = 1000,
): Promise<CandleRow[]> {
  const tvInt = mapIntervalToTv(base);
  return new Promise((resolve) => {
    let resolved = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let ws: WebSocket | null = null;

    const finish = (rows: CandleRow[]) => {
      if (resolved) return;
      resolved = true;
      if (timer) clearTimeout(timer);
      try {
        if (ws && ws.readyState === WebSocket.OPEN) ws.close();
      } catch {
        /* ignore */
      }
      resolve(rows);
    };

    try {
      ws = new WebSocket(TV_WS_URL, {
        headers: {
          Origin: TV_ORIGIN,
          'User-Agent': TV_UA,
        },
      });
    } catch {
      return finish([]);
    }

    timer = setTimeout(() => finish([]), 5_000);

    ws.on('open', () => {
      if (!ws) return;
      const cs = 'cs_' + Math.random().toString(36).substring(2, 12);
      ws.send(formatTvMsg('set_auth_token', ['unauthorized_user_token']));
      ws.send(formatTvMsg('chart_create_session', [cs, '']));
      ws.send(formatTvMsg('resolve_symbol', [cs, 'sds_sym_1', `={"symbol":"${tvSym}","adjustment":"splits"}`]));
      ws.send(formatTvMsg('create_series', [cs, 'sds_1', 's1', 'sds_sym_1', tvInt, barCount, '']));
    });

    ws.on('message', (data) => {
      const str = data.toString();
      if (str.startsWith('~h~')) {
        try {
          ws?.send('~h~' + str.slice(3));
        } catch {
          /* ignore */
        }
        return;
      }
      if (!str.includes('timescale_update') && !str.includes('"du"')) return;
      const msgs = str.split(/~m~\d+~m~/).filter(Boolean);
      for (const m of msgs) {
        try {
          const j = JSON.parse(m) as {
            m?: string;
            p?: [unknown, { sds_1?: { s?: Array<{ v: [number, number, number, number, number, number?] }> } }];
          };
          const seriesData =
            (j.m === 'timescale_update' && j.p?.[1]?.sds_1?.s) || (j.m === 'du' && j.p?.[1]?.sds_1?.s);
          if (seriesData && seriesData.length > 0) {
            const rows: CandleRow[] = [];
            for (const row of seriesData) {
              const [t, o, h, l, c, v] = row.v;
              const sec = Math.floor(t);
              if (sec < fromSec || sec > toSec) continue;
              if (!Number.isFinite(c) || c <= 0) continue;
              rows.push([
                sec,
                o,
                Math.max(h, o, c),
                Math.min(l, o, c),
                c,
                v ?? 0,
              ]);
            }
            rows.sort((a, b) => a[0] - b[0]);
            return finish(rows);
          }
        } catch {
          /* ignore */
        }
      }
    });

    ws.on('error', () => finish([]));
    ws.on('close', () => finish([]));
  });
}
