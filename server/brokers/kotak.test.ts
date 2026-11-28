import { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as WS } from 'ws';
import { loadConfig, type HubConfig } from '../config';
import { silentLogger } from '../util/log';
import { candleList, candleRow, findLtp, kotakBroker, kotakIndexRecords, normaliseMobile, parseKotakCsv, toFeedWs } from './kotak';
import { LEVEL, encodeIndex, encodeMini, encodeScrip } from './kotakFrames';
import { KotakStream } from './kotakStream';
import { ListMaster } from './symbols';
import { MasterCache, type ConnectContext, type UpstreamEvents } from './types';

const KEY = 'CONSUMERKEY-ABCDEF123';
const MOBILE = '+919876543210';
const NOW_MS = Date.UTC(2026, 10, 26, 6, 0, 0); // Thu 26 Nov 2026, 11:30 IST

const NSE_CSV = [
  'pSymbol;,pGroup;,pExchSeg;,pSymbolName;,pTrdSymbol;,pDesc;,dTickSize;',
  '2886,BE,nse_cm,RELIANCE,RELIANCE-BE,RELIANCE BE SERIES,5',
  '2885,EQ,nse_cm,RELIANCE,RELIANCE-EQ,RELIANCE INDUSTRIES LTD,5',
  '11536,EQ,nse_cm,TCS,TCS-EQ,TATA CONSULTANCY SERVICES,5',
  '26000,IN,nse_cm,NIFTY 50,Nifty 50,Nifty 50 index,0',
  'abc,EQ,nse_cm,BADTOKEN,BAD-EQ,not a number,5',
  '999,EQ,nse_cm,M&M,M&M-EQ,"MAHINDRA, & MAHINDRA LTD",5',
  '',
].join('\r\n');
const BSE_CSV = ['pSymbol,pGroup,pExchSeg,pSymbolName,pTrdSymbol,pDesc,dTickSize', '532540,A,bse_cm,TCS,TCS,TCS LTD,5'].join('\n');

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

interface FakeOpts {
  /** how a wrong authenticator code is refused */
  badTotp?: 'http' | 'ok200';
  noBse?: boolean;
  feedFromConfig?: string;
  baseUrl?: string;
}

function fakeKotak(o: FakeOpts = {}): { fetchImpl: typeof fetch; seen: Seen[]; candles: { current: unknown }; quote: { current: unknown } } {
  const seen: Seen[] = [];
  const candles = { current: undefined as unknown };
  const quote = { current: { data: [{ ltp: '2901.50', exchange_token: '2885' }] } as unknown };
  const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const h = Object.fromEntries([...new Headers(init?.headers).entries()]);
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    seen.push({ url, method: init?.method ?? 'GET', headers: h, body });
    const path = new URL(url).pathname;
    if (path.endsWith('/5config/config')) {
      return json(200, { data: { configs: { e21_broadcast_source: 'sfeed', e21_sfeed_broadcast_endpoint: o.feedFromConfig ?? 'https://sfeed.kotaksecurities.com/apifeed' } } });
    }
    if (path.endsWith('/nse_cm.csv')) return new Response(NSE_CSV);
    if (path.endsWith('/bse_cm.csv')) return o.noBse ? new Response('nope', { status: 500 }) : new Response(BSE_CSV);
    if (h.authorization !== KEY) return json(401, { message: 'Invalid consumer key' });
    if (path.endsWith('/login/1.0/tradeApiLogin')) {
      const b = body as { mobileNumber?: string; ucc?: string; totp?: string };
      if (b.totp !== '123456') return o.badTotp === 'ok200' ? json(200, { stat: 'Not_Ok', emsg: 'Invalid TOTP' }) : json(400, { message: 'Invalid TOTP' });
      if (b.mobileNumber !== MOBILE || b.ucc !== 'ABC12') return json(200, { stat: 'Not_Ok', emsg: 'Client not found' });
      return json(200, { data: { token: 'VIEWTOKEN-1', sid: 'VIEWSID-1', ucc: 'ABC12', kType: 'View' } });
    }
    if (path.endsWith('/login/1.0/tradeApiValidate')) {
      if (h.sid !== 'VIEWSID-1' || h.auth !== 'VIEWTOKEN-1') return json(401, { message: 'bad session' });
      if ((body as { mpin?: string }).mpin !== '1234') return json(200, { stat: 'Not_Ok', emsg: 'Invalid MPIN' });
      return json(200, { data: { token: 'EDITTOKEN-1', sid: 'EDITSID-1', ucc: 'ABC12', dataCenter: 'e21', baseUrl: o.baseUrl ?? 'https://e21.kotaksecurities.com', greetingName: 'Test' } });
    }
    if (path.endsWith('/masterscrip/file-paths')) {
      return json(200, { data: { filesPaths: ['https://cdn.kotaksecurities.com/scrip/2026-11-26/nse_cm.csv', 'https://cdn.kotaksecurities.com/scrip/2026-11-26/bse_cm.csv', 'https://cdn.kotaksecurities.com/scrip/2026-11-26/nse_fo.csv'] } });
    }
    if (path.includes('/quotes/neosymbol/')) return json(200, quote.current);
    if (path.endsWith('/historical/details')) return json(200, candles.current);
    return json(404, { message: 'nope' });
  }) as typeof fetch;
  return { fetchImpl, seen, candles, quote };
}

