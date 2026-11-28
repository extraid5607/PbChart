import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig, type HubConfig } from '../config';
import { silentLogger } from '../util/log';
import { GROWW_INFO, growwBroker, next0600Ist, parseGrowwCsv, parseLtpMap } from './groww';
import { GrowwPoller, LTP_BATCH, MAX_WATCHED } from './growwPoll';
import { checkCandleTimes } from './guard';
import { BrokerError } from './errors';
import { ListMaster } from './symbols';
import { MasterCache, type ConnectContext, type UpstreamEvents } from './types';

const KEY = 'GROWWAPIKEY-0123456789ABCDEF';
const NOW_MS = Date.UTC(2026, 10, 26, 6, 0, 0); // Thu 26 Nov 2026, 11:30 IST

const HEADER = 'exchange,exchange_token,trading_symbol,groww_symbol,name,instrument_type,segment,series,isin,tick_size,lot_size';
const CSV = [
  HEADER,
  'NSE,2886,RELIANCE,NSE-RELIANCE-BE,Reliance BE series,EQ,CASH,BE,INE002A01018,5,1',
  'NSE,2885,RELIANCE,NSE-RELIANCE,Reliance Industries Ltd,EQ,CASH,EQ,INE002A01018,5,1',
  'NSE,11536,TCS,NSE-TCS,Tata Consultancy Services Ltd,EQ,CASH,EQ,INE467B01029,5,1',
  'NSE,999,M&M,NSE-M&M,"Mahindra & Mahindra Ltd",EQ,CASH,EQ,INE101A01026,5,1',
  'NSE,26000,NIFTY,NSE-NIFTY,Nifty 50,IDX,CASH,,,0,1',
  'NSE,26009,BANKNIFTY,NSE-BANKNIFTY,Nifty Bank,IDX,CASH,,,0,1',
  'NSE,26017,INDIAVIX,NSE-INDIAVIX,India VIX,IDX,CASH,,,0,1',
  'BSE,532540,TCS,BSE-TCS,TCS Ltd,EQ,CASH,A,INE467B01029,5,1',
  'NSE,50001,RELIANCE,NSE-RELIANCE-24Dec26-FUT,Reliance future,FUT,FNO,,,5,250',
  'NSE,50002,RELIANCE,NSE-RELIANCE-24Dec26-2900-CE,Reliance call,CE,FNO,,,5,250',
  '',
].join('\r\n');

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}
interface FakeOpts {
  /** how a wrong authenticator code is refused */
  tokenFail?: 'totp' | 'approval' | 'both' | 'none';
  probe?: 'ok' | 'forbidden' | 'server';
  expiry?: unknown;
}

function fakeGroww(o: FakeOpts = {}): { fetchImpl: typeof fetch; seen: Seen[]; candles: { current: unknown }; ltp: { current: unknown } } {
  const seen: Seen[] = [];
  const candles = { current: undefined as unknown };
  const ltp = { current: { status: 'SUCCESS', payload: { NSE_RELIANCE: 2901.5, NSE_TCS: 4100.25, NSE_NIFTY: 24500.1 } } as unknown };
  const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const h = Object.fromEntries([...new Headers(init?.headers).entries()]);
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    seen.push({ url, method: init?.method ?? 'GET', headers: h, body });
    const u = new URL(url);
    if (u.pathname.endsWith('/instruments/instrument.csv')) return new Response(CSV);
    if (u.pathname === '/v1/token/api/access') {
      if (h.authorization !== `Bearer ${KEY}`) return json(401, { error: { code: 'GA401', message: 'Invalid API key' } });
      const b = body as { key_type?: string; totp?: string; checksum?: string; timestamp?: number };
      if (b.key_type === 'totp') {
        if (o.tokenFail === 'totp' || o.tokenFail === 'both' || b.totp !== '123456') return json(400, { error: { code: 'GA003', message: 'bad totp', displayMessage: 'Invalid TOTP code' } });
      } else if (b.key_type === 'approval') {
        const want = createHash('sha256').update(`SECRET-ABCDEFGH${b.timestamp}`).digest('hex');
        if (o.tokenFail === 'approval' || o.tokenFail === 'both' || b.checksum !== want) return json(400, { error: { code: 'GA003', message: 'bad checksum', displayMessage: 'Invalid checksum' } });
      } else return json(400, { error: { message: 'bad key_type' } });
      return json(200, { token: 'ACCESSTOKEN-0123456789', tokenRefId: 'x', sessionName: 's', expiry: o.expiry, isActive: true });
    }
    if (h.authorization !== 'Bearer ACCESSTOKEN-0123456789') return json(401, { error: { message: 'Invalid token' } });
    if (u.pathname === '/v1/live-data/ltp') {
      if (o.probe === 'forbidden') return json(403, { error: { code: 'GA403', message: 'You are not subscribed to market data' } });
      if (o.probe === 'server') return json(503, { message: 'down' });
      return json(200, ltp.current);
    }
    if (u.pathname === '/v1/historical/candles') return json(200, candles.current);
    return json(404, { message: 'nope' });
  }) as typeof fetch;
  return { fetchImpl, seen, candles, ltp };
}

