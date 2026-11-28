import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { BarUpdate, Candle, FeedStatus, HistoryRequest, Interval, MarketProvider, Quote, SymbolInfo } from '../types';
import { DataHub, type SeriesEvent } from './hub';
import { SimProvider } from './sim';
import { HubClient, computeIndiaStatus } from './india';
import { ConnectError } from './connect';

const SYM: SymbolInfo = {
  id: 'TEST:X', provider: 'sim', ticker: 'X', name: 'X', exchange: 'T', kind: 'sim', currency: 'USD', tickSize: 0.01, precision: 2,
  session: 'sim24x7', tz: 'UTC', hasTrades: false, hasDepth: false,
};
const c = (t: number, o: number, h: number, l: number, cl: number, v = 10): Candle => ({ t, o, h, l, c: cl, v });

class FakeProvider implements MarketProvider {
  readonly id = 'sim' as const;
  exactBars: boolean;
  hist: Candle[] = [];
  histCalls: HistoryRequest[] = [];
  cb: ((u: BarUpdate) => void) | null = null;
  statusCb: ((s: FeedStatus) => void) | null = null;
  constructor(exact: boolean) {
    this.exactBars = exact;
  }
  async search() { return []; }
  async resolve() { return null; }
  async history(_s: SymbolInfo, _i: Interval, req: HistoryRequest): Promise<Candle[]> {
    this.histCalls.push(req);
    let h = this.hist;
    if (req.before !== undefined) h = h.filter((x) => x.t < req.before!);
    return h.slice(-req.limit).map((x) => ({ ...x }));
  }
  subscribeBars(_s: SymbolInfo, _i: Interval, cb: (u: BarUpdate) => void) { this.cb = cb; return () => { this.cb = null; }; }
  subscribeQuote(_s: SymbolInfo, _cb: (q: Quote) => void) { return () => {}; }
  onStatus(cb: (s: FeedStatus) => void) { this.statusCb = cb; cb({ state: 'live', detail: '', lastTickAt: 0 }); return () => { this.statusCb = null; }; }
  status(): FeedStatus { return { state: 'live', detail: '', lastTickAt: 0 }; }
}

