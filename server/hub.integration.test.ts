// End-to-end tests of the feed hub against the mock Angel One broker. Everything is local: ephemeral ports, no network.

import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { CandlesResponse, ServerMsg, SessionInfo } from '../shared/protocol';
import { weekStart } from './angel/aggregate';
import { ClientConn, type ClientHost, type Transport } from './clients';
import { loadConfig, type HubConfigOverrides } from './config';
import { createHub, type RunningHub } from './index';
import { MOCK_SYMBOLS, mockPrice, startMockBroker, type MockBroker } from './mock/angelMock';
import { silentLogger } from './util/log';
import { istMidnight, istMinuteOfDay } from './util/time';

const CREDS = { apiKey: 'test-api-key', clientCode: 'T123456', pin: '4321', totpSecret: 'JBSWY3DPEHPK3PXP' };
const RELIANCE = MOCK_SYMBOLS.find((s) => s.name === 'RELIANCE')!;

const FAST: HubConfigOverrides = {
  rps: 50,
  burst: 50,
  timing: {
    unsubDebounceMs: 150,
    upstreamPingMs: 100,
    upstreamDeadMs: 900,
    reconnectMinMs: 30,
    reconnectMaxMs: 120,
    reconnectHealthyMs: 400,
    loginMinGapMs: 30,
    loginBackoffMaxMs: 200,
    candleRetries: 1,
    candleRetryBaseMs: 5,
    restTimeoutMs: 3000,
    marketCheckMs: 3_600_000,
    clientPingMs: 3_600_000,
  },
};

interface Rig {
  mock: MockBroker;
  run: RunningHub;
  port: number;
  dir: string;
}
const rigs: Rig[] = [];
const sockets: Browser[] = [];

async function setup(opts: { env?: Record<string, string>; over?: HubConfigOverrides; userMode?: boolean; maxDays?: Record<string, number> } = {}): Promise<Rig> {
  const mock = await startMockBroker({ ...CREDS, tickMs: 15, maxDays: opts.maxDays });
  const dir = mkdtempSync(path.join(os.tmpdir(), 'zt-hub-'));
  const ownerEnv = { ANGEL_API_KEY: CREDS.apiKey, ANGEL_CLIENT_CODE: CREDS.clientCode, ANGEL_PIN: CREDS.pin, ANGEL_TOTP_SECRET: CREDS.totpSecret };
  const userEnv = { ANGEL_PUBLISHER_API_KEY: CREDS.apiKey, PUBLIC_BASE_URL: 'https://hub.example.test' };
  const cfg = loadConfig(
    {
      ...(opts.userMode ? userEnv : ownerEnv),
      ANGEL_BASE_URL: mock.baseUrl,
      ANGEL_WS_URL: mock.wsUrl,
      INSTRUMENT_MASTER_URL: mock.masterUrl,
      ANGEL_MOCK: '1',
      PORT: '0',
      HOST: '127.0.0.1',
      DATA_DIR: dir,
      DIST_DIR: path.join(dir, 'no-dist'),
      ...opts.env,
    } as NodeJS.ProcessEnv,
    { ...FAST, ...opts.over, timing: { ...FAST.timing, ...(opts.over?.timing ?? {}) } },
  );
  const run = createHub(cfg, { log: silentLogger });
  const port = await run.listen();
  await run.hub.ready;
  const rig = { mock, run, port, dir };
  rigs.push(rig);
  return rig;
}

afterEach(async () => {
  for (const s of sockets.splice(0)) s.close();
  for (const r of rigs.splice(0)) {
    await r.run.close();
    await r.mock.close();
    rmSync(r.dir, { recursive: true, force: true });
  }
});

const until = async (fn: () => boolean, ms = 4000, what = 'condition'): Promise<void> => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------- helpers

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json<T = unknown>(): T;
}
function req(port: number, method: string, url: string, o: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const body = o.body === undefined ? undefined : typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
    const r = http.request({ host: '127.0.0.1', port, method, path: url, headers: { ...(body !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}), ...o.headers } }, (res) => {
      let text = '';
      res.on('data', (d: Buffer) => (text += d.toString('utf8')));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json: <T>() => JSON.parse(text) as T }));
    });
    r.on('error', reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}

class Browser {
  msgs: ServerMsg[] = [];
  closed = false;
  private constructor(readonly ws: WebSocket) {
    ws.on('message', (d) => this.msgs.push(JSON.parse(d.toString()) as ServerMsg));
    ws.on('close', () => (this.closed = true));
  }
  static open(port: number, headers: Record<string, string> = {}): Promise<Browser> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
      const b = new Browser(ws);
      sockets.push(b);
      ws.once('open', () => resolve(b));
      ws.once('unexpected-response', (_req, res) => reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode })));
      ws.once('error', () => {});
    });
  }
  send(o: unknown): void {
    this.ws.send(typeof o === 'string' ? o : JSON.stringify(o));
  }
  mark(): number {
    return this.msgs.length;
  }
  async waitFor(pred: (m: ServerMsg) => boolean, from = 0, ms = 4000): Promise<ServerMsg> {
    let found: ServerMsg | undefined;
    await until(() => !!(found = this.msgs.slice(from).find(pred)), ms, 'a matching message');
    return found!;
  }
  ticks(sym: string, from = 0): Extract<ServerMsg, { type: 'tick' }>[] {
    return this.msgs.slice(from).filter((m): m is Extract<ServerMsg, { type: 'tick' }> => m.type === 'tick' && m.sym === sym);
  }
  close(): void {
    try {
      this.ws.terminate();
    } catch {
      /* ignore */
    }
  }
}

