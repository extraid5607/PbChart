// Mock Angel One broker for offline tests and UI development. It imitates ONLY what the hub uses:
//   POST loginByPassword (TOTP checked), GET getProfile, POST getCandleData (honours per-interval day limits),
//   POST getLtpData, the instrument-master JSON, and the "smart-stream" WebSocket (4 auth headers, text ping/pong,
//   subscribe/unsubscribe JSON, binary LTP/QUOTE/DEPTH frames built with the same encoders the parser is tested against).
// Every price it produces is SYNTHETIC. The hub labels this session SIMULATED (SessionInfo.mock) when ANGEL_MOCK=1.
//
// Prices are a deterministic function of (token, time) so candles fetched in different chunks line up and live ticks
// continue the historical series.

import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import type { RawScrip } from '../angel/instruments';
import { encodeDepthFrame, encodeLtpFrame, encodeQuoteFrame } from '../angel/frames';
import { DEFAULT_MAX_DAYS, NATIVE } from '../angel/limits';
import { verifyTotp } from '../totp';
import { DAY_SEC, NSE_CLOSE_MIN, NSE_OPEN_MIN, formatIstIso, istMidnight, istWeekdayMon0, parseIstTimestamp } from '../util/time';

export interface MockOptions {
  apiKey: string;
  clientCode: string;
  pin: string;
  totpSecret: string;
  maxDays?: Record<string, number>;
  host?: string;
  port?: number;
  /** milliseconds between synthetic ticks per subscribed token (default 200) */
  tickMs?: number;
  now?: () => number;
}

export interface MockBroker {
  port: number;
  baseUrl: string;
  wsUrl: string;
  masterUrl: string;
  stats: {
    logins: number;
    profileCalls: number;
    ltpCalls: number;
    candleCalls: { interval: string; from: number; to: number; spanDays: number }[];
    /** every subscribe/unsubscribe the broker saw, "sub|mode|exch|token" / "unsub|…" */
    subLog: string[];
    wsConnections: number;
    wsRejected: number;
  };
  /** invalidate every issued token (the next REST call gets an auth error, the next WS upgrade a 401) */
  revokeAll(): void;
  /** close every stream socket (simulates a network drop) */
  dropSockets(): void;
  /** make the next n candle calls fail */
  failNextCandles(n: number, kind: 'rate' | 'auth' | 'server'): void;
  /** currently active "mode|exch|token" subscriptions across sockets */
  activeSubs(): string[];
  /** price the broker would quote now */
  priceNow(token: string): number;
  close(): Promise<void>;
}

interface MockSymbol {
  token: string;
  symbol: string;
  name: string;
  seg: 'NSE' | 'BSE';
  index: boolean;
  base: number;
}

// token ids here are arbitrary mock values (NOT real Angel tokens)
export const MOCK_SYMBOLS: MockSymbol[] = [
  { token: '10001', symbol: 'RELIANCE-EQ', name: 'RELIANCE', seg: 'NSE', index: false, base: 1450 },
  { token: '10002', symbol: 'TCS-EQ', name: 'TCS', seg: 'NSE', index: false, base: 3300 },
  { token: '10003', symbol: 'INFY-EQ', name: 'INFY', seg: 'NSE', index: false, base: 1600 },
  { token: '10004', symbol: 'HDFCBANK-EQ', name: 'HDFCBANK', seg: 'NSE', index: false, base: 1750 },
  { token: '10005', symbol: 'SBIN-EQ', name: 'SBIN', seg: 'NSE', index: false, base: 820 },
  { token: '10006', symbol: 'ITC-EQ', name: 'ITC', seg: 'NSE', index: false, base: 410 },
  { token: '10007', symbol: 'ICICIBANK-EQ', name: 'ICICIBANK', seg: 'NSE', index: false, base: 1250 },
  { token: '10008', symbol: 'LT-EQ', name: 'LT', seg: 'NSE', index: false, base: 3600 },
  { token: '99926000', symbol: 'Nifty 50', name: 'NIFTY', seg: 'NSE', index: true, base: 24500 },
  { token: '99926009', symbol: 'Nifty Bank', name: 'BANKNIFTY', seg: 'NSE', index: true, base: 53000 },
  { token: '99919000', symbol: 'SENSEX', name: 'SENSEX', seg: 'BSE', index: true, base: 80500 },
];