describe('DataHub / ManagedSeries', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('loads history, shares one series between consumers, ref-counts and disposes after a grace period', async () => {
    const p = new FakeProvider(true);
    p.hist = [c(60, 1, 2, 1, 2), c(120, 2, 3, 2, 3)];
    const hub = new DataHub(() => p);
    const a = hub.acquire(SYM, '1m');
    const b = hub.acquire(SYM, '1m');
    expect(a).toBe(b);
    await vi.advanceTimersByTimeAsync(0);
    expect(a.candles.map((x) => x.t)).toEqual([60, 120]);
    expect(p.histCalls.length).toBe(1);
    hub.release(a);
    hub.release(b);
    expect(hub.activeSeriesCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(hub.activeSeriesCount()).toBe(0);
    expect(p.cb).toBeNull();
  });

  it('applies exact bars (replace) and opens new bars', async () => {
    const p = new FakeProvider(true);
    p.hist = [c(60, 1, 2, 1, 2, 5)];
    const hub = new DataHub(() => p);
    const s = hub.acquire(SYM, '1m');
    const events: SeriesEvent[] = [];
    await vi.advanceTimersByTimeAsync(0);
    s.on((e) => events.push(e));
    p.cb!({ candle: c(60, 1, 4, 0.5, 3, 9), isNew: false });
    expect(s.candles[0]).toMatchObject({ h: 4, l: 0.5, c: 3, v: 9 });
    p.cb!({ candle: c(120, 3, 3, 3, 3, 1), isNew: true });
    expect(s.candles.length).toBe(2);
    expect(events.map((e) => e.type)).toEqual(['bar', 'bar']);
    expect((events[1] as { isNew: boolean }).isNew).toBe(true);
  });

  it('merges PARTIAL tick-built bars into a history bar: keeps the historical open, widens h/l, adds volume', async () => {
    const p = new FakeProvider(false);
    p.hist = [c(60, 10, 12, 9, 11, 100)];
    const hub = new DataHub(() => p);
    const s = hub.acquire(SYM, '1m');
    await vi.advanceTimersByTimeAsync(0);
    p.cb!({ candle: c(60, 11.5, 11.5, 11.5, 11.5, 4), isNew: true, partial: true });
    expect(s.candles[0]).toMatchObject({ o: 10, h: 12, l: 9, c: 11.5, v: 104 });
    p.cb!({ candle: c(60, 11.5, 13, 11, 12.5, 10), isNew: false, partial: true });
    expect(s.candles[0]).toMatchObject({ o: 10, h: 13, l: 9, c: 12.5, v: 110 });
  });

  it('buffers updates that arrive while history is loading and applies them afterwards', async () => {
    const p = new FakeProvider(true);
    p.hist = [c(60, 1, 2, 1, 2)];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const orig = p.history.bind(p);
    p.history = async (...a) => { await gate; return orig(...a); };
    const hub = new DataHub(() => p);
    const s = hub.acquire(SYM, '1m');
    p.cb!({ candle: c(120, 2, 2.5, 2, 2.2), isNew: true }); // arrives before history
    expect(s.candles.length).toBe(0);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.candles.map((x) => x.t)).toEqual([60, 120]);
  });

  it('reconciles closed bars with REST after a new bar opens (tick-built providers)', async () => {
    const p = new FakeProvider(false);
    p.hist = [c(60, 10, 11, 9, 10.5, 50)];
    const hub = new DataHub(() => p);
    const s = hub.acquire(SYM, '1m');
    await vi.advanceTimersByTimeAsync(0);
    p.cb!({ candle: c(60, 10.5, 10.9, 10.4, 10.9, 3), isNew: false, partial: true });
    p.cb!({ candle: c(120, 11, 11, 11, 11, 1), isNew: true, partial: true });
    const events: SeriesEvent[] = [];
    s.on((e) => events.push(e));
    // REST now has the authoritative closed bar 60 (higher high than we saw) and the forming bar 120
    p.hist = [c(60, 10, 11.4, 9, 10.9, 61), c(120, 11, 11, 11, 11, 2)];
    await vi.advanceTimersByTimeAsync(4100);
    expect(s.candles[0]).toMatchObject({ h: 11.4, v: 61 });
    expect(events.some((e) => e.type === 'patch')).toBe(true);
  });

  it('loadMore prepends older bars and marks history exhausted when none come back', async () => {
    const p = new FakeProvider(true);
    p.hist = [c(60, 1, 1, 1, 1), c(120, 1, 1, 1, 1), c(180, 1, 1, 1, 1)];
    const hub = new DataHub(() => p);
    const s = hub.acquire(SYM, '1m');
    await vi.advanceTimersByTimeAsync(0);
    s.candles = s.candles.slice(1); // pretend only the newest two are loaded
    const n = await s.loadMore(10);
    expect(n).toBe(1);
    expect(s.candles.map((x) => x.t)).toEqual([60, 120, 180]);
    expect(await s.loadMore(10)).toBe(0);
    expect(s.exhausted).toBe(true);
  });

  it('loads history again once the feed becomes usable after a failure (signed in from "login", or back from "offline")', async () => {
    const p = new FakeProvider(true);
    p.hist = [c(60, 1, 2, 1, 2), c(120, 2, 3, 2, 3)];
    let allow = false;
    const orig = p.history.bind(p);
    p.history = async (...a) => {
      if (!allow) throw new Error('Connect a broker account first.');
      return orig(...a);
    };
    const hub = new DataHub(() => p);
    const s = hub.acquire(SYM, '1m');
    await vi.advanceTimersByTimeAsync(0);
    p.statusCb!({ state: 'login', detail: '', lastTickAt: 0 });
    expect(s.error.value).toMatch(/Connect a broker/);
    expect(s.candles.length).toBe(0);
    // still not signed in: repeated updates do not retry
    allow = true;
    p.statusCb!({ state: 'login', detail: '', lastTickAt: 0 });
    await vi.advanceTimersByTimeAsync(10);
    expect(p.histCalls.length).toBe(0);
    // signed in, market closed → the history appears without a reload by the user
    p.statusCb!({ state: 'closed', detail: '', lastTickAt: 0 });
    await vi.advanceTimersByTimeAsync(10);
    expect(s.error.value).toBeNull();
    expect(s.candles.map((x) => x.t)).toEqual([60, 120]);
    // later status updates do not reload again
    const n = p.histCalls.length;
    p.statusCb!({ state: 'closed', detail: '', lastTickAt: 0 });
    await vi.advanceTimersByTimeAsync(10);
    expect(p.histCalls.length).toBe(n);
  });

  it('does not keep retrying a feed that is usable but refuses history', async () => {
    const p = new FakeProvider(true);
    let calls = 0;
    p.history = async () => {
      calls++;
      throw new Error('broker says no');
    };
    const hub = new DataHub(() => p);
    const s = hub.acquire(SYM, '1m');
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 5; i++) p.statusCb!({ state: 'live', detail: '', lastTickAt: i });
    await vi.advanceTimersByTimeAsync(10);
    expect(calls).toBe(1);
    expect(s.error.value).toMatch(/broker says no/);
  });

  it('repairs missed bars after the provider reports it was offline and is live again', async () => {
    const p = new FakeProvider(true);
    p.hist = [c(60, 1, 2, 1, 2)];
    const hub = new DataHub(() => p);
    const s = hub.acquire(SYM, '1m');
    await vi.advanceTimersByTimeAsync(0);
    p.statusCb!({ state: 'offline', detail: '', lastTickAt: 0 });
    p.hist = [c(60, 1, 2, 1, 2), c(120, 2, 3, 2, 3), c(180, 3, 4, 3, 4)];
    p.statusCb!({ state: 'live', detail: '', lastTickAt: 1 });
    await vi.advanceTimersByTimeAsync(10);
    expect(s.candles.map((x) => x.t)).toEqual([60, 120, 180]);
  });
});

