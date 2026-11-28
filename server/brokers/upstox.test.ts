import { gzipSync } from 'node:zlib';
import { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as WS } from 'ws';
import { loadConfig, type HubConfig } from '../config';
import { silentLogger } from '../util/log';
import { BrokerError } from './errors';
import { JsonArrayScanner } from './jsonstream';
import { ListMaster, canonicalIndexTicker } from './symbols';
import { MasterCache, type BrokerLink, type ConnectContext, type UpstreamEvents } from './types';
import { parseUpstoxFile, upstoxBroker, upstoxRecord } from './upstox';
import { UpstoxStream, upstoxRoot } from './upstoxStream';

const ROWS = [
  { segment: 'NSE_EQ', name: 'RELIANCE INDUSTRIES LTD', exchange: 'NSE', isin: 'INE002A01018', instrument_type: 'EQ', instrument_key: 'NSE_EQ|INE002A01018', lot_size: 1, exchange_token: '2885', tick_size: 5.0, trading_symbol: 'RELIANCE', short_name: 'Reliance' },
  { segment: 'NSE_EQ', name: 'RELIANCE (BE)', instrument_type: 'BE', instrument_key: 'NSE_EQ|INE002A01019', exchange_token: '2886', tick_size: 5.0, trading_symbol: 'RELIANCE' },
  { segment: 'NSE_EQ', name: 'M&M LTD', instrument_type: 'EQ', instrument_key: 'NSE_EQ|INE101A01026', tick_size: 5.0, trading_symbol: 'M&M' },
  { segment: 'NSE_INDEX', name: 'Nifty 50', instrument_type: 'INDEX', instrument_key: 'NSE_INDEX|Nifty 50', trading_symbol: 'NIFTY 50' },
  { segment: 'NSE_INDEX', name: 'Nifty Bank', instrument_type: 'INDEX', instrument_key: 'NSE_INDEX|Nifty Bank', trading_symbol: 'NIFTY BANK' },
  { segment: 'NSE_INDEX', name: 'India VIX', instrument_type: 'INDEX', instrument_key: 'NSE_INDEX|India VIX', trading_symbol: 'INDIA VIX' },
  { segment: 'BSE_EQ', name: 'TCS LTD', instrument_type: 'A', instrument_key: 'BSE_EQ|INE467B01029', tick_size: 5, trading_symbol: 'TCS' },
  { segment: 'BSE_INDEX', name: 'SENSEX', instrument_type: 'INDEX', instrument_key: 'BSE_INDEX|SENSEX', trading_symbol: 'SENSEX' },
  { segment: 'NSE_FO', name: 'NIFTY', instrument_type: 'FUT', instrument_key: 'NSE_FO|12345', trading_symbol: 'NIFTY FUT' },
  { segment: 'NSE_EQ', name: 'ODD } NAME { LTD', instrument_type: 'EQ', instrument_key: 'NSE_EQ|INE000000001', trading_symbol: 'ODDCO', tick_size: 0.05 },
  { segment: 'NSE_EQ', name: 'NO KEY', trading_symbol: 'NOKEY' },
];

describe('JsonArrayScanner', () => {
  it('returns every object however the text is chunked, including braces and escaped quotes inside strings', () => {
    const text = JSON.stringify([{ a: 'x } y', b: 1 }, { a: 'quote " and \\ slash', c: { d: 2 } }, { a: '{' }], null, 1);
    for (const size of [1, 2, 3, 7, 50, 1000]) {
      const s = new JsonArrayScanner();
      const got: string[] = [];
      for (let i = 0; i < text.length; i += size) s.feed(text.slice(i, i + size), (o) => got.push(o));
      expect(got.map((g) => JSON.parse(g))).toEqual([{ a: 'x } y', b: 1 }, { a: 'quote " and \\ slash', c: { d: 2 } }, { a: '{' }]);
    }
  });
  it('does not corrupt multi-byte characters split across byte chunks', () => {
    const buf = Buffer.from(JSON.stringify([{ n: 'रिलायंस इंडस्ट्रीज' }]), 'utf8');
    const s = new JsonArrayScanner();
    const got: string[] = [];
    for (let i = 0; i < buf.length; i += 5) s.feed(buf.subarray(i, i + 5), (o) => got.push(o));
    expect(JSON.parse(got[0])).toEqual({ n: 'रिलायंस इंडस्ट्रीज' });
  });
  it('refuses an absurdly large object', () => {
    const s = new JsonArrayScanner(100);
    expect(() => s.feed('[{"a":"' + 'x'.repeat(500), () => {})).toThrow(/too large/);
  });
});