function ctxFor(fetchImpl: typeof fetch, cfg?: HubConfig): ConnectContext {
  const c = cfg ?? loadConfig({ PORT: '0' } as NodeJS.ProcessEnv);
  return { cfg: c, log: silentLogger, fetchImpl, now: () => NOW_MS, masters: new MasterCache(() => NOW_MS), angelMaster: new ListMaster([]) };
}

describe('Groww instrument file', () => {
  it('keeps NSE/BSE cash stocks and indices, drops futures and options, ranks the EQ series first', () => {
    const { master, ltpKey } = parseGrowwCsv(CSV);
    expect(master.resolve('NSE:RELIANCE')).toMatchObject({ token: 'NSE-RELIANCE', tradingSymbol: 'RELIANCE', exchangeType: 1, tickSize: 0.05, kind: 'stock' });
    expect(master.resolve('BSE:TCS')).toMatchObject({ token: 'BSE-TCS', exchangeType: 3 });
    expect(master.resolve('NSE:M&M')).toMatchObject({ name: 'Mahindra & Mahindra Ltd' });
    expect(master.resolve('NSE:NIFTY')).toMatchObject({ kind: 'index', token: 'NSE-NIFTY' });
    expect(master.resolve('NSE:BANKNIFTY')).toBeTruthy();
    expect(master.resolve('NSE:INDIA_VIX')).toMatchObject({ token: 'NSE-INDIAVIX' }); // Groww's INDIAVIX becomes our INDIA_VIX
    expect(master.list.some((r) => r.token.endsWith('-FUT') || r.token.endsWith('-CE'))).toBe(false);
    expect(master.list).toHaveLength(7); // 3 indices + RELIANCE, TCS, M&M (NSE) + TCS (BSE); the BE series shares RELIANCE's id and loses to EQ
    expect(ltpKey.get('NSE-RELIANCE')).toBe('NSE_RELIANCE');
    expect(ltpKey.get('BSE-TCS')).toBe('BSE_TCS');
    expect(master.search('reli')[0].id).toBe('NSE:RELIANCE');
  });
  it('an unrecognisable or empty file is an error, not an empty list', () => {
    expect(() => parseGrowwCsv('a,b,c\n1,2,3')).toThrow(/looked empty|layout/);
    expect(() => parseGrowwCsv(`${HEADER}\nNSE,1,X,NSE-X,X,FUT,FNO,,,5,1`)).toThrow(/empty/);
    expect(() => parseGrowwCsv('exchange,segment\nNSE,CASH')).toThrow(/layout/);
  });
});