describe('SimProvider', () => {
  it('produces consistent, ascending, sane history for every interval and labels itself simulated', async () => {
    const sim = new SimProvider();
    const sym = (await sim.resolve('SIM:DEMO'))!;
    expect(sim.status().state).toBe('simulated');
    for (const iv of ['1m', '5m', '1h', '4h', '1d', '1w'] as const) {
      const h = await sim.history(sym, iv, { limit: 300 });
      expect(h.length).toBeGreaterThan(5);
      for (let i = 0; i < h.length; i++) {
        const x = h[i];
        expect(x.h).toBeGreaterThanOrEqual(Math.max(x.o, x.c));
        expect(x.l).toBeLessThanOrEqual(Math.min(x.o, x.c));
        if (i) expect(h[i].t).toBeGreaterThan(h[i - 1].t);
      }
    }
  });
  it('is deterministic for the same minute range and supports paging back', async () => {
    const sim = new SimProvider();
    const sym = (await sim.resolve('SIM:VOLATILE'))!;
    const a = await sim.history(sym, '5m', { limit: 100 });
    const older = await sim.history(sym, '5m', { before: a[0].t, limit: 100 });
    expect(older.length).toBe(100);
    expect(older[older.length - 1].t).toBeLessThan(a[0].t);
    const again = await new SimProvider().history(sym, '5m', { before: a[0].t, limit: 100 });
    expect(again).toEqual(older);
  });
});

describe('computeIndiaStatus', () => {
  const base = { socket: 'open' as const, now: Date.UTC(2024, 0, 15, 5, 0, 0), lastTickAt: 0, subs: 1, session24: 'nse' as const, sessionError: false };
  const sess = (feed: 'ready' | 'login_required' | 'unlock_required' | 'error' | 'not_configured', extra = {}) => ({
    mode: 'owner' as const, feed, needsCode: false, marketOpen: true, serverTime: 0, ...extra,
  });
  it('maps session problems to honest states', () => {
    expect(computeIndiaStatus({ ...base, session: null, sessionError: true }).state).toBe('offline');
    expect(computeIndiaStatus({ ...base, session: sess('not_configured') }).state).toBe('offline');
    expect(computeIndiaStatus({ ...base, session: sess('unlock_required') }).state).toBe('login');
    expect(computeIndiaStatus({ ...base, session: sess('login_required') }).state).toBe('login');
    expect(computeIndiaStatus({ ...base, session: sess('ready', { mock: true }) }).state).toBe('simulated');
  });
  it('is live only with a fresh tick during market hours; degrades with age; closed outside hours', () => {
    const s = sess('ready');
    const open = base.now; // 10:30 IST Monday
    expect(computeIndiaStatus({ ...base, session: s, lastTickAt: open - 2000 }).state).toBe('live');
    expect(computeIndiaStatus({ ...base, session: s, lastTickAt: open - 30000 }).state).toBe('delayed');
    expect(computeIndiaStatus({ ...base, session: s, lastTickAt: open - 120000 }).state).toBe('stale');
    expect(computeIndiaStatus({ ...base, session: s, lastTickAt: 0 }).state).toBe('connecting');
    const night = Date.UTC(2024, 0, 15, 14, 0, 0); // 19:30 IST
    expect(computeIndiaStatus({ ...base, now: night, session: s, lastTickAt: night - 1000 }).state).toBe('closed');
    expect(computeIndiaStatus({ ...base, session: s, socket: 'closed' }).state).toBe('offline');
  });
});