describe('Upstox instrument file', () => {
  it('keeps only NSE/BSE cash and index rows, maps ids and tick sizes', () => {
    const recs = parseUpstoxFile(gzipSync(Buffer.from(JSON.stringify(ROWS))));
    const m = new ListMaster(recs);
    expect(m.resolve('NSE:RELIANCE')).toMatchObject({ token: 'NSE_EQ|INE002A01018', exchange: 'NSE', kind: 'stock', exchangeType: 1, tickSize: 0.05, tradingSymbol: 'RELIANCE' });
    expect(m.resolve('NSE:M&M')).toBeTruthy();
    expect(m.resolve('NSE:NIFTY')).toMatchObject({ token: 'NSE_INDEX|Nifty 50', kind: 'index' });
    expect(m.resolve('NSE:BANKNIFTY')).toMatchObject({ token: 'NSE_INDEX|Nifty Bank' });
    expect(m.resolve('NSE:INDIA_VIX')).toBeTruthy();
    expect(m.resolve('BSE:TCS')).toMatchObject({ exchangeType: 3 });
    expect(m.resolve('BSE:SENSEX')).toMatchObject({ kind: 'index', exchangeType: 3 });
    expect(m.resolve('NSE:ODDCO')).toMatchObject({ tickSize: 0.05, name: 'ODD } NAME { LTD' });
    // F&O and rows without a usable key are out
    expect(recs.some((r) => r.token.startsWith('NSE_FO'))).toBe(false);
    expect(m.resolve('NSE:NOKEY')).toBeUndefined();
    // the plain EQ series wins over a BE row with the same ticker
    expect(m.resolve('NSE:RELIANCE')!.token).toBe('NSE_EQ|INE002A01018');
  });
  it('also reads an un-gzipped file', () => {
    expect(parseUpstoxFile(Buffer.from(JSON.stringify(ROWS))).length).toBeGreaterThan(5);
  });
  it('rejects ids that are not valid symbols', () => {
    expect(upstoxRecord({ segment: 'NSE_EQ', instrument_key: 'NSE_EQ|X', trading_symbol: 'A B C' })).toBeNull();
  });
  it('canonical index names', () => {
    expect(canonicalIndexTicker('Nifty 50')).toBe('NIFTY');
    expect(canonicalIndexTicker('Nifty Fin Service')).toBe('FINNIFTY');
    expect(canonicalIndexTicker('Nifty IT')).toBe('NIFTY_IT');
  });
});

// ---------------------------------------------------------------------------------------------- fake Upstox over fetch

interface Call {
  url: string;
  auth: string | null;
}