const sub = (id: string, sym: string, mode: 'ltp' | 'quote' | 'depth' = 'ltp') => ({ op: 'sub', id, sym, mode });

// ---------------------------------------------------------------------------------------------- (a)(b) login + ticks

describe('owner mode: login and live ticks', () => {
  it('logs in with a TOTP, reports a ready (mock) session and exposes no secrets', async () => {
    const { run, port, mock } = await setup();
    await until(() => run.hub.owner!.ready, 3000, 'owner login');
    expect(mock.stats.logins).toBe(1);
    const s = (await req(port, 'GET', '/api/in/session')).json<SessionInfo>();
    expect(s).toMatchObject({ mode: 'owner', feed: 'ready', needsCode: false, mock: true });
    const health = await req(port, 'GET', '/health');
    expect(health.status).toBe(200);
    for (const secret of [CREDS.pin, CREDS.totpSecret, CREDS.apiKey, 'eyJ']) expect(health.text).not.toContain(secret);
  });

  it('sends hello, then ticks with correct rupee prices (ltp and quote modes)', async () => {
    const { run, port } = await setup();
    await until(() => run.hub.owner!.ready);
    const b = await Browser.open(port);
    const hello = await b.waitFor((m) => m.type === 'hello');
    expect(hello).toMatchObject({ type: 'hello', session: { mode: 'owner', feed: 'ready', mock: true } });

    b.send(sub('a', 'NSE:RELIANCE', 'ltp'));
    await b.waitFor((m) => m.type === 'tick');
    await until(() => b.ticks('NSE:RELIANCE').length >= 5);
    for (const t of b.ticks('NSE:RELIANCE')) {
      // exact: the mock encodes mockPrice() as paise, the hub must decode it back to the same rupees
      expect(t.ltp).toBeCloseTo(mockPrice(RELIANCE, t.ts / 1000), 6);
      expect(t.vol).toBeUndefined(); // ltp mode carries no quote fields
    }

    b.send(sub('q', 'NSE:RELIANCE', 'quote'));
    const from = b.mark();
    await until(() => b.ticks('NSE:RELIANCE', from).some((t) => t.vol !== undefined));
    const q = b.ticks('NSE:RELIANCE', from).find((t) => t.vol !== undefined)!;
    expect(q.o).toBeGreaterThan(0);
    expect(q.h!).toBeGreaterThanOrEqual(q.l!);
    expect(q.pc).toBe(RELIANCE.base);
  });

  it('forwards every tick: two browsers see identical tick sequences', async () => {
    const { run, port } = await setup();
    await until(() => run.hub.owner!.ready);
    const a = await Browser.open(port);
    const c = await Browser.open(port);
    a.send(sub('1', 'NSE:TCS'));
    c.send(sub('1', 'NSE:TCS'));
    await until(() => a.ticks('NSE:TCS').length > 10 && c.ticks('NSE:TCS').length > 10);
    const key = (b: Browser): string[] => b.ticks('NSE:TCS').map((t) => `${t.ts}:${t.ltp}`);
    const ka = key(a);
    const kc = key(c);
    const common = ka.filter((k) => kc.includes(k));
    // both started at slightly different times, but everything after the later subscription is identical
    const start = kc[0];
    expect(ka.slice(ka.indexOf(start))).toEqual(kc.slice(0, ka.length - ka.indexOf(start)).slice(0, ka.length - ka.indexOf(start)));
    expect(common.length).toBeGreaterThan(5);
  });

  it('serves depth for NSE cash symbols and refuses it elsewhere', async () => {
    const { run, port } = await setup();
    await until(() => run.hub.owner!.ready);
    const b = await Browser.open(port);
    b.send(sub('d', 'NSE:RELIANCE', 'depth'));
    const d = (await b.waitFor((m) => m.type === 'depth')) as Extract<ServerMsg, { type: 'depth' }>;
    expect(d.bids.length).toBe(20);
    expect(d.bids[0][0]).toBeLessThan(d.asks[0][0]);
    b.send(sub('x', 'BSE:SENSEX', 'depth'));
    await b.waitFor((m) => m.type === 'error' && m.code === 'depth_unsupported');
  });
});

// ---------------------------------------------------------------------------------------------- (c) refcount