function hash01(a: number, b: number): number {
  let h = (a ^ 0x9e3779b9) + Math.imul(b | 0, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

const tokenSeed = (token: string): number => [...token].reduce((a, c) => (a * 31 + c.charCodeAt(0)) | 0, 7);

/** deterministic synthetic price of a token at time t (UNIX seconds) */
export function mockPrice(sym: MockSymbol, tSec: number): number {
  const seed = tokenSeed(sym.token);
  const slow = Math.sin(tSec / (86400 * 4.1) + (seed % 97)) * 0.035;
  const mid = Math.sin(tSec / (3600 * 6.7) + (seed % 31)) * 0.006;
  const fast = (hash01(seed, Math.floor(tSec / 15)) - 0.5) * 0.0016;
  const p = sym.base * (1 + slow + mid + fast);
  const tick = sym.index ? 0.05 : 0.05;
  return Math.round(p / tick) * tick;
}

function candleFor(sym: MockSymbol, t: number, dt: number): [number, number, number, number, number] {
  const o = mockPrice(sym, t);
  const c = mockPrice(sym, t + dt - 1);
  let hi = Math.max(o, c);
  let lo = Math.min(o, c);
  // a few inner samples give wicks that are consistent with the tick stream
  for (let k = 1; k < 6; k++) {
    const p = mockPrice(sym, t + Math.floor((dt * k) / 6));
    hi = Math.max(hi, p);
    lo = Math.min(lo, p);
  }
  const v = Math.round(1000 + hash01(tokenSeed(sym.token), t) * 9000);
  return [o, hi, lo, c, v];
}

export async function startMockBroker(opt: MockOptions): Promise<MockBroker> {
  const now = opt.now ?? Date.now;
  const maxDays = { ...DEFAULT_MAX_DAYS, ...(opt.maxDays ?? {}) };
  const tickMs = opt.tickMs ?? 200;
  const valid = new Set<string>(); // jwt, feed tokens
  const bySymToken = new Map(MOCK_SYMBOLS.map((s) => [s.token, s]));
  const stats: MockBroker['stats'] = { logins: 0, profileCalls: 0, ltpCalls: 0, candleCalls: [], subLog: [], wsConnections: 0, wsRejected: 0 };
  let failN = 0;
  let failKind: 'rate' | 'auth' | 'server' = 'rate';

  const master: RawScrip[] = MOCK_SYMBOLS.map((s) => ({
    token: s.token,
    symbol: s.symbol,
    name: s.name,
    expiry: '',
    strike: '-1.000000',
    lotsize: '1',
    instrumenttype: s.index ? 'AMXIDX' : '',
    exch_seg: s.seg,
    tick_size: s.index ? '-1.000000' : '5.000000',
  }));

  const authed = (req: http.IncomingMessage): boolean => {
    const a = req.headers.authorization;
    const jwt = a?.startsWith('Bearer ') ? a.slice(7) : undefined;
    return !!jwt && valid.has(jwt) && req.headers['x-privatekey'] === opt.apiKey;
  };

  const readBody = (req: http.IncomingMessage): Promise<string> =>
    new Promise((resolve, reject) => {
      let s = '';
      req.on('data', (d: Buffer) => {
        s += d.toString('utf8');
        if (s.length > 20000) reject(new Error('too large'));
      });
      req.on('end', () => resolve(s));
      req.on('error', reject);
    });

  const send = (res: http.ServerResponse, code: number, body: unknown): void => {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(code, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' });
    res.end(text);
  };
  const err = (res: http.ServerResponse, code: number, message: string, errorcode: string): void => send(res, code, { status: false, message, errorcode, data: null });

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://x');
      try {
        if (req.method === 'GET' && url.pathname === '/OpenAPI_File/files/OpenAPIScripMaster.json') return send(res, 200, master);

        if (req.method === 'POST' && url.pathname === '/rest/auth/angelbroking/user/v1/loginByPassword') {
          const b = JSON.parse(await readBody(req)) as { clientcode?: string; password?: string; totp?: string };
          if (req.headers['x-privatekey'] !== opt.apiKey) return err(res, 401, 'Invalid API Key', 'AG8004');
          if (b.clientcode !== opt.clientCode || b.password !== opt.pin) return err(res, 200, 'Invalid Credentials', 'AB1007');
          if (!b.totp || !verifyTotp(opt.totpSecret, b.totp, now() / 1000, 1)) return err(res, 200, 'Invalid totp', 'AB1050');
          stats.logins++;
          const jwt = 'eyJ' + randomBytes(24).toString('base64url') + '.' + randomBytes(24).toString('base64url') + '.' + randomBytes(12).toString('base64url');
          const feed = randomBytes(16).toString('hex');
          valid.add(jwt);
          valid.add(feed);
          return send(res, 200, { status: true, message: 'SUCCESS', errorcode: '', data: { jwtToken: jwt, refreshToken: randomBytes(16).toString('hex'), feedToken: feed } });
        }

        if (req.method === 'GET' && url.pathname === '/rest/secure/angelbroking/user/v1/getProfile') {
          if (!authed(req)) return err(res, 401, 'Invalid Token', 'AG8001');
          stats.profileCalls++;
          return send(res, 200, { status: true, message: 'SUCCESS', errorcode: '', data: { clientcode: opt.clientCode, name: 'MOCK USER' } });
        }

        if (req.method === 'POST' && url.pathname === '/rest/secure/angelbroking/order/v1/getLtpData') {
          if (!authed(req)) return err(res, 401, 'Invalid Token', 'AG8001');
          stats.ltpCalls++;
          const b = JSON.parse(await readBody(req)) as { symboltoken?: string };
          const sym = bySymToken.get(String(b.symboltoken));
          if (!sym) return err(res, 200, 'Invalid symboltoken', 'AB1004');
          return send(res, 200, { status: true, message: 'SUCCESS', errorcode: '', data: { ltp: mockPrice(sym, now() / 1000) } });
        }

        if (req.method === 'POST' && url.pathname === '/rest/secure/angelbroking/historical/v1/getCandleData') {
          if (failN > 0) {
            failN--;
            if (failKind === 'rate') return send(res, 403, 'Access denied because of exceeding access rate');
            if (failKind === 'auth') return err(res, 401, 'Invalid Token', 'AG8001');
            return send(res, 502, 'bad gateway');
          }
          if (!authed(req)) return err(res, 401, 'Invalid Token', 'AG8001');
          const b = JSON.parse(await readBody(req)) as { symboltoken?: string; interval?: string; fromdate?: string; todate?: string };
          const sym = bySymToken.get(String(b.symboltoken));
          const nativeKey = Object.keys(NATIVE).find((k) => NATIVE[k].angel === b.interval);
          const from = parseIstTimestamp(b.fromdate);
          const to = parseIstTimestamp(b.todate);
          if (!sym || !nativeKey || !Number.isFinite(from) || !Number.isFinite(to) || to < from) return err(res, 200, 'Invalid request', 'AB1004');
          const spanDays = (to - from) / DAY_SEC;
          stats.candleCalls.push({ interval: nativeKey, from, to, spanDays });
          if (spanDays > maxDays[nativeKey]) return err(res, 200, `Request exceeds the maximum of ${maxDays[nativeKey]} days for this interval`, 'AB1004');
          const rows = buildCandles(sym, nativeKey, from, to, Math.floor(now() / 1000));
          return send(res, 200, { status: true, message: 'SUCCESS', errorcode: '', data: rows });
        }

        send(res, 404, { status: false, message: 'not found', errorcode: 'NF404' });
      } catch {
        send(res, 400, { status: false, message: 'bad request', errorcode: 'AB1004' });
      }
    })();
  });

  // ---------------------------------------------------------------------------------------- stream
  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Set<WebSocket>();
  const subsBySocket = new Map<WebSocket, Set<string>>();

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const h = req.headers;
    const ok = new URL(req.url ?? '/', 'http://x').pathname === '/smart-stream' && h['x-api-key'] === opt.apiKey && h['x-client-code'] === opt.clientCode && typeof h.authorization === 'string' && valid.has(h.authorization.replace(/^Bearer /, '')) && typeof h['x-feed-token'] === 'string' && valid.has(h['x-feed-token']);
    if (!ok) {
      stats.wsRejected++;
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      stats.wsConnections++;
      sockets.add(ws);
      subsBySocket.set(ws, new Set());
      ws.on('message', (data, isBinary) => {
        const text = isBinary ? '' : data.toString();
        if (text === 'ping') return void ws.send('pong');
        try {
          const j = JSON.parse(text) as { action?: number; params?: { mode?: number; tokenList?: { exchangeType: number; tokens: string[] }[] } };
          const mode = j.params?.mode;
          if ((j.action !== 0 && j.action !== 1) || ![1, 2, 3, 4].includes(mode ?? 0) || !Array.isArray(j.params?.tokenList)) return void ws.send(JSON.stringify({ errorCode: 'E1', errorMessage: 'invalid subscribe request' }));
          const set = subsBySocket.get(ws)!;
          for (const tl of j.params!.tokenList!) {
            for (const tok of tl.tokens) {
              const key = `${mode}|${tl.exchangeType}|${tok}`;
              if (j.action === 1) set.add(key);
              else set.delete(key);
              stats.subLog.push(`${j.action === 1 ? 'sub' : 'unsub'}|${key}`);
            }
          }
        } catch {
          /* ignore */
        }
      });
      const cleanup = (): void => {
        sockets.delete(ws);
        subsBySocket.delete(ws);
      };
      ws.on('close', cleanup);
      ws.on('error', cleanup);
    });
  });

  const day = new Map<string, { o: number; h: number; l: number; vol: number }>();
  const ticker = setInterval(() => {
    const tMs = now();
    const tSec = tMs / 1000;
    for (const [ws, subs] of subsBySocket) {
      if (ws.readyState !== 1) continue;
      for (const key of subs) {
        const [modeS, exS, token] = key.split('|');
        const sym = bySymToken.get(token);
        if (!sym) continue;
        const exchangeType = Number(exS);
        const mode = Number(modeS);
        const ltp = mockPrice(sym, tSec);
        const d = day.get(token) ?? { o: ltp, h: ltp, l: ltp, vol: 0 };
        d.h = Math.max(d.h, ltp);
        d.l = Math.min(d.l, ltp);
        d.vol += 10 + Math.floor(hash01(tokenSeed(token), Math.floor(tMs / tickMs)) * 90);
        day.set(token, d);
        try {
          if (mode === 1) ws.send(encodeLtpFrame({ exchangeType, token, exchTsMs: tMs, ltp }));
          else if (mode === 2 || mode === 3)
            ws.send(encodeQuoteFrame({ exchangeType, token, exchTsMs: tMs, ltp, lastQty: 10, avgPrice: ltp, volume: d.vol, totalBuyQty: 50000, totalSellQty: 48000, open: d.o, high: d.h, low: d.l, close: sym.base }));
          else if (mode === 4) {
            const bids = Array.from({ length: 20 }, (_, i) => ({ price: Math.round((ltp - 0.05 * (i + 1)) * 20) / 20, qty: 100 + i * 10, orders: 3 + (i % 4) }));
            const asks = Array.from({ length: 20 }, (_, i) => ({ price: Math.round((ltp + 0.05 * (i + 1)) * 20) / 20, qty: 90 + i * 12, orders: 2 + (i % 5) }));
            ws.send(encodeDepthFrame({ exchangeType, token, exchTsMs: tMs, bids, asks }));
          }
        } catch {
          /* socket closing */
        }
      }
    }
  }, tickMs);
  ticker.unref?.();

  await new Promise<void>((r) => server.listen(opt.port ?? 0, opt.host ?? '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const host = opt.host ?? '127.0.0.1';

  return {
    port,
    baseUrl: `http://${host}:${port}`,
    wsUrl: `ws://${host}:${port}/smart-stream`,
    masterUrl: `http://${host}:${port}/OpenAPI_File/files/OpenAPIScripMaster.json`,
    stats,
    revokeAll: () => valid.clear(),
    dropSockets: () => {
      for (const s of sockets) s.terminate();
    },
    failNextCandles: (n, kind) => {
      failN = n;
      failKind = kind;
    },
    activeSubs: () => [...new Set([...subsBySocket.values()].flatMap((s) => [...s]))].sort(),
    priceNow: (token) => {
      const s = bySymToken.get(token);
      if (!s) throw new Error('unknown token');
      return mockPrice(s, now() / 1000);
    },
    close: async () => {
      clearInterval(ticker);
      for (const s of sockets) s.terminate();
      wss.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/** candles for one native interval within [from, to] (UNIX sec), as Angel returns them (IST ISO strings) */
function buildCandles(sym: MockSymbol, key: string, from: number, to: number, nowSec: number): unknown[] {
  const step = NATIVE[key].sec;
  const rows: unknown[] = [];
  const push = (t: number): void => {
    if (t < from || t > to || t > nowSec) return;
    const [o, h, l, c, v] = candleFor(sym, t, step);
    rows.push([formatIstIso(t), o, h, l, c, v]);
  };
  for (let d0 = istMidnight(from); d0 <= to; d0 += DAY_SEC) {
    if (istWeekdayMon0(d0) > 4) continue;
    if (key === '1d') {
      push(d0);
      continue;
    }
    const open = d0 + NSE_OPEN_MIN * 60;
    const close = d0 + NSE_CLOSE_MIN * 60;
    for (let t = open; t < close; t += step) push(t);
  }
  return rows;
}