function ctxFor(fetchImpl: typeof fetch, cfg?: HubConfig): ConnectContext {
  const c = cfg ?? loadConfig({ PORT: '0' } as NodeJS.ProcessEnv);
  return { cfg: c, log: silentLogger, fetchImpl, now: () => NOW_MS, masters: new MasterCache(() => NOW_MS), angelMaster: new ListMaster([]) };
}

const FIELDS = { consumerKey: KEY, mobile: '9876543210', ucc: 'ABC12', totp: '123456', mpin: '1234' };

describe('Kotak instrument file', () => {
  it('reads headers by name (even with trailing ";"), keeps stocks, ranks EQ first and skips junk', () => {
    const recs = parseKotakCsv(NSE_CSV, 'nse_cm');
    const m = new ListMaster(recs);
    expect(m.resolve('NSE:RELIANCE')).toMatchObject({ token: '2885', exchangeType: 1, tradingSymbol: 'RELIANCE-EQ', tickSize: 0.05, kind: 'stock' });
    expect(m.resolve('NSE:TCS')!.token).toBe('11536');
    expect(m.resolve('NSE:M&M')).toMatchObject({ token: '999', name: 'MAHINDRA, & MAHINDRA LTD' });
    expect(recs.some((r) => r.token === 'abc' || r.token === '26000')).toBe(false);
  });
  it('an unrecognisable layout is an error, not an empty list', () => {
    expect(() => parseKotakCsv('a,b,c\n1,2,3', 'nse_cm')).toThrow(/layout/);
    expect(parseKotakCsv('', 'nse_cm')).toEqual([]);
  });
  it('has the indices, subscribed by name', () => {
    const m = new ListMaster(kotakIndexRecords());
    expect(m.resolve('NSE:NIFTY')).toMatchObject({ token: 'Nifty 50', kind: 'index', exchangeType: 1 });
    expect(m.resolve('NSE:BANKNIFTY')!.token).toBe('Nifty Bank');
    expect(m.resolve('NSE:INDIA_VIX')).toBeTruthy();
    expect(m.resolve('BSE:SENSEX')).toMatchObject({ exchangeType: 3, kind: 'index' });
  });
});