function fakeUpstox(opts: { token?: string; wsUrl?: string } = {}): { fetchImpl: typeof fetch; calls: Call[]; candleRows: { current: unknown[][] } } {
  const calls: Call[] = [];
  const candleRows = { current: [] as unknown[][] };
  const good = opts.token ?? 'GOODTOKEN-GOODTOKEN-GOODTOKEN';
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const h = new Headers(init?.headers);
    calls.push({ url, auth: h.get('authorization') });
    const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url.includes('/instruments/exchange/NSE.json.gz')) return new Response(gzipSync(Buffer.from(JSON.stringify(ROWS.filter((r) => r.segment.startsWith('NSE'))))));
    if (url.includes('/instruments/exchange/BSE.json.gz')) return new Response(gzipSync(Buffer.from(JSON.stringify(ROWS.filter((r) => r.segment.startsWith('BSE'))))));
    if (h.get('authorization') !== `Bearer ${good}`) return json(401, { status: 'error', errors: [{ errorCode: 'UDAPI100050', message: 'Invalid token used to access API' }] });
    if (url.includes('/v3/market-quote/ltp')) return json(200, { status: 'success', data: { 'NSE_EQ:RELIANCE': { last_price: 2901.5, instrument_token: 'NSE_EQ|INE002A01018' } } });
    if (url.includes('/v3/feed/market-data-feed/authorize')) return json(200, { status: 'success', data: { authorized_redirect_uri: opts.wsUrl ?? 'wss://wsfeeder-api.upstox.com/market-data/feeder/xyz' } });
    if (url.includes('/v3/historical-candle/')) return json(200, { status: 'success', data: { candles: candleRows.current } });
    return json(404, { status: 'error', errors: [{ message: 'nope' }] });
  }) as typeof fetch;
  return { fetchImpl, calls, candleRows };
}

function ctxFor(fetchImpl: typeof fetch, now: () => number, cfg?: HubConfig): ConnectContext {
  const c = cfg ?? loadConfig({ PORT: '0' } as NodeJS.ProcessEnv);
  return { cfg: c, log: silentLogger, fetchImpl, now, masters: new MasterCache(now), angelMaster: new ListMaster([]) };
}

const NOW_MS = Date.UTC(2026, 10, 26, 6, 0, 0); // Thu 26 Nov 2026, 11:30 IST
const TOKEN = 'GOODTOKEN-GOODTOKEN-GOODTOKEN';

describe('Upstox connect', () => {
  it('logs in, serves search, last price, and never puts the token in a URL', async () => {
    const f = fakeUpstox();
    const link = await upstoxBroker.connect({ token: TOKEN }, ctxFor(f.fetchImpl, () => NOW_MS));
    expect(link.broker).toBe('upstox');
    expect(link.label).not.toContain(TOKEN);
    expect(link.master.search('reli')[0].id).toBe('NSE:RELIANCE');
    expect(await link.ltp(link.master.resolve('NSE:RELIANCE')!)).toBe(2901.5);
    expect(f.calls.every((c) => !c.url.includes(TOKEN))).toBe(true);
    expect(f.calls.some((c) => c.url.includes('instrument_key=NSE_EQ%7CINE002A01018'))).toBe(true);
    link.close();
  });

  it('a rejected token is an auth error with a plain message', async () => {
    const f = fakeUpstox();
    await expect(upstoxBroker.connect({ token: 'WRONGTOKEN-WRONGTOKEN-WRONG' }, ctxFor(f.fetchImpl, () => NOW_MS))).rejects.toMatchObject({ kind: 'auth', message: expect.stringContaining('rejected this token') });
  });

  it('reads the expiry out of a JWT-shaped token', async () => {
    const exp = Math.floor(NOW_MS / 1000) + 86_400 * 300;
    const jwt = ['eyJhbGciOiJIUzI1NiJ9', Buffer.from(JSON.stringify({ exp })).toString('base64url'), 'sig'].join('.');
    const f = fakeUpstox({ token: jwt });
    const link = await upstoxBroker.connect({ token: jwt }, ctxFor(f.fetchImpl, () => NOW_MS));
    expect(link.expiresAt).toBe(exp * 1000);
    link.close();
  });
});