describe('reference-counted upstream subscriptions', () => {
  it('two browsers on one symbol share ONE upstream subscription; it is released after the debounce', async () => {
    const { run, port, mock } = await setup();
    await until(() => run.hub.owner!.ready);
    const a = await Browser.open(port);
    const c = await Browser.open(port);
    a.send(sub('1', 'NSE:RELIANCE'));
    c.send(sub('9', 'NSE:RELIANCE'));
    await until(() => a.ticks('NSE:RELIANCE').length > 0 && c.ticks('NSE:RELIANCE').length > 0);
    expect(mock.activeSubs()).toEqual(['1|1|10001']);
    expect(mock.stats.subLog.filter((l) => l.startsWith('sub|1|1|10001')).length).toBe(1);

    a.send({ op: 'unsub', id: '1' });
    await wait(300);
    expect(mock.activeSubs()).toEqual(['1|1|10001']); // c still wants it
    c.send({ op: 'unsub', id: '9' });
    await wait(60);
    expect(mock.activeSubs()).toEqual(['1|1|10001']); // debounced, not yet released
    await until(() => mock.activeSubs().length === 0, 2000, 'debounced unsubscribe');
    expect(mock.stats.subLog.filter((l) => l.startsWith('unsub|1|1|10001')).length).toBe(1);
  });

  it('upgrades to mode 2 when any browser wants a quote, and back to mode 1 afterwards', async () => {
    const { run, port, mock } = await setup();
    await until(() => run.hub.owner!.ready);
    const a = await Browser.open(port);
    const c = await Browser.open(port);
    a.send(sub('1', 'NSE:INFY', 'ltp'));
    await until(() => mock.activeSubs().includes('1|1|10003'));
    c.send(sub('1', 'NSE:INFY', 'quote'));
    await until(() => mock.activeSubs().join() === '2|1|10003');
    // the ltp-only browser still gets plain ticks (no quote fields) from the shared mode-2 stream
    const m = a.mark();
    await until(() => a.ticks('NSE:INFY', m).length >= 3);
    expect(a.ticks('NSE:INFY', m).every((t) => t.vol === undefined)).toBe(true);
    c.send({ op: 'unsub', id: '1' });
    await until(() => mock.activeSubs().join() === '1|1|10003', 2000, 'downgrade to ltp');
  });

  it('releases everything when a browser disconnects', async () => {
    const { run, port, mock } = await setup();
    await until(() => run.hub.owner!.ready);
    const a = await Browser.open(port);
    a.send(sub('1', 'NSE:SBIN'));
    a.send(sub('2', 'NSE:ITC'));
    await until(() => mock.activeSubs().length === 2);
    a.close();
    await until(() => mock.activeSubs().length === 0, 3000, 'release after disconnect');
  });

  it('enforces the per-socket and per-feed subscription caps', async () => {
    const { run, port } = await setup({ over: { limits: { maxSubsPerSocket: 2 } }, env: { ANGEL_SUB_LIMIT: '3' } });
    await until(() => run.hub.owner!.ready);
    const a = await Browser.open(port);
    a.send(sub('1', 'NSE:TCS'));
    a.send(sub('2', 'NSE:INFY'));
    a.send(sub('3', 'NSE:SBIN'));
    await a.waitFor((m) => m.type === 'error' && m.code === 'sub_limit' && m.id === '3');
    const c = await Browser.open(port);
    c.send(sub('1', 'NSE:ITC'));
    c.send(sub('2', 'NSE:LT'));
    await c.waitFor((m) => m.type === 'error' && m.code === 'sub_limit', 0);
  });
});

// ---------------------------------------------------------------------------------------------- (d) reconnect