describe('Kotak candle / quote parsing', () => {
  it('finds the list in the usual envelopes', () => {
    expect(candleList([1])).toEqual([1]);
    expect(candleList({ data: [1] })).toEqual([1]);
    expect(candleList({ data: { candles: [1, 2] } })).toEqual([1, 2]);
    expect(candleList({ status: 'ok' })).toBeUndefined();
    expect(candleList(null)).toBeUndefined();
  });
  it('reads array rows and keyed rows; a date-only stamp is that day\'s IST midnight', () => {
    expect(candleRow(['2026-11-25T09:15:00+05:30', 1, 2, 0.5, 1.5, 10])).toHaveLength(6);
    expect(candleRow({ Time: '2026-11-25 09:15:00', Open: 1, High: 2, Low: 0.5, Close: 1.5, Volume: 10 })).toEqual(['2026-11-25 09:15:00', 1, 2, 0.5, 1.5, 10]);
    expect(candleRow({ date: '2026-11-25', o: 1, h: 2, l: 0.5, c: 1.5 })).toEqual(['2026-11-25T00:00:00', 1, 2, 0.5, 1.5, 0]);
    expect(candleRow({ open: 1, close: 2 })).toBeNull();
    expect(candleRow('x')).toBeNull();
  });
  it('findLtp finds a price in nested envelopes and refuses zero/missing', () => {
    expect(findLtp({ data: [{ ltp: '2901.5' }] })).toBe(2901.5);
    expect(findLtp([{ last_traded_price: 10 }])).toBe(10);
    expect(findLtp({ message: { quote: { last_price: 5 } } })).toBe(5);
    expect(findLtp({ data: [{ ltp: '0' }] })).toBeUndefined();
    expect(findLtp({ data: [] })).toBeUndefined();
  });
  it('normalises the mobile number', () => {
    expect(normaliseMobile('9876543210')).toBe(MOBILE);
    expect(normaliseMobile('919876543210')).toBe(MOBILE);
    expect(normaliseMobile('+91 98765-43210')).toBe(MOBILE);
  });
});