describe('Upstox candles', () => {
  it('asks history (to/from order, IST dates) plus the intraday endpoint for today, merges and converts', async () => {
    const f = fakeUpstox();
    const link = await upstoxBroker.connect({ token: TOKEN }, ctxFor(f.fetchImpl, () => NOW_MS));
    f.candleRows.current = [
      ['2026-11-25T09:20:00+05:30', 100, 102, 99, 101, 500, 0],
      ['2026-11-25T09:15:00+05:30', 98, 101, 97, 100, 800, 0],
      ['2026-11-25T09:25:00+05:30', 100, 99, 101, 100, 5, 0], // high < low → dropped
    ];
    const rec = link.master.resolve('NSE:RELIANCE')!;
    const from = Math.floor(Date.UTC(2026, 10, 24, 3, 0, 0) / 1000);
    const to = Math.floor(NOW_MS / 1000);
    f.calls.length = 0;
    const r = await link.candles.fetch(rec, '5m', from, to);
    const hist = f.calls.find((c) => c.url.includes('/v3/historical-candle/NSE_EQ%7CINE002A01018/minutes/5/2026-11-25/2026-11-24'));
    expect(hist).toBeTruthy();
    expect(f.calls.some((c) => c.url.includes('/v3/historical-candle/intraday/NSE_EQ%7CINE002A01018/minutes/5'))).toBe(true);
    expect(r.dropped).toBe(2); // the bad row, once per endpoint (both calls return the same fake rows)
    expect(r.rows.length).toBe(4);
    expect(r.rows[0][1]).toBeGreaterThan(0);
    expect(link.candles.maxDays('1m')).toBe(30);
    expect(link.candles.maxDays('1h')).toBe(90);
    expect(link.candles.maxDays('1d')).toBe(3650);
    link.close();
  });

  it('daily bars use the days unit', async () => {
    const f = fakeUpstox();
    const link = await upstoxBroker.connect({ token: TOKEN }, ctxFor(f.fetchImpl, () => NOW_MS));
    f.candleRows.current = [['2026-11-20T00:00:00+05:30', 10, 12, 9, 11, 1000, 0]];
    f.calls.length = 0;
    const rec = link.master.resolve('NSE:RELIANCE')!;
    const from = Math.floor(Date.UTC(2026, 10, 10) / 1000);
    const to = Math.floor(Date.UTC(2026, 10, 22) / 1000);
    const r = await link.candles.fetch(rec, '1d', from, to);
    expect(f.calls.some((c) => c.url.includes('/days/1/2026-11-22/2026-11-10'))).toBe(true);
    expect(f.calls.some((c) => c.url.includes('/intraday/'))).toBe(false); // range ends before today
    expect(r.rows).toHaveLength(1);
    link.close();
  });

  it('unsupported interval → bad_request; a dead login surfaces as auth', async () => {
    const f = fakeUpstox();
    const link = await upstoxBroker.connect({ token: TOKEN }, ctxFor(f.fetchImpl, () => NOW_MS));
    const rec = link.master.resolve('NSE:RELIANCE')!;
    await expect(link.candles.fetch(rec, '7m', 1, 2)).rejects.toBeInstanceOf(BrokerError);
    let invalid = '';
    link.onInvalid = (r) => (invalid = r);
    link.candles.authFailed('candles auth failure');
    expect(invalid).toBe('candles auth failure');
    link.close();
  });
});

// ---------------------------------------------------------------------------------------------- the stream over a real socket

const root = upstoxRoot();
const FR = root.lookupType('com.upstox.marketdatafeederv3udapi.rpc.proto.FeedResponse');
function encodeFeeds(feeds: Record<string, unknown>, currentTs = Date.now()): Buffer {
  const msg = FR.fromObject({ type: 'live_feed', feeds, currentTs });
  return Buffer.from(FR.encode(msg).finish());
}

interface Rig {
  server: WebSocketServer;
  sockets: WS[];
  received: Array<{ method: string; data: { mode?: string; instrumentKeys: string[] } }>;
  url: string;
}

const rigs: Rig[] = [];
const streams: UpstoxStream[] = [];
afterEach(() => {
  for (const s of streams.splice(0)) s.close();
  for (const r of rigs.splice(0)) {
    for (const s of r.sockets) s.terminate();
    r.server.close();
  }
});