describe('Groww helpers', () => {
  it('parseLtpMap reads numbers, numeric strings and objects, and skips missing or zero', () => {
    const m = parseLtpMap({ payload: { A: 10, B: '20.5', C: { ltp: 30 }, D: 0, E: 'x' } }, ['A', 'B', 'C', 'D', 'E', 'F']);
    expect([...m.entries()]).toEqual([['A', 10], ['B', 20.5], ['C', 30]]);
    expect(parseLtpMap(null, ['A']).size).toBe(0);
    expect(parseLtpMap({ A: 5 }, ['A']).get('A')).toBe(5); // no envelope
  });
  it('the token day ends at the next 06:00 IST', () => {
    const t = next0600Ist(NOW_MS); // 11:30 IST Thursday → 06:00 IST Friday
    expect(new Date(t).toISOString()).toBe('2026-11-26T00:30:00.000Z'.replace('26T', '27T'));
    expect(next0600Ist(Date.UTC(2026, 10, 26, 0, 0, 0))).toBe(Date.UTC(2026, 10, 26, 0, 30, 0)); // 05:30 IST → today 06:00 IST
  });
  it('the connect form needs the key plus a code or a secret', () => {
    expect(GROWW_INFO.anyOf).toEqual(['totp', 'apiSecret']);
    expect(GROWW_INFO.fields.find((f) => f.key === 'apiKey')!.required).toBe(true);
    expect(GROWW_INFO.feed).toBe('polled');
  });
});