describe('Kotak connect', () => {
  it('does the two-step login with the right headers, loads symbols from the assigned host and never leaks secrets into URLs', async () => {
    const f = fakeKotak();
    const link = await kotakBroker.connect(FIELDS, ctxFor(f.fetchImpl));
    expect(link.broker).toBe('kotak');
    expect(link.label).toBe('Kotak Neo · ABC12');
    for (const s of ['1234', KEY, 'EDITTOKEN-1', 'EDITSID-1']) expect(link.label).not.toContain(s);

    const login = f.seen.find((c) => c.url.endsWith('/login/1.0/tradeApiLogin'))!;
    expect(login.method).toBe('POST');
    expect(login.headers).toMatchObject({ authorization: KEY, 'neo-fin-key': 'neotradeapi' });
    expect(login.body).toEqual({ mobileNumber: MOBILE, ucc: 'ABC12', totp: '123456' });
    const validate = f.seen.find((c) => c.url.endsWith('/login/1.0/tradeApiValidate'))!;
    expect(validate.headers).toMatchObject({ sid: 'VIEWSID-1', auth: 'VIEWTOKEN-1' });
    expect(validate.body).toEqual({ mpin: '1234' });

    // data calls go to the host Kotak assigned, with only the consumer key
    const fp = f.seen.find((c) => c.url.endsWith('/masterscrip/file-paths'))!;
    expect(fp.url.startsWith('https://e21.kotaksecurities.com/')).toBe(true);
    expect(fp.headers.authorization).toBe(KEY);
    for (const c of f.seen) for (const s of [KEY, '1234', 'EDITTOKEN-1', 'EDITSID-1', 'VIEWTOKEN-1']) expect(c.url).not.toContain(s);

    expect(link.master.search('reli')[0].id).toBe('NSE:RELIANCE');
    expect(link.master.resolve('BSE:TCS')).toMatchObject({ token: '532540', exchangeType: 3 });
    expect(link.master.resolve('NSE:NIFTY')).toBeTruthy();
    expect(await link.ltp(link.master.resolve('NSE:RELIANCE')!)).toBe(2901.5);
    expect(f.seen.some((c) => c.url.includes('/quotes/neosymbol/nse_cm|2885/all'))).toBe(true);
    link.close();
  });

  it('a wrong authenticator code is an auth error — whether Kotak answers 4xx or 200 with a refusal — and says to use a fresh code', async () => {
    for (const badTotp of ['http', 'ok200'] as const) {
      const f = fakeKotak({ badTotp });
      await expect(kotakBroker.connect({ ...FIELDS, totp: '000000' }, ctxFor(f.fetchImpl))).rejects.toMatchObject({ kind: 'auth', message: expect.stringMatching(/Invalid TOTP[\s\S]*fresh/) });
      expect(f.seen.some((c) => c.url.endsWith('/tradeApiValidate'))).toBe(false); // the MPIN is never sent after a failed first step
    }
  });

  it('a wrong MPIN is an auth error that names the MPIN step', async () => {
    const f = fakeKotak();
    await expect(kotakBroker.connect({ ...FIELDS, mpin: '9999' }, ctxFor(f.fetchImpl))).rejects.toMatchObject({ kind: 'auth', message: expect.stringContaining('MPIN') });
  });

  it('a bad consumer key is an auth error', async () => {
    const f = fakeKotak();
    await expect(kotakBroker.connect({ ...FIELDS, consumerKey: 'WRONGKEY-WRONGKEY' }, ctxFor(f.fetchImpl))).rejects.toMatchObject({ kind: 'auth' });
  });

  it('ignores a base URL that is not a Kotak host', async () => {
    const f = fakeKotak({ baseUrl: 'https://evil.example.com' });
    const link = await kotakBroker.connect(FIELDS, ctxFor(f.fetchImpl));
    const fp = f.seen.find((c) => c.url.endsWith('/masterscrip/file-paths'))!;
    expect(fp.url.startsWith('https://mis.kotaksecurities.com/')).toBe(true);
    expect(f.seen.every((c) => !c.url.includes('evil.example.com'))).toBe(true);
    link.close();
  });

  it('works without the BSE list (NSE only) but not without the NSE list', async () => {
    const f = fakeKotak({ noBse: true });
    const link = await kotakBroker.connect(FIELDS, ctxFor(f.fetchImpl));
    expect(link.master.resolve('NSE:TCS')).toBeTruthy();
    expect(link.master.resolve('BSE:TCS')).toBeUndefined();
    link.close();
  });
});