async function rig(): Promise<Rig> {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => server.once('listening', r));
  const r: Rig = { server, sockets: [], received: [], url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/feed` };
  server.on('connection', (ws) => {
    r.sockets.push(ws);
    ws.on('message', (d) => r.received.push(JSON.parse(d.toString())));
  });
  rigs.push(r);
  return r;
}

async function until(fn: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function newStream(r: Rig) {
  const frames: Array<Record<string, unknown>> = [];
  const states: string[] = [];
  const auth: string[] = [];
  const events: UpstreamEvents = {
    frame: (f) => frames.push(f as unknown as Record<string, unknown>),
    state: (s) => states.push(s),
    authFailed: (m) => auth.push(m),
    upstreamError: () => {},
  };
  const s = new UpstoxStream({ cfg: loadConfig({ PORT: '0' } as NodeJS.ProcessEnv), log: silentLogger, events, authorize: async () => r.url });
  streams.push(s);
  return { s, frames, states, auth };
}

describe('UpstoxStream', () => {
  it('subscribes in the net mode only: price → quote upgrade never unsubscribes the symbol', async () => {
    const r = await rig();
    const { s, states } = newStream(r);
    s.start();
    await until(() => states.includes('connected'));
    const key = 'NSE_EQ|INE002A01018';
    s.subscribe([{ mode: 1, exchangeType: 1, token: key }]);
    await until(() => r.received.length === 1);
    expect(r.received[0]).toMatchObject({ method: 'sub', data: { mode: 'ltpc', instrumentKeys: [key] } });
    // the feed upgrades: subscribe mode 2, then unsubscribe mode 1
    s.subscribe([{ mode: 2, exchangeType: 1, token: key }]);
    s.unsubscribe([{ mode: 1, exchangeType: 1, token: key }]);
    await until(() => r.received.length === 2);
    expect(r.received[1]).toMatchObject({ method: 'sub', data: { mode: 'full', instrumentKeys: [key] } });
    await new Promise((x) => setTimeout(x, 80));
    expect(r.received.map((m) => m.method)).toEqual(['sub', 'sub']); // no stray "unsub"
    // depth on top of quote changes nothing on the wire
    s.subscribe([{ mode: 4, exchangeType: 1, token: key }]);
    await new Promise((x) => setTimeout(x, 80));
    expect(r.received).toHaveLength(2);
    // removing everything finally unsubscribes
    s.unsubscribe([{ mode: 2, exchangeType: 1, token: key }, { mode: 4, exchangeType: 1, token: key }]);
    await until(() => r.received.length === 3);
    expect(r.received[2]).toMatchObject({ method: 'unsub', data: { instrumentKeys: [key] } });
  });

  it('decodes an LTPC feed and a full feed (quote + depth) into hub frames', async () => {
    const r = await rig();
    const { s, frames, states } = newStream(r);
    s.start();
    await until(() => states.includes('connected'));
    const key = 'NSE_EQ|INE002A01018';
    const idx = 'NSE_INDEX|Nifty 50';
    s.subscribe([{ mode: 2, exchangeType: 1, token: key }, { mode: 4, exchangeType: 1, token: key }, { mode: 1, exchangeType: 1, token: idx }]);
    await until(() => r.sockets.length === 1 && r.received.length >= 2);
    const ts = Date.now() - 1000;
    r.sockets[0].send(
      encodeFeeds({
        [key]: {
          fullFeed: {
            marketFF: {
              ltpc: { ltp: 2901.5, ltt: ts, ltq: 12, cp: 2890.25 },
              marketLevel: { bidAskQuote: [{ bidQ: 100, bidP: 2901.45, askQ: 50, askP: 2901.55 }, { bidQ: 10, bidP: 2901.4, askQ: 20, askP: 2901.6 }] },
              marketOHLC: { ohlc: [{ interval: '1d', open: 2895, high: 2910, low: 2888, close: 2901.5, vol: 1000 }, { interval: 'I1', open: 1, high: 2, low: 0.5, close: 1.5 }] },
              atp: 2900.1,
              vtt: 1234567,
              tbq: 5000,
              tsq: 6000,
            },
          },
          requestMode: 'full_d5',
        },
        [idx]: { ltpc: { ltp: 24500.25, ltt: ts, cp: 24400 }, requestMode: 'ltpc' },
      }),
    );
    await until(() => frames.length >= 3);
    const tick = frames.find((f) => f.token === key && f.kind === 'tick')!;
    expect(tick).toMatchObject({ mode: 2, ltp: 2901.5, exchangeType: 1, exchTsMs: ts, lastQty: 12, close: 2890.25, avgPrice: 2900.1, volume: 1234567, open: 2895, high: 2910, low: 2888, totalBuyQty: 5000, totalSellQty: 6000 });
    const depth = frames.find((f) => f.token === key && f.kind === 'depth')!;
    expect(depth.bids).toEqual([{ price: 2901.45, qty: 100, orders: 0 }, { price: 2901.4, qty: 10, orders: 0 }]);
    expect(depth.asks).toEqual([{ price: 2901.55, qty: 50, orders: 0 }, { price: 2901.6, qty: 20, orders: 0 }]);
    const itick = frames.find((f) => f.token === idx)!;
    expect(itick).toMatchObject({ kind: 'tick', mode: 1, ltp: 24500.25, close: 24400 });
    expect(itick.volume).toBeUndefined();
  });

  it('drops garbage, non-positive prices and updates for symbols nobody wants', async () => {
    const r = await rig();
    const { s, frames, states } = newStream(r);
    s.start();
    await until(() => states.includes('connected'));
    const key = 'NSE_EQ|INE002A01018';
    s.subscribe([{ mode: 1, exchangeType: 1, token: key }]);
    await until(() => r.sockets.length === 1);
    r.sockets[0].send(Buffer.from([1, 2, 3, 4, 5, 6, 7]));
    r.sockets[0].send(encodeFeeds({ [key]: { ltpc: { ltp: 0, ltt: Date.now() } }, 'NSE_EQ|OTHER': { ltpc: { ltp: 10, ltt: Date.now() } } }));
    r.sockets[0].send(encodeFeeds({ [key]: { ltpc: { ltp: 55.5, ltt: Date.now() } } }));
    await until(() => frames.length === 1);
    expect(frames[0]).toMatchObject({ ltp: 55.5 });
    expect(s.badFrames).toBeGreaterThanOrEqual(1);
  });

  it('re-sends every subscription after a reconnect', async () => {
    const r = await rig();
    const { s, states } = newStream(r);
    s.start();
    await until(() => states.includes('connected'));
    const key = 'NSE_EQ|INE002A01018';
    s.subscribe([{ mode: 2, exchangeType: 1, token: key }]);
    await until(() => r.received.length === 1);
    r.sockets[0].terminate();
    await until(() => r.sockets.length === 2 && r.received.length === 2, 8000);
    expect(r.received[1]).toMatchObject({ method: 'sub', data: { mode: 'full', instrumentKeys: [key] } });
  }, 12000);

  it('a rejected stream login is reported as authFailed', async () => {
    const r = await rig();
    const frames: unknown[] = [];
    const auth: string[] = [];
    const s = new UpstoxStream({
      cfg: loadConfig({ PORT: '0' } as NodeJS.ProcessEnv),
      log: silentLogger,
      events: { frame: (f) => frames.push(f), state: () => {}, authFailed: (m) => auth.push(m), upstreamError: () => {} },
      authorize: async () => {
        throw new BrokerError('Upstox stream login failed (HTTP 401)', 'auth', 401);
      },
    });
    streams.push(s);
    s.start();
    await until(() => auth.length > 0);
    expect(auth[0]).toContain('401');
    void r;
  });
});