describe('Groww connect', () => {
  it('TOTP login: right request, bearer token on data calls, symbols, label without secrets, daily expiry', async () => {
    const f = fakeGroww();
    const link = await growwBroker.connect({ apiKey: KEY, totp: '123456' }, ctxFor(f.fetchImpl));
    const login = f.seen.find((c) => c.url.endsWith('/v1/token/api/access'))!;
    expect(login.method).toBe('POST');
    expect(login.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(login.body).toEqual({ key_type: 'totp', totp: '123456' });
    const data = f.seen.filter((c) => c.url.includes('/v1/live-data/ltp'));
    expect(data.length).toBeGreaterThan(0);
    expect(data[0].headers.authorization).toBe('Bearer ACCESSTOKEN-0123456789');
    expect(data[0].headers['x-api-version']).toBe('1.0');
    for (const c of f.seen) for (const s of [KEY, 'ACCESSTOKEN-0123456789']) expect(c.url).not.toContain(s);
    expect(link.label).toBe('Groww · API key');
    expect(link.expiresAt).toBe(next0600Ist(NOW_MS));
    expect(link.feedNote).toMatch(/1\.5 seconds/);
    expect(link.master.resolve('NSE:TCS')).toBeTruthy();
    expect(await link.ltp(link.master.resolve('NSE:RELIANCE')!)).toBe(2901.5);
    expect(f.seen.some((c) => c.url.includes('exchange_symbols=NSE_RELIANCE') && c.url.includes('segment=CASH'))).toBe(true);
    link.close();
  });

  it('uses the expiry Groww states when it is sensible', async () => {
    const exp = new Date(NOW_MS + 5 * 3600_000).toISOString();
    const link = await growwBroker.connect({ apiKey: KEY, totp: '123456' }, ctxFor(fakeGroww({ expiry: exp }).fetchImpl));
    expect(link.expiresAt).toBe(NOW_MS + 5 * 3600_000);
    link.close();
  });

  it('API-secret login sends sha256(secret + timestamp) and the same timestamp', async () => {
    const f = fakeGroww();
    const link = await growwBroker.connect({ apiKey: KEY, apiSecret: 'SECRET-ABCDEFGH' }, ctxFor(f.fetchImpl));
    const body = f.seen.find((c) => c.url.endsWith('/v1/token/api/access'))!.body as { key_type: string; checksum: string; timestamp: number };
    expect(body.key_type).toBe('approval');
    expect(body.timestamp).toBe(Math.floor(NOW_MS / 1000));
    expect(body.checksum).toBe(createHash('sha256').update(`SECRET-ABCDEFGH${body.timestamp}`).digest('hex'));
    expect(JSON.stringify(f.seen)).not.toContain('SECRET-ABCDEFGH');
    link.close();
  });

  it('when both a code and a secret are given and the code is refused, it tries the secret', async () => {
    const f = fakeGroww();
    const link = await growwBroker.connect({ apiKey: KEY, totp: '000000', apiSecret: 'SECRET-ABCDEFGH' }, ctxFor(f.fetchImpl));
    const logins = f.seen.filter((c) => c.url.endsWith('/v1/token/api/access'));
    expect(logins.map((c) => (c.body as { key_type: string }).key_type)).toEqual(['totp', 'approval']);
    link.close();
  });

  it('a wrong code is an auth error in Groww\'s words, with a fresh-code hint', async () => {
    await expect(growwBroker.connect({ apiKey: KEY, totp: '000000' }, ctxFor(fakeGroww().fetchImpl))).rejects.toMatchObject({ kind: 'auth', message: expect.stringMatching(/Invalid TOTP code[\s\S]*fresh/) });
  });

  it('a wrong API key is an auth error', async () => {
    await expect(growwBroker.connect({ apiKey: 'WRONGKEY-WRONGKEY-WRONGKEY', totp: '123456' }, ctxFor(fakeGroww().fetchImpl))).rejects.toMatchObject({ kind: 'auth' });
  });

  it('an account without market data is told so (probe refused with 403)', async () => {
    const f = fakeGroww({ probe: 'forbidden' });
    await expect(growwBroker.connect({ apiKey: KEY, totp: '123456' }, ctxFor(f.fetchImpl))).rejects.toMatchObject({ kind: 'auth', message: expect.stringMatching(/not subscribed[\s\S]*paid Trade API plan/) });
  });

  it('a temporary price-service failure does not block the login', async () => {
    const link = await growwBroker.connect({ apiKey: KEY, totp: '123456' }, ctxFor(fakeGroww({ probe: 'server' }).fetchImpl));
    expect(link.master.resolve('NSE:TCS')).toBeTruthy();
    link.close();
  });
});

describe('Groww candles', () => {
  const day = (d: number, h: number, m: number): string => `2026-11-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+05:30`;
  const from = Math.floor(Date.UTC(2026, 10, 23, 3, 45, 0) / 1000); // 23 Nov 09:15 IST
  const to = Math.floor(NOW_MS / 1000);

  it('asks with groww_symbol, IST timestamps and Groww\'s interval name; accepts array rows, drops impossible ones', async () => {
    const f = fakeGroww();
    const link = await growwBroker.connect({ apiKey: KEY, totp: '123456' }, ctxFor(f.fetchImpl));
    f.candles.current = {
      status: 'SUCCESS',
      payload: {
        candles: [
          [day(24, 9, 15), 100, 102, 99, 101, 500],
          [day(24, 9, 20), 101, 103, 100, 102, 400],
          [day(24, 9, 25), 100, 99, 101, 100, 5], // high < low
          ['garbage', 1, 2, 3, 4, 5],
        ],
      },
    };
    f.seen.length = 0;
    const r = await link.candles.fetch(link.master.resolve('NSE:RELIANCE')!, '5m', from, to);
    const q = new URL(f.seen.find((c) => c.url.includes('/v1/historical/candles'))!.url).searchParams;
    expect(Object.fromEntries(q.entries())).toEqual({
      exchange: 'NSE',
      segment: 'CASH',
      groww_symbol: 'NSE-RELIANCE',
      start_time: '2026-11-23 09:15:00',
      end_time: '2026-11-26 11:30:00',
      candle_interval: '5minute',
    });
    expect(r.rows).toHaveLength(2);
    expect(r.dropped).toBe(2);
    link.close();
  });

  it('reads epoch-seconds rows too, and daily uses whole days', async () => {
    const f = fakeGroww();
    const link = await growwBroker.connect({ apiKey: KEY, totp: '123456' }, ctxFor(f.fetchImpl));
    const t0 = Math.floor(Date.UTC(2026, 10, 24, 0, 0, 0) / 1000) - 19800; // 24 Nov 00:00 IST
    f.candles.current = { payload: { candles: [[t0, 10, 12, 9, 11, 1000], [t0 + 86400, 11, 13, 10, 12, 900]] } };
    f.seen.length = 0;
    const r = await link.candles.fetch(link.master.resolve('NSE:TCS')!, '1d', from, to);
    const q = new URL(f.seen.find((c) => c.url.includes('/v1/historical/candles'))!.url).searchParams;
    expect(q.get('candle_interval')).toBe('1day');
    expect(q.get('start_time')).toBe('2026-11-23 00:00:00');
    expect(q.get('end_time')).toBe('2026-11-26 23:59:59');
    expect(r.rows.map((x) => x[0])).toEqual([t0, t0 + 86400]);
    link.close();
  });

  it('refuses candles whose times are shifted by hours instead of drawing them', async () => {
    const f = fakeGroww();
    const link = await growwBroker.connect({ apiKey: KEY, totp: '123456' }, ctxFor(f.fetchImpl));
    // India wall-clock labelled as UTC: 09:15 IST arrives as 09:15Z = 14:45 IST … and 03:45Z = 09:15 IST would be fine; shifted the other way gives 03:45 IST
    const rows: unknown[] = [];
    for (const d of [24, 25]) for (let i = 0; i < 20; i++) rows.push([`2026-11-${d}T03:${String(45 + i).slice(-2)}:00+05:30`, 100, 101, 99, 100, 10]);
    f.candles.current = { payload: { candles: rows } };
    await expect(link.candles.fetch(link.master.resolve('NSE:TCS')!, '5m', from, to)).rejects.toMatchObject({ kind: 'bad_request', message: expect.stringMatching(/shifted/) });
    link.close();
  });

  it('a response it cannot read is an error that says so; genuinely no candles is not an error', async () => {
    const f = fakeGroww();
    const link = await growwBroker.connect({ apiKey: KEY, totp: '123456' }, ctxFor(f.fetchImpl));
    const rec = link.master.resolve('NSE:TCS')!;
    f.candles.current = { error: { message: 'Requested range too large' } };
    await expect(link.candles.fetch(rec, '5m', from, to)).rejects.toMatchObject({ kind: 'bad_request', message: expect.stringContaining('Requested range too large') });
    f.candles.current = { payload: { candles: [{ foo: 1 }] } };
    await expect(link.candles.fetch(rec, '5m', from, to)).rejects.toMatchObject({ message: expect.stringContaining('layout') });
    f.candles.current = { payload: { candles: [] } };
    expect((await link.candles.fetch(rec, '5m', from, to)).rows).toEqual([]);
    link.close();
  });

  it('serves 3m/2h/4h/1w by aggregation (not natively) and reports cautious request spans', async () => {
    const link = await growwBroker.connect({ apiKey: KEY, totp: '123456' }, ctxFor(fakeGroww().fetchImpl));
    expect(link.candles.native).not.toContain('3m');
    expect(link.candles.native).toContain('1h');
    expect(link.candles.maxDays('1m')).toBeLessThanOrEqual(30);
    link.close();
  });
});

describe('candle time guard', () => {
  const ist = (d: number, h: number, m: number): number => Math.floor(Date.UTC(2026, 10, d, h, m) / 1000) - 19800;
  const row = (t: number): [number, number, number, number, number, number] => [t, 1, 1, 1, 1, 1];
  it('passes normal sessions, a lone special session, and empty input', () => {
    const rows = [24, 25].flatMap((d) => Array.from({ length: 20 }, (_, i) => row(ist(d, 9, 15 + i * 5))));
    expect(() => checkCandleTimes(rows, '5m', ist(24, 9, 0), ist(26, 16, 0), 'X')).not.toThrow();
    const muhurat = Array.from({ length: 30 }, (_, i) => row(ist(8, 18, 15 + i)));
    expect(() => checkCandleTimes(muhurat, '1m', ist(8, 0, 0), ist(8, 23, 0), 'X')).not.toThrow();
    expect(() => checkCandleTimes([], '5m', 0, 1, 'X')).not.toThrow();
  });
  it('refuses times far from the asked range and shifted intraday sessions', () => {
    expect(() => checkCandleTimes([row(ist(1, 10, 0))], '5m', ist(24, 9, 0), ist(26, 16, 0), 'X')).toThrow(/outside the range/);
    const shifted = [24, 25].flatMap((d) => Array.from({ length: 20 }, (_, i) => row(ist(d, 3, 45 + i))));
    expect(() => checkCandleTimes(shifted, '5m', ist(24, 0, 0), ist(26, 16, 0), 'X')).toThrow(/market hours/);
    expect(() => checkCandleTimes(shifted, '1d', ist(24, 0, 0), ist(26, 16, 0), 'X')).not.toThrow(); // daily stamps are midnight by nature
  });
});

// ---------------------------------------------------------------------------------------------- the poller

async function until(fn: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

function poller(fetchLtp: (keys: string[]) => Promise<Map<string, number>>, opts: { now?: () => number; pollMs?: number } = {}) {
  const base = loadConfig({ PORT: '0' } as NodeJS.ProcessEnv);
  const cfg: HubConfig = { ...base, timing: { ...base.timing, pollMs: opts.pollMs ?? 10 } };
  const frames: Array<{ token: string; ltp: number; mode: number; exchTsMs: number; exchangeType: number }> = [];
  const states: string[] = [];
  const errors: string[] = [];
  const auth: string[] = [];
  const events: UpstreamEvents = {
    frame: (f) => frames.push(f as never),
    state: (s) => states.push(s),
    authFailed: (m) => auth.push(m),
    upstreamError: (m) => errors.push(m),
  };
  const p = new GrowwPoller({ cfg, log: silentLogger, events, fetchLtp, keyOf: (ex, tok) => (tok.startsWith('X') ? `${ex === 1 ? 'NSE' : 'BSE'}_${tok}` : undefined), now: opts.now });
  return { p, frames, states, errors, auth };
}

describe('GrowwPoller', () => {
  it('asks for what is wanted and emits mode-1 ticks, then reports connected', async () => {
    const calls: string[][] = [];
    const { p, frames, states } = poller(async (keys) => {
      calls.push(keys);
      return new Map(keys.map((k) => [k, 100]));
    });
    p.subscribe([{ mode: 1, exchangeType: 1, token: 'XA' }, { mode: 2, exchangeType: 1, token: 'XA' }, { mode: 1, exchangeType: 3, token: 'XB' }]);
    p.start();
    await until(() => frames.length >= 2);
    expect(calls[0].sort()).toEqual(['BSE_XB', 'NSE_XA']); // one symbol is asked for once, whatever modes it is subscribed in
    expect(frames.find((f) => f.token === 'XA')).toMatchObject({ mode: 1, ltp: 100, exchangeType: 1 });
    expect(states).toContain('connected');
    expect(p.subCount).toBe(3);
    p.close();
  });

  it('sends a changed price at once but a repeated one only as an occasional heartbeat', async () => {
    let t = 1_000_000;
    let price = 100;
    const { p, frames } = poller(async (k) => new Map(k.map((x) => [x, price])), { now: () => t });
    p.subscribe([{ mode: 1, exchangeType: 1, token: 'XA' }]);
    p.start();
    await until(() => frames.length === 1);
    await new Promise((r) => setTimeout(r, 80)); // many polls, same price, clock frozen → nothing new
    expect(frames).toHaveLength(1);
    price = 101;
    await until(() => frames.length === 2);
    expect(frames[1].ltp).toBe(101);
    t += 6_000; // heartbeat interval passed
    await until(() => frames.length === 3);
    expect(frames[2].ltp).toBe(101);
    p.close();
  });

  it('splits more than 50 symbols over several calls and caps the total', async () => {
    const sizes: number[] = [];
    const { p } = poller(async (keys) => {
      sizes.push(keys.length);
      return new Map();
    });
    p.subscribe(Array.from({ length: 120 }, (_, i) => ({ mode: 1 as const, exchangeType: 1, token: `X${i}` })));
    p.start();
    await until(() => sizes.length >= 3);
    expect(sizes.slice(0, 3)).toEqual([LTP_BATCH, LTP_BATCH, 20]);
    p.close();
    const big = poller(async (keys) => {
      sizes.push(keys.length);
      return new Map();
    });
    sizes.length = 0;
    big.p.subscribe(Array.from({ length: MAX_WATCHED + 40 }, (_, i) => ({ mode: 1 as const, exchangeType: 1, token: `X${i}` })));
    big.p.start();
    await until(() => sizes.length >= 3);
    expect(sizes.slice(0, 3).reduce((a, b) => a + b, 0)).toBe(MAX_WATCHED);
    big.p.close();
  });

  it('stops asking for a symbol once it is unsubscribed', async () => {
    const calls: string[][] = [];
    const { p } = poller(async (keys) => {
      calls.push(keys);
      return new Map(keys.map((k) => [k, 5]));
    });
    p.subscribe([{ mode: 1, exchangeType: 1, token: 'XA' }, { mode: 1, exchangeType: 1, token: 'XB' }]);
    p.start();
    await until(() => calls.length >= 1);
    p.unsubscribe([{ mode: 1, exchangeType: 1, token: 'XB' }]);
    await new Promise((r) => setTimeout(r, 40));
    calls.length = 0;
    await until(() => calls.length >= 2);
    expect(calls.every((c) => c.length === 1 && c[0] === 'NSE_XA')).toBe(true);
    p.close();
  });

  it('symbols it cannot price, and prices Groww did not return, are counted — never invented', async () => {
    const { p, frames } = poller(async () => new Map([['NSE_XA', 7]]));
    p.subscribe([{ mode: 1, exchangeType: 1, token: 'XA' }, { mode: 1, exchangeType: 1, token: 'XB' }, { mode: 1, exchangeType: 1, token: 'NOPE' }]);
    p.start();
    await until(() => frames.length >= 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(frames.every((f) => f.token === 'XA')).toBe(true);
    expect(p.badFrames).toBeGreaterThan(0);
    p.close();
  });

  it('a dead login is reported once as authFailed and the poller stops', async () => {
    let n = 0;
    const { p, auth, states } = poller(async () => {
      n++;
      throw new BrokerError('Groww price failed (HTTP 401)', 'auth', 401);
    });
    p.subscribe([{ mode: 1, exchangeType: 1, token: 'XA' }]);
    p.start();
    await until(() => auth.length === 1);
    await new Promise((r) => setTimeout(r, 50));
    expect(n).toBe(1);
    expect(auth).toHaveLength(1);
    expect(p.status).toBe('closed');
    expect(states).toContain('down');
  });

  it('temporary failures back off, report reconnecting, and recover', async () => {
    let fail = false;
    const { p, states, errors, frames } = poller(async (keys) => {
      if (fail) throw new BrokerError('Groww price: could not connect', 'network');
      return new Map(keys.map((k) => [k, 50 + frames.length]));
    });
    p.subscribe([{ mode: 1, exchangeType: 1, token: 'XA' }]);
    p.start();
    await until(() => states.includes('connected'));
    fail = true;
    await until(() => states.includes('reconnecting'), 5000);
    expect(errors[0]).toMatch(/could not connect/);
    fail = false;
    await until(() => states.filter((s) => s === 'connected').length === 2, 8000);
    p.close();
  }, 15000);

  it('close() stops everything and a closed poller ignores new subscriptions', async () => {
    let n = 0;
    const { p } = poller(async () => {
      n++;
      return new Map();
    });
    p.subscribe([{ mode: 1, exchangeType: 1, token: 'XA' }]);
    p.start();
    await until(() => n >= 1);
    p.close();
    const seen = n;
    p.subscribe([{ mode: 1, exchangeType: 1, token: 'XB' }]);
    await new Promise((r) => setTimeout(r, 50));
    expect(n).toBe(seen);
  });
});