describe('Kotak candles', () => {
  it('asks with the right symbol, interval and IST dates, accepts keyed rows and drops impossible candles', async () => {
    const f = fakeKotak();
    const link = await kotakBroker.connect(FIELDS, ctxFor(f.fetchImpl));
    f.candles.current = {
      data: [
        { time: '2026-11-25T09:20:00+05:30', open: 100, high: 102, low: 99, close: 101, volume: 500 },
        { time: '2026-11-25T09:15:00+05:30', open: 98, high: 101, low: 97, close: 100, volume: 800 },
        { time: '2026-11-25T09:25:00+05:30', open: 100, high: 99, low: 101, close: 100, volume: 5 }, // high < low
        { time: '2026-11-25T09:30:00+05:30', open: 100 }, // unreadable
      ],
    };
    const rec = link.master.resolve('NSE:RELIANCE')!;
    f.seen.length = 0;
    const from = Math.floor(Date.UTC(2026, 10, 24, 3, 0, 0) / 1000);
    const to = Math.floor(NOW_MS / 1000);
    const r = await link.candles.fetch(rec, '5m', from, to);
    const call = f.seen.find((c) => c.url.includes('/market-data/1.0/historical/details'))!;
    const q = new URL(call.url).searchParams;
    expect(q.get('neosymbol')).toBe('nse_cm|2885');
    expect(q.get('interval')).toBe('5min');
    expect(q.get('fromdate')).toBe('2026-11-24');
    expect(q.get('todate')).toBe('2026-11-26');
    expect(call.headers.authorization).toBe(KEY);
    expect(r.rows).toHaveLength(2);
    expect(r.dropped).toBe(2);
    expect(link.candles.maxDays('1m')).toBe(30);
    expect(link.candles.maxDays('1h')).toBe(90);
    expect(link.candles.native).toContain('1d');
    link.close();
  });

  it('daily uses interval D; arrays work too', async () => {
    const f = fakeKotak();
    const link = await kotakBroker.connect(FIELDS, ctxFor(f.fetchImpl));
    f.candles.current = [['2026-11-20T00:00:00+05:30', 10, 12, 9, 11, 1000]];
    const r = await link.candles.fetch(link.master.resolve('NSE:TCS')!, '1d', Math.floor(Date.UTC(2026, 10, 10) / 1000), Math.floor(Date.UTC(2026, 10, 22) / 1000));
    expect(f.seen.some((c) => new URL(c.url).searchParams.get('interval') === 'D')).toBe(true);
    expect(r.rows).toHaveLength(1);
    link.close();
  });

  it('a response it cannot understand is an error that says so — never an empty chart', async () => {
    const f = fakeKotak();
    const link = await kotakBroker.connect(FIELDS, ctxFor(f.fetchImpl));
    const rec = link.master.resolve('NSE:TCS')!;
    f.candles.current = { message: 'No data for the requested range' };
    await expect(link.candles.fetch(rec, '5m', 1_780_000_000, 1_780_100_000)).rejects.toMatchObject({ kind: 'bad_request', message: expect.stringContaining('No data for the requested range') });
    f.candles.current = { data: [{ foo: 1 }, { bar: 2 }] };
    await expect(link.candles.fetch(rec, '5m', 1_780_000_000, 1_780_100_000)).rejects.toMatchObject({ message: expect.stringContaining('layout') });
    f.candles.current = { data: [] }; // genuinely no candles is not an error
    expect((await link.candles.fetch(rec, '5m', 1_780_000_000, 1_780_100_000)).rows).toEqual([]);
    await expect(link.candles.fetch(rec, '7m', 1, 2)).rejects.toMatchObject({ kind: 'bad_request' });
    link.close();
  });

  it('a quote it cannot read is an error, not a zero', async () => {
    const f = fakeKotak();
    const link = await kotakBroker.connect(FIELDS, ctxFor(f.fetchImpl));
    f.quote.current = { data: [{ foo: 'bar' }] };
    await expect(link.ltp(link.master.resolve('NSE:TCS')!)).rejects.toBeInstanceOf(Error);
    link.close();
  });

  it('candles.authFailed flags the link as invalid', async () => {
    const f = fakeKotak();
    const link = await kotakBroker.connect(FIELDS, ctxFor(f.fetchImpl));
    let why = '';
    link.onInvalid = (r) => (why = r);
    link.candles.authFailed('Kotak refused the key');
    expect(why).toBe('Kotak refused the key');
    link.close();
  });
});

describe('Kotak feed address', () => {
  const trusted = (h: string): boolean => h.endsWith('.kotaksecurities.com');
  it('turns the config service\'s https address into wss, and refuses a host that is not Kotak\'s', () => {
    expect(toFeedWs('https://sfeed.kotaksecurities.com/apifeed', trusted)).toBe('wss://sfeed.kotaksecurities.com/apifeed');
    expect(toFeedWs('wss://sfeed.kotaksecurities.com/apifeed', trusted)).toBe('wss://sfeed.kotaksecurities.com/apifeed');
    expect(toFeedWs('https://evil.example.com/feed', trusted)).toBeUndefined();
    expect(toFeedWs('https://sfeed.kotaksecurities.com.evil.com/feed', trusted)).toBeUndefined();
    expect(toFeedWs('ftp://sfeed.kotaksecurities.com/x', trusted)).toBeUndefined();
    expect(toFeedWs('not a url', trusted)).toBeUndefined();
  });
  it('asks the config service for the account\'s data centre during connect', async () => {
    const f = fakeKotak();
    const link = await kotakBroker.connect(FIELDS, ctxFor(f.fetchImpl));
    expect(f.seen.some((c) => c.url.includes('/5config/config?') && c.url.includes('platform=api'))).toBe(true);
    const up = link.makeUpstream({ frame: () => {}, state: () => {}, authFailed: () => {}, upstreamError: () => {} });
    expect(up.status).toBe('idle');
    up.close();
    link.close();
  });
});