describe('computeIndiaStatus with your own broker', () => {
  const base = { socket: 'open' as const, now: Date.UTC(2024, 0, 15, 5, 0, 0), lastTickAt: 0, subs: 1, session24: 'nse' as const, sessionError: false };
  const sess = (extra = {}) => ({ mode: 'none' as const, feed: 'ready' as const, needsCode: false, marketOpen: true, serverTime: 0, personalLogin: true, ...extra });
  it('names the connected broker, and says so when prices are polled (near-live) rather than streamed', () => {
    const t = base.now - 1000;
    const streamed = computeIndiaStatus({ ...base, lastTickAt: t, session: sess({ connected: { broker: 'upstox', name: 'Upstox', label: 'x', feed: 'stream' } }) });
    expect(streamed.state).toBe('live');
    expect(streamed.detail).toContain('Upstox');
    expect(streamed.detail).not.toMatch(/polled/);
    const polled = computeIndiaStatus({ ...base, lastTickAt: t, session: sess({ connected: { broker: 'groww', name: 'Groww', label: 'x', feed: 'polled' } }) });
    expect(polled.state).toBe('live');
    expect(polled.detail).toContain('Groww');
    expect(polled.detail).toMatch(/near-live/);
  });
  it('asks the visitor to connect a broker (not "Angel One") when the hub lets people bring their own', () => {
    const r = computeIndiaStatus({ ...base, session: sess({ feed: 'login_required' }) });
    expect(r.state).toBe('login');
    expect(r.detail).toMatch(/broker/i);
    expect(r.detail).not.toMatch(/Angel/);
  });
});

describe('HubClient: brokers / connect / disconnect', () => {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const session = { mode: 'none', feed: 'login_required', needsCode: false, marketOpen: true, serverTime: 0, personalLogin: true };
  function make(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return handler(url, init);
    }) as unknown as typeof fetch;
    const client = new HubClient({ fetchImpl, location: { protocol: 'http:', host: 'x.test' } });
    return { client, calls };
  }

  it('POSTs the fields as JSON, then refreshes the session; returns the secret-free info', async () => {
    const { client, calls } = make((url) => {
      if (url.endsWith('/api/in/connect')) return json(200, { connected: { broker: 'groww', name: 'Groww', label: 'Groww · API key', feed: 'polled' } });
      if (url.endsWith('/api/in/session')) return json(200, { ...session, feed: 'ready', connected: { broker: 'groww', name: 'Groww', label: 'x' } });
      return json(404, {});
    });
    const c = await client.connect('groww', { apiKey: 'k', totp: '123456' });
    expect(c.name).toBe('Groww');
    const post = calls[0];
    expect(post.url).toBe('/api/in/connect');
    expect(post.init?.method).toBe('POST');
    expect(JSON.parse(String(post.init?.body))).toEqual({ broker: 'groww', fields: { apiKey: 'k', totp: '123456' } });
    expect(calls.some((x) => x.url.endsWith('/api/in/session'))).toBe(true);
    expect(client.session?.connected?.broker).toBe('groww');
  });

  it('turns the hub\'s refusal into a ConnectError with its own words and code', async () => {
    const { client } = make(() => json(401, { error: 'login_rejected', message: 'Kotak did not accept these details.' }));
    const err = await client.connect('kotak', {}).catch((e) => e);
    expect(err).toBeInstanceOf(ConnectError);
    expect(err.rejected).toBe(true);
    expect(err.message).toBe('Kotak did not accept these details.');
    expect(err.status).toBe(401);
  });

  it('reports an unreachable server as a retryable network error, and a non-JSON failure sensibly', async () => {
    const down = new HubClient({ fetchImpl: (async () => { throw new TypeError('Failed to fetch'); }) as unknown as typeof fetch, location: { protocol: 'http:', host: 'x.test' } });
    const e1 = await down.connect('kotak', {}).catch((e) => e);
    expect(e1).toBeInstanceOf(ConnectError);
    expect(e1.retryable).toBe(true);
    const { client } = make(() => new Response('<html>bad gateway</html>', { status: 502 }));
    const e2 = await client.connect('kotak', {}).catch((e) => e);
    expect(e2).toBeInstanceOf(ConnectError);
    expect(e2.status).toBe(502);
    expect(e2.message).toMatch(/502/);
  });

  it('disconnect POSTs and refreshes; brokers() reads the list', async () => {
    const { client, calls } = make((url) => {
      if (url.endsWith('/api/in/brokers')) return json(200, { enabled: true, brokers: [] });
      if (url.endsWith('/api/in/session')) return json(200, session);
      return new Response(null, { status: 204 });
    });
    expect(await client.brokers()).toEqual({ enabled: true, brokers: [] });
    await client.disconnect();
    expect(calls.some((c) => c.url.endsWith('/api/in/disconnect') && c.init?.method === 'POST')).toBe(true);
    expect(client.session?.connected).toBeUndefined();
  });
});