describe('upstream reconnect', () => {
  it('re-subscribes after the broker drops the stream and ticks resume', async () => {
    const { run, port, mock } = await setup();
    await until(() => run.hub.owner!.ready);
    const b = await Browser.open(port);
    b.send(sub('1', 'NSE:RELIANCE'));
    await until(() => b.ticks('NSE:RELIANCE').length >= 3);
    const m = b.mark();
    mock.dropSockets();
    await b.waitFor((x) => x.type === 'status' && x.feed === 'reconnecting', m);
    await b.waitFor((x) => x.type === 'status' && x.feed === 'connected', m);
    await until(() => mock.activeSubs().join() === '1|1|10001', 3000, 're-subscription');
    const m2 = b.mark();
    await until(() => b.ticks('NSE:RELIANCE', m2).length >= 3, 3000, 'ticks after reconnect');
  });

  it('logs in again when the broker rejects the stream credentials', async () => {
    const { run, port, mock } = await setup();
    await until(() => run.hub.owner!.ready);
    const b = await Browser.open(port);
    b.send(sub('1', 'NSE:RELIANCE'));
    await until(() => b.ticks('NSE:RELIANCE').length >= 2);
    mock.revokeAll();
    mock.dropSockets();
    await until(() => mock.stats.logins >= 2, 5000, 'second login');
    const m = b.mark();
    await until(() => b.ticks('NSE:RELIANCE', m).length >= 3, 5000, 'ticks with the new session');
    expect(mock.stats.wsRejected).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------------------------- (e) candles

describe('candles endpoint', () => {
  const nowSec = (): number => Math.floor(Date.now() / 1000);

  it('chunks long ranges below the per-call day limit, merges, de-duplicates and sorts', async () => {
    const { run, port, mock } = await setup();
    await until(() => run.hub.owner!.ready);
    const to = nowSec();
    const from = to - 250 * 86400;
    const r = await req(port, 'GET', `/api/in/candles?sym=NSE:RELIANCE&interval=5m&from=${from}&to=${to}`);
    expect(r.status).toBe(200);
    const body = r.json<CandlesResponse>();
    expect(body.partial).toBeUndefined();
    const calls = mock.stats.candleCalls.filter((c) => c.interval === '5m');
    expect(calls.length).toBeGreaterThanOrEqual(3);
    expect(Math.max(...calls.map((c) => c.spanDays))).toBeLessThanOrEqual(100);
    const ts = body.candles.map((c) => c[0]);
    expect(ts.length).toBeGreaterThan(5000);
    expect(new Set(ts).size).toBe(ts.length);
    expect([...ts].sort((a, b) => a - b)).toEqual(ts);
    expect(ts[0]).toBeGreaterThanOrEqual(from);
    // prices are exactly the mock's synthetic series
    const c0 = body.candles[100];
    expect(c0[1]).toBeCloseTo(mockPrice(RELIANCE, c0[0]), 6);
    for (const c of body.candles) expect(c[2]).toBeGreaterThanOrEqual(Math.max(c[1], c[4]));
  });

  it('caches identical requests', async () => {
    const { run, port, mock } = await setup();
    await until(() => run.hub.owner!.ready);
    const to = nowSec();
    const url = `/api/in/candles?sym=NSE:TCS&interval=15m&from=${to - 20 * 86400}&to=${to}`;
    await req(port, 'GET', url);
    const n = mock.stats.candleCalls.length;
    const r2 = await req(port, 'GET', url);
    expect(r2.status).toBe(200);
    expect(mock.stats.candleCalls.length).toBe(n);
  });

  it('aggregates 4h from 1h on 09:15 IST boundaries, consistent with the hourly bars', async () => {
    const { run, port } = await setup();
    await until(() => run.hub.owner!.ready);
    const to = nowSec();
    const from = to - 14 * 86400;
    const h1 = (await req(port, 'GET', `/api/in/candles?sym=NSE:RELIANCE&interval=1h&from=${from}&to=${to}`)).json<CandlesResponse>().candles;
    const h4 = (await req(port, 'GET', `/api/in/candles?sym=NSE:RELIANCE&interval=4h&from=${from}&to=${to}`)).json<CandlesResponse>().candles;
    expect(h4.length).toBeGreaterThan(5);
    for (const b of h4) expect([9 * 60 + 15, 13 * 60 + 15]).toContain(istMinuteOfDay(b[0]));
    const day = h4.find((b) => istMinuteOfDay(b[0]) === 13 * 60 + 15)!;
    const members = h1.filter((c) => c[0] >= day[0] && c[0] < day[0] + 4 * 3600 && istMidnight(c[0]) === istMidnight(day[0]));
    expect(day[1]).toBe(members[0][1]);
    expect(day[4]).toBe(members.at(-1)![4]);
    expect(day[2]).toBe(Math.max(...members.map((c) => c[2])));
    expect(day[3]).toBe(Math.min(...members.map((c) => c[3])));
    expect(day[5]).toBe(members.reduce((a, c) => a + c[5], 0));
  });

  it('builds weekly bars from daily bars starting Monday 00:00 IST', async () => {
    const { run, port } = await setup();
    await until(() => run.hub.owner!.ready);
    const to = nowSec();
    const from = weekStart(to - 60 * 86400);
    const d1 = (await req(port, 'GET', `/api/in/candles?sym=NSE:RELIANCE&interval=1d&from=${from}&to=${to}`)).json<CandlesResponse>().candles;
    const w1 = (await req(port, 'GET', `/api/in/candles?sym=NSE:RELIANCE&interval=1w&from=${from}&to=${to}`)).json<CandlesResponse>().candles;
    expect(w1.length).toBeGreaterThanOrEqual(7);
    for (const w of w1) {
      expect(w[0]).toBe(weekStart(w[0]));
      const days = d1.filter((d) => d[0] >= w[0] && d[0] < w[0] + 7 * 86400);
      expect(w[2]).toBe(Math.max(...days.map((d) => d[2])));
      expect(w[3]).toBe(Math.min(...days.map((d) => d[3])));
    }
  });

  it('returns partial=true when one chunk finally fails, and 502 when nothing could be fetched', async () => {
    const { run, port, mock } = await setup();
    await until(() => run.hub.owner!.ready);
    const to = nowSec();
    mock.failNextCandles(2, 'server'); // first chunk: both attempts fail
    const r = await req(port, 'GET', `/api/in/candles?sym=NSE:RELIANCE&interval=5m&from=${to - 250 * 86400}&to=${to}`);
    expect(r.status).toBe(200);
    const b = r.json<CandlesResponse>();
    expect(b.partial).toBe(true);
    expect(b.candles.length).toBeGreaterThan(1000);

    mock.failNextCandles(1000, 'server');
    const r2 = await req(port, 'GET', `/api/in/candles?sym=NSE:INFY&interval=5m&from=${to - 250 * 86400}&to=${to}`);
    expect(r2.status).toBe(502);
    expect(r2.json<{ error: string }>().error).toBe('upstream_unavailable');
  });

  it('retries broker rate limits with backoff and treats them as rate limits, not as a lost login', async () => {
    const { run, port, mock } = await setup();
    await until(() => run.hub.owner!.ready);
    const to = nowSec();
    mock.failNextCandles(1, 'rate');
    const r = await req(port, 'GET', `/api/in/candles?sym=NSE:SBIN&interval=15m&from=${to - 10 * 86400}&to=${to}`);
    expect(r.status).toBe(200);
    expect(r.json<CandlesResponse>().candles.length).toBeGreaterThan(50);
    expect(mock.stats.logins).toBe(1);
  });

  it('recovers from an expired broker session by logging in again', async () => {
    const { run, port, mock } = await setup();
    await until(() => run.hub.owner!.ready);
    await wait(60); // beyond loginMinGapMs
    mock.revokeAll();
    const to = nowSec();
    const r = await req(port, 'GET', `/api/in/candles?sym=NSE:RELIANCE&interval=15m&from=${to - 5 * 86400}&to=${to}`);
    expect(r.status).toBe(200);
    expect(r.json<CandlesResponse>().candles.length).toBeGreaterThan(20);
    expect(mock.stats.logins).toBe(2);
  });

  it('validates every query parameter', async () => {
    const { run, port } = await setup();
    await until(() => run.hub.owner!.ready);
    const to = nowSec();
    const bad = async (q: string, status: number): Promise<void> => expect((await req(port, 'GET', `/api/in/candles?${q}`)).status).toBe(status);
    await bad(`sym=NSE:RELIANCE&interval=7m&from=${to - 100}&to=${to}`, 400);
    await bad(`sym=nope&interval=5m&from=${to - 100}&to=${to}`, 400);
    await bad(`sym=NSE:DOESNOTEXIST&interval=5m&from=${to - 100}&to=${to}`, 404);
    await bad(`sym=NSE:RELIANCE&interval=5m&from=${to}&to=${to - 100}`, 400);
    await bad(`sym=NSE:RELIANCE&interval=5m&from=abc&to=${to}`, 400);
    await bad(`sym=NSE:RELIANCE&interval=5m&from=-5&to=${to}`, 400);
    await bad(`sym=NSE:RELIANCE&interval=5m&from=1000000000&to=${to}`, 400); // 20+ year span
    await bad(`interval=5m&from=${to - 100}&to=${to}`, 400);
  });

  it('searches the instrument master without a login and validates the query', async () => {
    const { port } = await setup();
    const r = await req(port, 'GET', '/api/in/search?q=rel&limit=5');
    expect(r.status).toBe(200);
    expect(r.json<{ id: string }[]>().map((s) => s.id)).toContain('NSE:RELIANCE');
    expect((await req(port, 'GET', '/api/in/search?q=')).status).toBe(400);
    expect((await req(port, 'GET', '/api/in/search?q=a&limit=999')).status).toBe(400);
    expect((await req(port, 'GET', '/api/in/search?q=' + 'x'.repeat(100))).status).toBe(400);
  });

  it('answers a quote from the broker (cached briefly)', async () => {
    const { run, port, mock } = await setup();
    await until(() => run.hub.owner!.ready);
    const q = (await req(port, 'GET', '/api/in/quote?sym=NSE:RELIANCE')).json<{ ltp: number }>();
    expect(q.ltp).toBeGreaterThan(0);
    await req(port, 'GET', '/api/in/quote?sym=NSE:RELIANCE');
    expect(mock.stats.ltpCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------- (f) unlock gate

describe('shared-feed unlock gate', () => {
  const CODE = 'correct-horse-battery-staple';

  it('keeps data behind the code, issues an HttpOnly cookie and rate-limits guesses', async () => {
    const { run, port } = await setup({ env: { SHARED_FEED_CODE: CODE }, over: { limits: { unlockPerMin: 3 } } });
    await until(() => run.hub.owner!.ready);
    const s = (await req(port, 'GET', '/api/in/session')).json<SessionInfo>();
    expect(s).toMatchObject({ feed: 'unlock_required', needsCode: true });
    const to = Math.floor(Date.now() / 1000);
    const locked = await req(port, 'GET', `/api/in/candles?sym=NSE:RELIANCE&interval=5m&from=${to - 86400}&to=${to}`);
    expect(locked.status).toBe(401);
    expect(locked.json<{ error: string }>().error).toBe('unlock_required');

    expect((await req(port, 'POST', '/api/in/unlock', { body: { code: 'wrong' } })).status).toBe(401);
    expect((await req(port, 'POST', '/api/in/unlock', { body: { code: 12345 } })).status).toBe(401);
    const ok = await req(port, 'POST', '/api/in/unlock', { body: { code: CODE } });
    expect(ok.status).toBe(204);
    const cookie = String(ok.headers['set-cookie']);
    expect(cookie).toMatch(/zt_unlock=/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);
    const jar = cookie.split(';')[0];

    const s2 = (await req(port, 'GET', '/api/in/session', { headers: { cookie: jar } })).json<SessionInfo>();
    expect(s2.feed).toBe('ready');
    const open = await req(port, 'GET', `/api/in/candles?sym=NSE:RELIANCE&interval=15m&from=${to - 3 * 86400}&to=${to}`, { headers: { cookie: jar } });
    expect(open.status).toBe(200);

    // the 4th attempt inside the minute is throttled even with the right code
    expect((await req(port, 'POST', '/api/in/unlock', { body: { code: CODE } })).status).toBe(429);
  });

  it('keeps the live socket locked until the cookie is presented', async () => {
    const { run, port } = await setup({ env: { SHARED_FEED_CODE: CODE } });
    await until(() => run.hub.owner!.ready);
    const locked = await Browser.open(port);
    await locked.waitFor((m) => m.type === 'hello' && m.session.feed === 'unlock_required');
    locked.send(sub('1', 'NSE:RELIANCE'));
    await locked.waitFor((m) => m.type === 'error' && m.code === 'unlock_required' && m.id === '1');
    await wait(120);
    expect(locked.ticks('NSE:RELIANCE').length).toBe(0);

    const jar = String((await req(port, 'POST', '/api/in/unlock', { body: { code: CODE } })).headers['set-cookie']).split(';')[0];
    const open = await Browser.open(port, { cookie: jar });
    open.send(sub('1', 'NSE:RELIANCE'));
    await until(() => open.ticks('NSE:RELIANCE').length >= 2);
  });

  it('rejects a forged or tampered cookie', async () => {
    const { run, port } = await setup({ env: { SHARED_FEED_CODE: CODE, COOKIE_SECRET: 'x'.repeat(24) } });
    await until(() => run.hub.owner!.ready);
    const jar = String((await req(port, 'POST', '/api/in/unlock', { body: { code: CODE } })).headers['set-cookie']).split(';')[0];
    const [name, value] = jar.split('=');
    const parts = value.split('.');
    const forged = `${name}=${parts[0]}.${parts[1]}.${parts[2].slice(0, -2)}AA`;
    expect((await req(port, 'GET', '/api/in/session', { headers: { cookie: forged } })).json<SessionInfo>().feed).toBe('unlock_required');
    const longer = `${name}=${Number(parts[0]) + 99999}.${parts[1]}.${parts[2]}`;
    expect((await req(port, 'GET', '/api/in/session', { headers: { cookie: longer } })).json<SessionInfo>().feed).toBe('unlock_required');
  });
});

// ---------------------------------------------------------------------------------------------- (g) origin + limits

describe('origin and connection limits', () => {
  it('rejects WebSocket upgrades and POSTs from a foreign Origin, accepts same-origin and listed origins', async () => {
    const { port } = await setup({ env: { ALLOWED_ORIGINS: 'https://app.example.test' } });
    await expect(Browser.open(port, { origin: 'https://evil.example' })).rejects.toMatchObject({ status: 403 });
    const same = await Browser.open(port, { origin: `http://127.0.0.1:${port}` });
    await same.waitFor((m) => m.type === 'hello');
    const listed = await Browser.open(port, { origin: 'https://app.example.test' });
    await listed.waitFor((m) => m.type === 'hello');

    expect((await req(port, 'POST', '/api/in/logout', { headers: { origin: 'https://evil.example' }, body: {} })).status).toBe(403);
    expect((await req(port, 'POST', '/api/in/logout', { headers: { origin: 'https://app.example.test' }, body: {} })).status).toBe(204);
  });

  it('answers CORS preflights only for listed origins', async () => {
    const { port } = await setup({ env: { ALLOWED_ORIGINS: 'https://app.example.test' } });
    const ok = await req(port, 'OPTIONS', '/api/in/session', { headers: { origin: 'https://app.example.test', 'access-control-request-method': 'GET' } });
    expect(ok.status).toBe(204);
    expect(ok.headers['access-control-allow-origin']).toBe('https://app.example.test');
    expect(ok.headers['access-control-allow-credentials']).toBe('true');
    const bad = await req(port, 'GET', '/api/in/session', { headers: { origin: 'https://evil.example' } });
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('refuses sockets beyond the per-IP limit and unknown WebSocket paths', async () => {
    const { port } = await setup({ over: { limits: { socketsPerIp: 2 } } });
    await Browser.open(port);
    await Browser.open(port);
    await expect(Browser.open(port)).rejects.toMatchObject({ status: 429 });
    await expect(
      new Promise((_, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/nope`);
        ws.once('unexpected-response', (_r, res) => reject({ status: res.statusCode }));
        ws.once('error', () => {});
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('sets security headers and never leaks a stack trace', async () => {
    const { port } = await setup();
    const r = await req(port, 'GET', '/api/in/nothing');
    expect(r.status).toBe(404);
    expect(r.headers['content-security-policy']).toContain("default-src 'self'");
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['x-powered-by']).toBeUndefined();
    expect(r.text).not.toMatch(/at \w+ \(|node_modules/);
    const big = await req(port, 'POST', '/api/in/unlock', { body: 'x'.repeat(10_000) });
    expect([400, 413]).toContain(big.status);
    expect((await req(port, 'POST', '/api/in/unlock', { body: '{bad json' })).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------------------------- (h) slow consumer

describe('slow consumer protection', () => {
  const host = (): ClientHost => {
    const cfg = loadConfig({} as NodeJS.ProcessEnv);
    return {
      cfg,
      resolve: () => undefined,
      access: () => ({ ok: false, code: 'not_configured', message: 'x' }),
      session: () => ({ mode: 'none', feed: 'not_configured', needsCode: false, marketOpen: false, serverTime: 0 }),
      now: Date.now,
    };
  };
  const fakeTx = (): Transport & { sent: ServerMsg[]; buf: number } => {
    const o = {
      sent: [] as ServerMsg[],
      buf: 0,
      isOpen: () => true,
      buffered: () => o.buf,
      send: (t: string) => void o.sent.push(JSON.parse(t) as ServerMsg),
      close: () => {},
    };
    return o;
  };
  const tick = (n: number): ServerMsg => ({ type: 'tick', sym: 'NSE:X', ltp: n, ts: n });

  it('drops ticks for a backed-up socket (one notice), resumes after it drains, and never affects other sockets', () => {
    const h = host();
    const slowTx = fakeTx();
    const fastTx = fakeTx();
    const slow = new ClientConn(h, slowTx);
    const fast = new ClientConn(h, fastTx);
    const hi = h.cfg.timing.slowHighBytes;
    const lo = h.cfg.timing.slowLowBytes;
    for (let i = 0; i < 5; i++) {
      slow.deliver(tick(i));
      fast.deliver(tick(i));
    }
    slowTx.buf = hi + 1;
    for (let i = 5; i < 15; i++) {
      slow.deliver(tick(i));
      fast.deliver(tick(i));
    }
    expect(fastTx.sent.length).toBe(15); // untouched
    expect(slowTx.sent.filter((m) => m.type === 'tick').length).toBe(5);
    expect(slowTx.sent.filter((m) => m.type === 'error' && m.code === 'slow_consumer').length).toBe(1);
    slowTx.buf = lo + 10; // still above the low-water mark: keep dropping
    slow.deliver(tick(99));
    expect(slowTx.sent.filter((m) => m.type === 'tick').length).toBe(5);
    slowTx.buf = lo - 10; // drained
    slow.deliver(tick(100));
    expect(slowTx.sent.filter((m) => m.type === 'tick').length).toBe(6);
    expect(slow.dropped).toBe(11);
  });

  it('keeps control messages flowing while ticks are being dropped', () => {
    const h = host();
    const tx = fakeTx();
    const c = new ClientConn(h, tx);
    tx.buf = h.cfg.timing.slowHighBytes * 2;
    c.deliver(tick(1));
    c.deliver({ type: 'status', feed: 'reconnecting' });
    expect(tx.sent.some((m) => m.type === 'status')).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------- (i) hostile input

describe('malformed client traffic', () => {
  it('never crashes the hub, answers with errors, and the socket keeps working afterwards', async () => {
    const { run, port } = await setup({ over: { limits: { maxMsgBytes: 512 } } });
    await until(() => run.hub.owner!.ready);
    const b = await Browser.open(port);
    const m = b.mark();
    for (const junk of ['{', 'null', '[]', '"str"', '42', '{"op":"nope"}', '{"op":"sub"}', '{"op":"sub","id":"1","sym":"../../etc","mode":"ltp"}', '{"op":"sub","id":"1","sym":"NSE:RELIANCE","mode":"warp"}', '{"op":"sub","id":"' + 'x'.repeat(100) + '","sym":"NSE:RELIANCE","mode":"ltp"}', '{"op":"unsub"}', '{"op":"ping","t":"x"}', 'x'.repeat(700), '{"op":"sub","id":"1","sym":"NSE:NOPE","mode":"ltp"}']) b.send(junk);
    b.ws.send(Buffer.from([1, 2, 3, 4]), { binary: true });
    await until(() => b.msgs.length - m >= 12, 4000, 'error replies');
    const codes = b.msgs.slice(m).filter((x) => x.type === 'error').map((x) => (x as { code: string }).code);
    expect(codes).toEqual(expect.arrayContaining(['bad_json', 'bad_message', 'unknown_op', 'bad_symbol', 'bad_mode', 'too_large', 'unknown_symbol']));
    expect(b.closed).toBe(false);
    // still healthy
    b.send(sub('ok', 'NSE:RELIANCE'));
    await until(() => b.ticks('NSE:RELIANCE').length >= 2);
    const m3 = b.mark();
    b.send({ op: 'ping', t: 7 });
    expect(await b.waitFor((x) => x.type === 'pong', m3)).toMatchObject({ type: 'pong', t: 7 });
    expect((await req(port, 'GET', '/health')).status).toBe(200);
  });

  it('closes a socket that sends a frame beyond the transport limit', async () => {
    const { port } = await setup({ over: { limits: { maxMsgBytes: 512 } } });
    const b = await Browser.open(port);
    b.send('x'.repeat(5000));
    await until(() => b.closed, 3000, 'close on oversize frame');
    expect((await req(port, 'GET', '/health')).status).toBe(200);
  });

  it('throttles a message flood and eventually disconnects the sender, without hurting others', async () => {
    const { run, port } = await setup({ over: { limits: { msgPerSec: 5 } } });
    await until(() => run.hub.owner!.ready);
    const good = await Browser.open(port);
    good.send(sub('1', 'NSE:RELIANCE'));
    const bad = await Browser.open(port);
    for (let i = 0; i < 700; i++) bad.send({ op: 'ping', t: i });
    await bad.waitFor((m) => m.type === 'error' && m.code === 'rate_limited');
    await until(() => bad.closed, 4000, 'flooder disconnect');
    await until(() => good.ticks('NSE:RELIANCE').length >= 5);
  });
});

// ---------------------------------------------------------------------------------------------- user mode

describe('user mode (Publisher Login)', () => {
  const login = async (mock: MockBroker): Promise<{ jwt: string; feed: string; refresh: string }> => {
    const { totp } = await import('./totp');
    const r = await fetch(`${mock.baseUrl}/rest/auth/angelbroking/user/v1/loginByPassword`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-privatekey': CREDS.apiKey },
      body: JSON.stringify({ clientcode: CREDS.clientCode, password: CREDS.pin, totp: totp(CREDS.totpSecret) }),
    });
    const j = (await r.json()) as { data: { jwtToken: string; feedToken: string; refreshToken: string } };
    return { jwt: j.data.jwtToken, feed: j.data.feedToken, refresh: j.data.refreshToken };
  };

  it('runs the whole redirect → callback → session → live ticks → logout flow, with CSRF binding', async () => {
    const { port, mock } = await setup({ userMode: true });
    const s0 = (await req(port, 'GET', '/api/in/session')).json<SessionInfo>();
    expect(s0).toMatchObject({ mode: 'user', feed: 'login_required', needsCode: false });
    expect(s0.loginUrl).toBe('https://hub.example.test/api/in/login');

    const start = await req(port, 'GET', '/api/in/login');
    expect(start.status).toBe(302);
    const loc = new URL(String(start.headers.location));
    expect(loc.origin + loc.pathname).toBe('https://smartapi.angelbroking.com/publisher-login/');
    expect(loc.searchParams.get('api_key')).toBe(CREDS.apiKey);
    const stateCookie = String(start.headers['set-cookie']).split(';')[0];
    expect(String(start.headers['set-cookie'])).toMatch(/HttpOnly/);
    expect(loc.searchParams.get('state')).toBe(stateCookie.split('=')[1]);

    const t = await login(mock);
    const qs = `auth_token=${t.jwt}&feed_token=${t.feed}&refresh_token=${t.refresh}`;

    // without the CSRF cookie the callback is refused
    const noCookie = await req(port, 'GET', `/api/in/callback?${qs}`);
    expect(String(noCookie.headers.location)).toContain('india_error=bad_state');

    const cb = await req(port, 'GET', `/api/in/callback?${qs}`, { headers: { cookie: stateCookie } });
    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe('/?india=connected');
    const setCookies = ([] as string[]).concat(cb.headers['set-cookie'] ?? []);
    const sid = setCookies.find((c) => c.startsWith('zt_sid='))!;
    expect(sid).toMatch(/HttpOnly/);
    const jar = sid.split(';')[0];
    expect(mock.stats.profileCalls).toBe(1);

    // the state value is single-use
    const replay = await req(port, 'GET', `/api/in/callback?${qs}`, { headers: { cookie: stateCookie } });
    expect(String(replay.headers.location)).toContain('india_error=bad_state');

    expect((await req(port, 'GET', '/api/in/session', { headers: { cookie: jar } })).json<SessionInfo>().feed).toBe('ready');
    const b = await Browser.open(port, { cookie: jar });
    b.send(sub('1', 'NSE:RELIANCE'));
    await until(() => b.ticks('NSE:RELIANCE').length >= 3);
    const to = Math.floor(Date.now() / 1000);
    const c = await req(port, 'GET', `/api/in/candles?sym=NSE:RELIANCE&interval=15m&from=${to - 3 * 86400}&to=${to}`, { headers: { cookie: jar } });
    expect(c.status).toBe(200);
    // another visitor has no access
    expect((await req(port, 'GET', `/api/in/candles?sym=NSE:RELIANCE&interval=15m&from=${to - 3 * 86400}&to=${to}`)).status).toBe(401);

    const out = await req(port, 'POST', '/api/in/logout', { headers: { cookie: jar }, body: {} });
    expect(out.status).toBe(204);
    expect((await req(port, 'GET', '/api/in/session', { headers: { cookie: jar } })).json<SessionInfo>().feed).toBe('login_required');
    await b.waitFor((m) => m.type === 'error' && m.code === 'login_required');
  });

  it('rejects malformed tokens and a failing profile lookup', async () => {
    const { port } = await setup({ userMode: true });
    const start = await req(port, 'GET', '/api/in/login');
    const stateCookie = String(start.headers['set-cookie']).split(';')[0];
    const bad = await req(port, 'GET', '/api/in/callback?auth_token=<script>&feed_token=x', { headers: { cookie: stateCookie } });
    expect(String(bad.headers.location)).toContain('india_error=bad_login');
    const start2 = await req(port, 'GET', '/api/in/login');
    const sc2 = String(start2.headers['set-cookie']).split(';')[0];
    // syntactically fine, but the broker does not know this token -> profile fails
    const noProfile = await req(port, 'GET', '/api/in/callback?auth_token=abcdefghijklmnop&feed_token=abcdefghijklmnop', { headers: { cookie: sc2 } });
    expect(String(noProfile.headers.location)).toContain('india_error=profile_failed');
  });
});

describe('unconfigured hub', () => {
  async function open(extra: Record<string, string> = {}): Promise<{ run: ReturnType<typeof createHub>; port: number }> {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'zt-hub-'));
    const cfg = loadConfig({ PORT: '0', HOST: '127.0.0.1', DATA_DIR: dir, DIST_DIR: path.join(dir, 'x'), INSTRUMENT_MASTER_FILE: path.join(dir, 'missing.json'), ...extra } as NodeJS.ProcessEnv);
    const run = createHub(cfg, { log: silentLogger });
    const port = await run.listen();
    rigs.push({ run, port, dir, mock: { close: async () => {} } as MockBroker });
    return { run, port };
  }

  it('with personal login switched off: says not_configured and refuses subscriptions', async () => {
    const { port } = await open({ PERSONAL_LOGIN: '0' });
    const b = await Browser.open(port);
    await b.waitFor((m) => m.type === 'hello' && m.session.feed === 'not_configured');
    b.send(sub('1', 'NSE:NIFTY'));
    await b.waitFor((m) => m.type === 'error' && m.code === 'not_configured');
    expect((await req(port, 'GET', '/api/in/candles?sym=NSE:NIFTY&interval=5m&from=1700000000&to=1700100000')).status).toBe(503);
    const list = await req(port, 'GET', '/api/in/brokers');
    expect(list.json()).toEqual({ enabled: false, brokers: [] });
    expect((await req(port, 'POST', '/api/in/connect', { body: { broker: 'angel', fields: {} } })).status).toBe(404);
  });

  it('by default offers "connect your broker": login_required, broker list, no secrets in it', async () => {
    const { port } = await open();
    const b = await Browser.open(port);
    await b.waitFor((m) => m.type === 'hello' && m.session.feed === 'login_required' && m.session.personalLogin === true);
    b.send(sub('1', 'NSE:NIFTY'));
    await b.waitFor((m) => m.type === 'error' && m.code === 'login_required');
    expect((await req(port, 'GET', '/api/in/candles?sym=NSE:NIFTY&interval=5m&from=1700000000&to=1700100000')).status).toBe(401);
    const list = (await req(port, 'GET', '/api/in/brokers')).json<{ enabled: boolean; brokers: Array<{ id: string; fields: unknown[] }> }>();
    expect(list.enabled).toBe(true);
    expect(list.brokers.map((x) => x.id)).toContain('angel');
    expect(list.brokers.every((x) => x.fields.length > 0)).toBe(true);
  });
});