// ---------------------------------------------------------------------------------------------- the stream over a real socket

interface Rig {
  server: WebSocketServer;
  sockets: WS[];
  texts: Array<Record<string, unknown>>;
  url: string;
  /** reply to the login frame like Kotak does; false to stay silent */
  reply: boolean;
  /** the price divider the login reply announces (100 = paise) */
  divider: number;
}

const rigs: Rig[] = [];
const streams: KotakStream[] = [];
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
  const r: Rig = { server, sockets: [], texts: [], url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/apifeed`, reply: true, divider: 100 };
  server.on('connection', (ws) => {
    r.sockets.push(ws);
    ws.on('message', (d, isBinary) => {
      if (isBinary) return;
      const j = JSON.parse(d.toString()) as Record<string, unknown>;
      r.texts.push(j);
      if (j.auth !== undefined && j.format === 'native_batch' && r.reply) {
        ws.send(JSON.stringify({ message_code: 1117, format: 'native_batch', exchanges: { nse_cm: { value: 1, divider: r.divider }, bse_cm: { value: 5, divider: r.divider } } }));
      }
    });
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
  const events: UpstreamEvents = { frame: (f) => frames.push(f as unknown as Record<string, unknown>), state: (s) => states.push(s), authFailed: (m) => auth.push(m), upstreamError: () => {} };
  const s = new KotakStream({ cfg: loadConfig({ PORT: '0' } as NodeJS.ProcessEnv), log: silentLogger, events, feedUrl: () => r.url, user: 'ABC12', auth: 'EDITSID-1' });
  streams.push(s);
  return { s, frames, states, auth };
}

const subs = (r: Rig): Array<Record<string, unknown>> => r.texts.filter((t) => typeof t.event === 'string');

describe('KotakStream', () => {
  it('logs in with user + sid, then subscribes (held back until the login reply)', async () => {
    const r = await rig();
    r.reply = false;
    const { s, states } = newStream(r);
    s.subscribe([{ mode: 1, exchangeType: 1, token: '2885' }]); // wanted before the socket even exists
    s.start();
    await until(() => r.texts.length === 1);
    expect(r.texts[0]).toMatchObject({ user: 'ABC12', auth: 'EDITSID-1', format: 'native_batch', source: 'NEOTRADEAPI' });
    await new Promise((x) => setTimeout(x, 100));
    expect(subs(r)).toHaveLength(0); // nothing sent before Kotak accepts the login
    r.sockets[0].send(JSON.stringify({ message_code: 1117, exchanges: { nse_cm: { value: 1, divider: 100 } } }));
    await until(() => subs(r).length === 1);
    expect(subs(r)[0]).toEqual({ event: 'subscribeScripsLite', inputtoken: 'nse_cm|2885' });
    expect(states).toContain('connected');
  });

  it('keeps price / quote / depth as separate Kotak subscriptions and ref-counts them', async () => {
    const r = await rig();
    const { s } = newStream(r);
    s.start();
    await until(() => r.sockets.length === 1 && r.texts.length === 1);
    await new Promise((x) => setTimeout(x, 50));
    s.subscribe([{ mode: 1, exchangeType: 1, token: '2885' }, { mode: 2, exchangeType: 1, token: '2885' }, { mode: 4, exchangeType: 1, token: '2885' }, { mode: 1, exchangeType: 3, token: '532540' }]);
    await until(() => subs(r).length === 3); // one message per kind of subscription; the two price tokens travel together
    const names = subs(r).map((x) => `${x.event}:${x.inputtoken}`).sort();
    expect(names).toEqual(['subscribeDepth:nse_cm|2885', 'subscribeScrips:nse_cm|2885', 'subscribeScripsLite:nse_cm|2885,bse_cm|532540'].sort());
    s.unsubscribe([{ mode: 1, exchangeType: 1, token: '2885' }]);
    await until(() => subs(r).length === 4);
    expect(subs(r)[3]).toEqual({ event: 'unsubscribeScripsLite', inputtoken: 'nse_cm|2885' });
  });

  it('decodes price, quote + depth and index packets into hub frames', async () => {
    const r = await rig();
    const { s, frames } = newStream(r);
    s.start();
    await until(() => r.sockets.length === 1);
    s.subscribe([{ mode: 1, exchangeType: 1, token: '2885' }, { mode: 2, exchangeType: 1, token: '11536' }, { mode: 4, exchangeType: 1, token: '11536' }, { mode: 1, exchangeType: 1, token: 'Nifty 50' }]);
    await until(() => subs(r).length === 4);
    const ts = Math.floor(Date.now() / 1000) - 2;
    r.sockets[0].send(
      Buffer.concat([
        encodeMini({ exchangeId: 1, token: 2885, ltp: 290150, lastQty: 12, close: 289025, lastTradeTime: ts }),
        encodeScrip({
          exchangeId: 1,
          token: 11536,
          level: LEVEL.DEPTH,
          ltp: 410025,
          open: 408000,
          high: 411000,
          low: 407500,
          close: 409000,
          avg: 409800,
          volume: 1000,
          lastTradeTime: ts,
          buy: [{ qty: 100, price: 410020, orders: 3 }],
          sell: [{ qty: 70, price: 410030, orders: 1 }],
        }),
        encodeIndex({ exchangeId: 1, token: 26000, name: 'Nifty 50', value: 2450025, open: 2440000, high: 2460000, low: 2435000, close: 2445000, lastTradeTime: ts }),
        encodeMini({ exchangeId: 1, token: 7777, ltp: 5000 }), // nobody asked for this one
      ]),
    );
    await until(() => frames.length >= 4);
    expect(frames.find((f) => f.token === '2885')).toMatchObject({ kind: 'tick', mode: 1, exchangeType: 1, ltp: 2901.5, close: 2890.25, lastQty: 12, exchTsMs: ts * 1000 });
    expect(frames.find((f) => f.token === '11536' && f.kind === 'tick')).toMatchObject({ mode: 2, ltp: 4100.25, open: 4080, high: 4110, low: 4075, close: 4090, avgPrice: 4098, volume: 1000 });
    expect(frames.find((f) => f.token === '11536' && f.kind === 'depth')).toMatchObject({ mode: 4, bids: [{ price: 4100.2, qty: 100, orders: 3 }], asks: [{ price: 4100.3, qty: 70, orders: 1 }] });
    expect(frames.find((f) => f.token === 'Nifty 50')).toMatchObject({ kind: 'tick', ltp: 24500.25, close: 24450, exchangeType: 1 });
    expect(frames.some((f) => f.token === '7777')).toBe(false);
    expect(frames).toHaveLength(4);
  });

  it('subscribes indices by name with subscribeIndices', async () => {
    const r = await rig();
    const { s } = newStream(r);
    s.start();
    await until(() => r.sockets.length === 1);
    s.subscribe([{ mode: 1, exchangeType: 1, token: 'Nifty Bank' }]);
    await until(() => subs(r).length === 1);
    expect(subs(r)[0]).toEqual({ event: 'subscribeIndices', inputtoken: 'nse_cm|Nifty Bank' });
  });

  it('drops garbage and zero prices and never forwards them', async () => {
    const r = await rig();
    const { s, frames } = newStream(r);
    s.start();
    await until(() => r.sockets.length === 1);
    s.subscribe([{ mode: 1, exchangeType: 1, token: '2885' }]);
    await until(() => subs(r).length === 1);
    r.sockets[0].send(Buffer.from([1, 2, 3]));
    r.sockets[0].send(encodeMini({ exchangeId: 1, token: 2885, ltp: 0 }));
    r.sockets[0].send(encodeMini({ exchangeId: 1, token: 2885, ltp: 5550 }));
    await until(() => frames.length === 1);
    expect(frames[0]).toMatchObject({ ltp: 55.5 });
  });

  it('re-logs-in and re-sends every subscription after a reconnect', async () => {
    const r = await rig();
    const { s } = newStream(r);
    s.start();
    await until(() => r.sockets.length === 1);
    s.subscribe([{ mode: 2, exchangeType: 1, token: '2885' }, { mode: 1, exchangeType: 1, token: 'Nifty 50' }]);
    await until(() => subs(r).length === 2);
    r.sockets[0].terminate();
    await until(() => r.sockets.length === 2 && subs(r).length === 4, 8000);
    expect(r.texts.filter((t) => t.auth !== undefined)).toHaveLength(2);
    expect(subs(r).slice(2).map((x) => x.event).sort()).toEqual(['subscribeIndices', 'subscribeScrips']);
  }, 12000);

  it('a clear rejection before the login reply is reported as authFailed', async () => {
    const r = await rig();
    r.reply = false;
    const { s, auth } = newStream(r);
    s.start();
    await until(() => r.texts.length === 1);
    r.sockets[0].send(JSON.stringify({ stat: 'Not_Ok', emsg: 'Invalid session' }));
    await until(() => auth.length > 0);
    expect(auth[0]).toContain('Invalid session');
  });
});

describe('Kotak link: the price guard on the live stream', () => {
  async function linked(divider: number) {
    const r = await rig();
    r.divider = divider;
    const f = fakeKotak({ feedFromConfig: r.url.replace('ws://', 'http://') });
    const cfg = loadConfig({ PORT: '0', KOTAK_FEED_URL: r.url } as NodeJS.ProcessEnv);
    const link = await kotakBroker.connect(FIELDS, ctxFor(f.fetchImpl, cfg));
    const frames: Array<Record<string, unknown>> = [];
    const errors: string[] = [];
    const up = link.makeUpstream({ frame: (x) => frames.push(x as unknown as Record<string, unknown>), state: () => {}, authFailed: () => {}, upstreamError: (m) => errors.push(m) });
    up.start();
    await until(() => r.sockets.length === 1);
    up.subscribe([{ mode: 1, exchangeType: 1, token: '2885' }]);
    await until(() => subs(r).length === 1);
    return { r, link, up, frames, errors };
  }

  it('shows the live price once it agrees with Kotak\'s own quote (RELIANCE 2901.50 both ways)', async () => {
    const { r, link, up, frames } = await linked(100);
    r.sockets[0].send(encodeMini({ exchangeId: 1, token: 2885, ltp: 290150, lastTradeTime: Math.floor(Date.now() / 1000) - 1 }));
    await until(() => frames.length === 1);
    expect(frames[0]).toMatchObject({ token: '2885', ltp: 2901.5 });
    up.close();
    link.close();
  });

  it('blocks it, with a message, when the stream\'s scale factor is wrong (price 100× too big)', async () => {
    const { r, link, up, frames, errors } = await linked(1);
    r.sockets[0].send(encodeMini({ exchangeId: 1, token: 2885, ltp: 290150, lastTradeTime: Math.floor(Date.now() / 1000) - 1 }));
    await until(() => errors.length === 1);
    expect(errors[0]).toMatch(/NSE:RELIANCE[\s\S]*do not match/);
    r.sockets[0].send(encodeMini({ exchangeId: 1, token: 2885, ltp: 290160, lastTradeTime: Math.floor(Date.now() / 1000) - 1 }));
    await new Promise((x) => setTimeout(x, 100));
    expect(frames).toHaveLength(0);
    up.close();
    link.close();
  });
});
