// Hub core: ties together the instrument master, the broker REST client, the candle service, the owner/user sessions, the
// shared live feeds and the browser sockets. The HTTP layer (http.ts) and the process entry point (index.ts) sit on top.

import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { createHash } from 'node:crypto';
import { HUB_WS_PATH, type BrokerInfo, type CandlesResponse, type ConnectedInfo, type HubFeedState, type HubSymbol, type OpenInterestSnapshot, type QuoteResponse, type SessionInfo } from '../shared/protocol';
import { AngelRest } from './angel/rest';
import { AngelCandleBackend, CandleService, type TokenSource } from './angel/candles';
import { InstrumentMaster, SYM_RE, type InstrumentRecord } from './angel/instruments';
import { isClientInterval, type ClientInterval } from './angel/limits';
import { UpstreamWs, type UpstreamEvents } from './angel/ws';
import { BrokerError } from './brokers/errors';
import { fetchAngelOpenInterest } from './brokers/angel';
import { FieldError, validateFields } from './brokers/fields';
import { OptionBaseline } from './brokers/oi';
import { brokerInfos, getBroker } from './brokers/registry';
import { fetchForexLiveQuote, ForexCandleBackend, resolveForex, searchForex, type ForexQuote } from './brokers/forex';
import {
  fetchWorldLiveQuote,
  resolveWorldLive,
  resolveWorldSync,
  searchWorld,
  WorldCandleBackend,
  type WorldQuote,
  type WorldSymbolMeta,
} from './brokers/world';
import { toHubSymbol } from './brokers/symbols';
import { MasterCache, type BrokerLink, type CandleBackend, type ConnectContext, type SymbolMaster, type UpstreamLike } from './brokers/types';
import { fetchYahooQuote, FreeSymbolMaster, makeYahooUpstream, toYahooSymbol, YahooCandleBackend } from './brokers/yahoo';
import { COOKIE_PERSONAL, PersonalSession, PersonalSessions } from './personal';
import { COOKIE_SID, COOKIE_UNLOCK, OwnerAuth, UnlockGate, UserSession, UserSessions, parseCookies } from './auth';
import { ClientConn, type Access, type ClientHost, type Transport } from './clients';
import type { HubConfig } from './config';
import { Feed } from './feed';
import { clientIp, ConcurrencyLimiter, WindowLimiter } from './util/ip';
import { TtlLru } from './util/lru';
import { consoleLogger, registerSecret, safeText, type Logger } from './util/log';
import { totp as makeTotp } from './totp';
import { isMarketOpen } from './util/time';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface HubDeps {
  log?: Logger;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** who is asking (derived from cookies) */
export interface Identity {
  unlocked: boolean;
  session?: UserSession;
  /** the visitor's own broker login ("bring your own broker") */
  personal?: PersonalSession;
}

export interface FeedAccess {
  state: HubFeedState;
  message?: string;
  tokens?: TokenSource;
  feed?: Feed;
  personal?: PersonalSession;
  free?: boolean;
}

/** either kind of per-visitor session (Angel publisher login or own broker login) */
type AnySession = UserSession | PersonalSession;

const MIN_FROM = 946_684_800; // 2000-01-01
const MAX_SPAN_SEC = 20 * 365 * 86_400;

export class Hub implements ClientHost {
  readonly log: Logger;
  readonly now: () => number;
  readonly master: InstrumentMaster;
  readonly rest: AngelRest;
  readonly candleService: CandleService;
  readonly gate: UnlockGate;
  readonly owner?: OwnerAuth;
  readonly sessions: UserSessions;
  readonly personal: PersonalSessions;
  private readonly masters: MasterCache;
  private readonly fetchImpl: typeof fetch;
  private readonly connectIpLimit: WindowLimiter;
  private readonly connectAccountLimit: WindowLimiter;
  private readonly freeFeed?: Feed;
  private readonly freeMaster: FreeSymbolMaster;
  private readonly yahooCandles: YahooCandleBackend;
  private readonly fxCandlesBackend: ForexCandleBackend;
  private readonly fxQuotes: TtlLru<ForexQuote>;
  private readonly fxPrevClose = new Map<string, { v: number; at: number }>();
  private readonly worldCandlesBackend: WorldCandleBackend;
  private readonly worldQuotes: TtlLru<WorldQuote>;
  private readonly worldPrevClose = new Map<string, { v: number; at: number }>();
  private readonly ownerFeed?: Feed;
  private readonly userFeeds = new Map<string, Feed>();
  private readonly userFeedTimers = new Map<string, NodeJS.Timeout>();
  private readonly clients = new Map<ClientConn, { ws: WebSocket; ip: string; pongOk: boolean }>();
  private readonly wss: WebSocketServer;
  private readonly perIp: ConcurrencyLimiter;
  private readonly quotes: TtlLru<QuoteResponse>;
  private readonly oiSnapshots: TtlLru<OpenInterestSnapshot>;
  private readonly ownerOiBaseline = new OptionBaseline();
  private timers: NodeJS.Timeout[] = [];
  private lastMarketOpen: boolean;
  private closed = false;
  /** resolves when the first instrument-master load attempt settled (tests await it) */
  readonly ready: Promise<void>;

  constructor(
    readonly cfg: HubConfig,
    deps: HubDeps = {},
  ) {
    this.log = deps.log ?? consoleLogger;
    this.now = deps.now ?? Date.now;
    this.fetchImpl = deps.fetchImpl ?? ((...a) => fetch(...a));
    this.rest = new AngelRest(cfg, deps.fetchImpl);
    this.master = new InstrumentMaster({
      url: cfg.instrumentMasterUrl,
      file: cfg.instrumentMasterFile,
      dataDir: cfg.dataDir,
      timeoutMs: cfg.timing.instrumentTimeoutMs,
      refreshMs: cfg.timing.instrumentRefreshMs,
      log: this.log,
      fetchImpl: deps.fetchImpl,
    });
    this.candleService = new CandleService(cfg, this.log, this.now);
    // without COOKIE_SECRET the cookie key is derived from the owner credentials, so unlock cookies survive a restart
    const cookieKey = cfg.cookieSecret ?? (cfg.owner ? `${cfg.owner.apiKey}|${cfg.owner.clientCode}|${cfg.owner.totpSecret}` : undefined);
    this.gate = new UnlockGate(cfg.sharedFeedCode, cookieKey, cfg.timing.unlockTtlMs, this.now);
    this.sessions = new UserSessions(cfg, this.now, (s, why) => this.onSessionInvalid(s, why));
    this.personal = new PersonalSessions(cfg, this.now, (s, why) => this.onSessionInvalid(s, why));
    this.masters = new MasterCache(this.now);
    this.connectIpLimit = new WindowLimiter(cfg.limits.connectPerMin, 60_000, this.now);
    this.connectAccountLimit = new WindowLimiter(cfg.limits.connectPerAccount10Min, 10 * 60_000, this.now);
    this.perIp = new ConcurrencyLimiter(cfg.limits.socketsPerIp);
    this.quotes = new TtlLru<QuoteResponse>(500, this.now);
    this.oiSnapshots = new TtlLru<OpenInterestSnapshot>(100, this.now);
    this.lastMarketOpen = isMarketOpen(this.now());
    this.freeMaster = new FreeSymbolMaster(this.master);
    this.yahooCandles = new YahooCandleBackend(this.fetchImpl, this.now);
    this.fxCandlesBackend = new ForexCandleBackend(this.fetchImpl, this.now);
    this.fxQuotes = new TtlLru<ForexQuote>(200, this.now);
    this.worldCandlesBackend = new WorldCandleBackend(this.fetchImpl, this.now);
    this.worldQuotes = new TtlLru<WorldQuote>(200, this.now);

    if (cfg.mode === 'owner') {
      this.owner = new OwnerAuth(cfg, this.rest, this.log, this.now);
      const owner = this.owner;
      this.ownerFeed = new Feed(cfg, this.log, (events) => new UpstreamWs({ cfg, log: this.log, tokens: () => owner.get(), now: this.now, events }), (r) => owner.invalidate(r), this.now);
    } else if (cfg.mode === 'none' && cfg.freeIndiaFeed) {
      this.freeFeed = new Feed(
        cfg,
        this.log,
        (events) => makeYahooUpstream(cfg, this.log, this.fetchImpl, this.freeMaster, events, this.now),
        () => {},
        this.now,
      );
    }
    this.wss = new WebSocketServer({ noServer: true, maxPayload: Math.max(1024, cfg.limits.maxMsgBytes * 2), perMessageDeflate: false });
    this.ready = this.master.start().catch(() => {});
    this.owner?.start();

    const every = (ms: number, fn: () => void): void => {
      const t = setInterval(fn, ms);
      t.unref?.();
      this.timers.push(t);
    };
    every(cfg.timing.marketCheckMs, () => this.checkMarket());
    every(cfg.timing.clientPingMs, () => this.pingClients());
    every(60_000, () => this.sweepSessions());
  }

  // ------------------------------------------------------------------------------------------------ identity & access

  identityFromHeaders(cookieHeader: string | undefined): Identity {
    const c = parseCookies(cookieHeader);
    const unlocked = this.gate.verify(c[COOKIE_UNLOCK]);
    const session = this.sessions.get(c[COOKIE_SID]);
    const personal = this.personal.get(c[COOKIE_PERSONAL]);
    return { unlocked, session, personal };
  }

  feedAccess(id: Identity): FeedAccess {
    // the visitor's own broker login always wins: it is theirs, so it needs no unlock code and uses nobody else's session
    if (id.personal && !id.personal.expired) return { state: 'ready', personal: id.personal, feed: this.feedForSession(id.personal) };
    switch (this.cfg.mode) {
      case 'none':
        if (this.freeFeed) return { state: 'ready', free: true, feed: this.freeFeed };
        if (this.cfg.personalLogin) return { state: 'login_required' };
        return { state: 'not_configured', message: 'Indian live data is not configured on this server.' };
      case 'owner': {
        if (this.gate.enabled && !id.unlocked) return { state: 'unlock_required' };
        const o = this.owner!;
        if (!o.ready) return { state: 'error', message: o.state === 'error' ? `Broker login failed: ${o.message ?? 'unknown error'}` : 'Signing in to the broker…' };
        return { state: 'ready', tokens: o, feed: this.ownerFeed };
      }
      case 'user': {
        const s = id.session;
        if (!s || s.expired) return { state: 'login_required' };
        return { state: 'ready', tokens: s, feed: this.feedForSession(s) };
      }
    }
  }

  sessionInfo(id: Identity): SessionInfo {
    const a = this.feedAccess(id);
    const now = this.now();
    const info: SessionInfo = {
      mode: this.cfg.mode,
      feed: a.state,
      needsCode: this.cfg.mode === 'owner' && this.gate.enabled,
      marketOpen: isMarketOpen(now),
      serverTime: now,
    };
    if (this.cfg.mode === 'user') info.loginUrl = (this.cfg.publicBaseUrl ?? '') + '/api/in/login';
    if (this.cfg.personalLogin) info.personalLogin = true;
    if (a.free) info.freeTier = true;
    if (id.personal && !id.personal.expired) info.connected = this.connectedInfo(id.personal);
    if (a.message) info.message = a.message;
    if (this.cfg.mock) info.mock = true;
    return info;
  }

  // ------------------------------------------------------------------------------------------------ REST-ish operations

  /** the visitor's own broker login, if it is still alive */
  private personalOf(id: Identity): PersonalSession | undefined {
    return id.personal && !id.personal.expired ? id.personal : undefined;
  }

  /** the symbol list that belongs to this visitor: their own broker's when connected, otherwise the free/shared list */
  private masterFor(p: PersonalSession | undefined): SymbolMaster {
    if (p) return p.link.master;
    return this.freeFeed ? this.freeMaster : this.master;
  }

  search(id: Identity, q: string, limit: number): HubSymbol[] {
    return this.masterFor(this.personalOf(id)).search(q, limit);
  }

  private needReady(id: Identity): FeedAccess {
    const a = this.feedAccess(id);
    if (a.state === 'ready' && (a.tokens || a.personal || a.free)) return a;
    const status = a.state === 'unlock_required' || a.state === 'login_required' ? 401 : 503;
    const loginText = this.cfg.mode === 'user' ? 'Connect your Angel One account first.' : 'Connect a broker account first.';
    throw new HttpError(status, a.state, a.message ?? (a.state === 'unlock_required' ? 'Enter the access code first.' : a.state === 'login_required' ? loginText : 'Feed not available.'));
  }

  private resolveSym(sym: string, p?: PersonalSession): InstrumentRecord {
    if (!SYM_RE.test(sym)) throw new HttpError(400, 'bad_symbol', 'invalid symbol');
    const rec = this.masterFor(p).resolve(sym);
    if (!rec) throw new HttpError(404, 'unknown_symbol', 'symbol not found');
    return rec;
  }

  async candles(id: Identity, sym: string, interval: string, from: number, to: number): Promise<CandlesResponse> {
    const rec = this.resolveSym(sym, this.personalOf(id));
    if (!isClientInterval(interval)) throw new HttpError(400, 'bad_interval', 'unsupported interval');
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < MIN_FROM || to <= from) throw new HttpError(400, 'bad_range', 'invalid time range');
    if (to - from > MAX_SPAN_SEC) throw new HttpError(400, 'bad_range', 'time range too large');
    const a = this.needReady(id);
    const backend: CandleBackend = a.personal ? a.personal.link.candles : a.free ? this.yahooCandles : new AngelCandleBackend(this.cfg, this.rest, a.tokens!);
    try {
      const res = await this.candleService.get(backend, rec, interval as ClientInterval, from, to);
      // all chunks failed: say so instead of returning an empty list that looks like "no data"
      if (res.partial && res.candles.length === 0) throw new HttpError(502, 'upstream_unavailable', 'The broker did not return candles. Try again shortly.');
      return res;
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (e instanceof BrokerError && e.kind === 'bad_request') throw new HttpError(400, 'broker_required', e.message);
      if (e instanceof BrokerError && e.kind === 'auth') {
        if (a.personal) throw new HttpError(401, 'login_required', 'Your broker login ended. Connect again.');
        throw new HttpError(503, 'error', 'Broker session is being renewed — retry in a moment.');
      }
      this.log.warn('candles failed', { sym, interval, err: safeText(e, 120) });
      throw new HttpError(502, 'upstream_unavailable', 'The broker did not return candles.');
    }
  }

  async quote(id: Identity, sym: string): Promise<QuoteResponse> {
    const rec = this.resolveSym(sym, this.personalOf(id));
    const a = this.needReady(id);
    const key = `${a.personal ? a.personal.link.broker : a.free ? 'yahoo' : 'angel'}|${rec.id}`;
    const hit = this.quotes.get(key);
    if (hit) return hit;
    try {
      let ltp: number;
      let prevClose: number | undefined;
      if (a.personal) {
        ltp = await a.personal.link.ltp(rec); // the adapter paces its own REST calls
      } else if (a.free) {
        const ysym = toYahooSymbol(rec);
        if (!ysym) throw new HttpError(400, 'broker_required', 'Futures and commodities require a connected broker.');
        await this.yahooCandles.pace();
        const yq = await fetchYahooQuote(this.fetchImpl, ysym);
        ltp = yq.ltp;
        prevClose = yq.prevClose;
      } else {
        const tokens = a.tokens!;
        await tokens.bucket.take();
        ltp = await this.rest.ltp(await tokens.get(), rec);
      }
      const q: QuoteResponse = { sym: rec.id, ltp, ts: this.now(), ...(prevClose ? { prevClose } : {}) };
      this.quotes.set(key, q, this.cfg.timing.quoteTtlMs);
      return q;
    } catch (e) {
      if (e instanceof BrokerError && e.kind === 'auth') {
        if (a.personal) {
          a.personal.invalidate('quote auth failure');
          throw new HttpError(401, 'login_required', 'Your broker login ended. Connect again.');
        }
        a.tokens!.invalidate('quote auth failure');
        throw new HttpError(503, 'error', 'Broker session is being renewed — retry in a moment.');
      }
      throw new HttpError(502, 'upstream_unavailable', 'The broker did not return a quote.');
    }
  }

  async openInterest(id: Identity, sym: string, expiry?: string, maxStrikes?: number): Promise<OpenInterestSnapshot> {
    if (expiry !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(expiry)) {
      throw new HttpError(400, 'bad_query', 'expiry must be YYYY-MM-DD');
    }
    const personal = this.personalOf(id);
    if (!personal) {
      const a = this.feedAccess(id);
      if (a.state === 'ready' && a.tokens) {
        const rec = this.resolveSym(sym, undefined);
        const key = `${this.cfg.mode}|${rec.id}|${expiry ?? 'nearest'}|${maxStrikes ?? 'def'}`;
        const hit = this.oiSnapshots.get(key);
        if (hit) return hit;
        try {
          const snap = await fetchAngelOpenInterest({
            rest: this.rest,
            src: a.tokens,
            rec,
            master: this.master,
            baseline: this.ownerOiBaseline,
            now: this.now,
            fetchImpl: this.fetchImpl,
            requestedExpiry: expiry,
            maxStrikes,
          });
          this.oiSnapshots.set(key, snap, 5_000);
          return snap;
        } catch (e) {
          if (e instanceof BrokerError && e.kind === 'auth') {
            a.tokens.invalidate('oi auth failure');
            throw new HttpError(503, 'error', 'Broker session is being renewed — retry in a moment.');
          }
          if (e instanceof BrokerError && e.kind === 'bad_request') {
            throw new HttpError(400, 'oi_unavailable', e.message);
          }
          throw new HttpError(502, 'upstream_unavailable', e instanceof Error ? safeText(e.message, 120) : 'Option chain data is currently unavailable.');
        }
      }
      throw new HttpError(400, 'broker_required', 'Option Chain Open Interest requires a connected Indian broker (Angel One, Kotak Neo, Upstox, or Groww).');
    }
    if (!personal.link.openInterest) {
      throw new HttpError(400, 'oi_unsupported', `Connected broker (${personal.link.broker}) does not expose Option Chain Open Interest here.`);
    }
    const rec = this.resolveSym(sym, personal);
    const key = `${personal.id}|${rec.id}|${expiry ?? 'nearest'}|${maxStrikes ?? 'def'}`;
    const hit = this.oiSnapshots.get(key);
    if (hit) return hit;
    try {
      const snap = await personal.link.openInterest(rec, expiry, maxStrikes);
      this.oiSnapshots.set(key, snap, 5_000);
      return snap;
    } catch (e) {
      if (e instanceof BrokerError) {
        if (e.kind === 'auth') {
          personal.invalidate('oi auth failure');
          throw new HttpError(401, 'login_required', 'Your broker login ended. Connect again.');
        }
        if (e.kind === 'bad_request') {
          throw new HttpError(400, 'oi_unavailable', e.message);
        }
      }
      this.log.warn('openInterest failed', { sym, expiry, err: safeText(e, 120) });
      throw new HttpError(502, 'upstream_unavailable', e instanceof Error ? safeText(e.message, 120) : 'Option chain data is currently unavailable.');
    }
  }

  // ------------------------------------------------------------------------------------------------ Forex (public Swissquote + Yahoo)

  fxSearch(q: string, limit: number): HubSymbol[] {
    return searchForex(q, limit);
  }

  fxResolve(sym: string): HubSymbol {
    const rec = resolveForex(sym);
    if (!rec) throw new HttpError(404, 'unknown_symbol', 'symbol not found');
    return toHubSymbol(rec);
  }

  async fxCandles(sym: string, interval: string, from: number, to: number): Promise<CandlesResponse> {
    const rec = resolveForex(sym);
    if (!rec) throw new HttpError(404, 'unknown_symbol', 'symbol not found');
    if (!isClientInterval(interval)) throw new HttpError(400, 'bad_interval', 'unsupported interval');
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < MIN_FROM || to <= from) throw new HttpError(400, 'bad_range', 'invalid time range');
    if (to - from > MAX_SPAN_SEC) throw new HttpError(400, 'bad_range', 'time range too large');
    try {
      const res = await this.candleService.get(this.fxCandlesBackend, rec, interval as ClientInterval, from, to);
      if (res.partial && res.candles.length === 0) throw new HttpError(502, 'upstream_unavailable', 'Forex history is unavailable right now.');
      return res;
    } catch (e) {
      if (e instanceof HttpError) throw e;
      this.log.warn('fx candles failed', { sym, interval, err: safeText(e, 120) });
      throw new HttpError(502, 'upstream_unavailable', 'Could not load Forex candles.');
    }
  }

  async fxQuote(sym: string): Promise<ForexQuote> {
    const rec = resolveForex(sym);
    if (!rec) throw new HttpError(404, 'unknown_symbol', 'symbol not found');
    const hit = this.fxQuotes.get(rec.id);
    if (hit) return hit;
    try {
      const q = await fetchForexLiveQuote(this.fetchImpl, rec, this.fxPrevClose, this.now);
      this.fxQuotes.set(rec.id, q, 1_200);
      return q;
    } catch {
      throw new HttpError(502, 'upstream_unavailable', 'Could not fetch Forex quote.');
    }
  }

  async fxQuotesBatch(syms: string[]): Promise<{ quotes: ForexQuote[] }> {
    const list = syms.slice(0, 30);
    const out: ForexQuote[] = [];
    for (let i = 0; i < list.length; i += 6) {
      const chunk = list.slice(i, i + 6);
      const settled = await Promise.allSettled(chunk.map((s) => this.fxQuote(s)));
      for (const r of settled) if (r.status === 'fulfilled') out.push(r.value);
    }
    return { quotes: out };
  }

  // ------------------------------------------------------------------------------------------------ US & World markets (Yahoo Finance)

  async worldSearch(q: string, limit: number): Promise<WorldSymbolMeta[]> {
    return searchWorld(this.fetchImpl, q, limit);
  }

  async worldResolve(sym: string): Promise<WorldSymbolMeta> {
    const meta = await resolveWorldLive(this.fetchImpl, sym);
    if (!meta) throw new HttpError(404, 'unknown_symbol', 'symbol not found');
    return meta;
  }

  async worldCandles(sym: string, interval: string, from: number, to: number): Promise<CandlesResponse> {
    const resolved = resolveWorldSync(sym);
    if (!resolved) throw new HttpError(404, 'unknown_symbol', 'symbol not found');
    if (!isClientInterval(interval)) throw new HttpError(400, 'bad_interval', 'unsupported interval');
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < MIN_FROM || to <= from) throw new HttpError(400, 'bad_range', 'invalid time range');
    if (to - from > MAX_SPAN_SEC) throw new HttpError(400, 'bad_range', 'time range too large');
    try {
      const res = await this.candleService.get(this.worldCandlesBackend, resolved.rec, interval as ClientInterval, from, to);
      if (res.partial && res.candles.length === 0) throw new HttpError(502, 'upstream_unavailable', 'Market history is unavailable right now.');
      return res;
    } catch (e) {
      if (e instanceof HttpError) throw e;
      this.log.warn('world candles failed', { sym, interval, err: safeText(e, 120) });
      throw new HttpError(502, 'upstream_unavailable', 'Could not load global market candles.');
    }
  }

  async worldQuote(sym: string): Promise<WorldQuote> {
    const resolved = resolveWorldSync(sym);
    if (!resolved) throw new HttpError(404, 'unknown_symbol', 'symbol not found');
    const hit = this.worldQuotes.get(resolved.rec.id);
    if (hit) return hit;
    try {
      const q = await fetchWorldLiveQuote(this.fetchImpl, resolved.rec, this.worldPrevClose, this.now);
      this.worldQuotes.set(resolved.rec.id, q, 2_000);
      return q;
    } catch {
      throw new HttpError(502, 'upstream_unavailable', 'Could not fetch global market quote.');
    }
  }

  async worldQuotesBatch(syms: string[]): Promise<{ quotes: WorldQuote[] }> {
    const list = syms.slice(0, 30);
    const out: WorldQuote[] = [];
    for (let i = 0; i < list.length; i += 6) {
      const chunk = list.slice(i, i + 6);
      const settled = await Promise.allSettled(chunk.map((s) => this.worldQuote(s)));
      for (const r of settled) if (r.status === 'fulfilled') out.push(r.value);
    }
    return { quotes: out };
  }

  // ------------------------------------------------------------------------------------------------ own broker login ("bring your own broker")

  /** what the browser may know about its own broker login — never a secret */
  connectedInfo(p: PersonalSession): ConnectedInfo {
    const def = getBroker(p.link.broker);
    const info: ConnectedInfo = { broker: p.link.broker, name: def?.info.name ?? p.link.broker, label: p.link.label };
    const end = this.personal.endOf(p);
    if (Number.isFinite(end)) info.expiresAt = end;
    if (def) info.feed = def.info.feed;
    if (p.link.feedNote) info.feedNote = p.link.feedNote;
    return info;
  }

  brokerList(): BrokerInfo[] {
    return brokerInfos();
  }

  private connectContext(): ConnectContext {
    return { cfg: this.cfg, log: this.log, fetchImpl: this.fetchImpl, now: this.now, masters: this.masters, angelMaster: this.master };
  }

  /**
   * Log in to a broker with the visitor's own details. The details live only in this call and in the broker adapter's closure
   * (tokens, not the original PIN / MPIN); they are never written to disk and never logged.
   */
  async connectBroker(ip: string, body: unknown, previous?: PersonalSession): Promise<PersonalSession> {
    if (!this.cfg.personalLogin) throw new HttpError(404, 'not_found', 'Connecting your own broker is switched off on this server.');
    if (!this.connectIpLimit.hit('c|' + ip)) throw new HttpError(429, 'rate_limited', 'Too many connection attempts. Wait a minute and try again.');
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'bad_request', 'Expected { broker, fields }.');
    const b = body as { broker?: unknown; fields?: unknown };
    const def = getBroker(b.broker);
    if (!def) throw new HttpError(400, 'unknown_broker', 'Unknown broker.');
    let fields: Record<string, string>;
    try {
      fields = validateFields(def.info, b.fields);
    } catch (e) {
      if (e instanceof FieldError) throw new HttpError(400, 'bad_fields', e.message);
      throw e;
    }
    // A `totp` field may carry the authenticator SECRET instead of a 6-digit code (non-browser clients; the web app derives the code itself
    // and sends only digits). Turn it into this minute's code here, and keep the secret out of every log.
    for (const f of def.info.fields) {
      const v = fields[f.key];
      if (f.kind !== 'totp' || !v || /^\d{6}$/.test(v)) continue;
      registerSecret(v);
      try {
        fields[f.key] = makeTotp(v, this.now() / 1000);
      } catch {
        throw new HttpError(400, 'bad_fields', `${f.label} must be a 6-digit code or the authenticator secret.`);
      }
    }
    // Per-account throttle (guessing a PIN / MPIN for one account from many IPs). The key is a hash, so no identifier is kept.
    const who = fields.clientCode ?? fields.ucc ?? fields.mobile ?? fields.apiKey ?? fields.token ?? '';
    const acct = createHash('sha256').update(`${def.info.id}|${who}`).digest('hex').slice(0, 32);
    if (!this.connectAccountLimit.hit('a|' + acct)) throw new HttpError(429, 'rate_limited', 'Too many attempts for this account. Wait a few minutes — repeated wrong details can lock your broker account.');
    for (const f of def.info.fields) if ((f.kind === 'secret' || f.kind === 'totp') && fields[f.key]) registerSecret(fields[f.key]);

    let link: BrokerLink;
    try {
      link = await def.connect(fields, this.connectContext());
    } catch (e) {
      if (e instanceof BrokerError) {
        // adapter messages are written secret-free; safeText is a second net
        if (e.kind === 'auth') throw new HttpError(401, 'login_rejected', safeText(e.message, 200));
        if (e.kind === 'bad_request') throw new HttpError(400, 'broker_refused', safeText(e.message, 200));
        if (e.kind === 'rate') throw new HttpError(429, 'broker_rate_limited', `${def.info.name} is limiting requests. Wait a minute and try again.`);
        this.log.warn('broker connect failed', { broker: def.info.id, kind: e.kind, err: safeText(e, 120) });
        throw new HttpError(502, 'broker_unreachable', `Could not reach ${def.info.name}. Try again shortly.`);
      }
      this.log.warn('broker connect crashed', { broker: def.info.id, err: safeText(e, 120) });
      throw new HttpError(502, 'broker_unreachable', `Could not sign in to ${def.info.name}.`);
    }
    const session = this.personal.create(link);
    if (!session) {
      link.close();
      throw new HttpError(503, 'busy', 'The hub is full right now. Try again later.');
    }
    link.onInvalid = (why) => session.invalidate(why);
    if (previous && previous.id !== session.id) {
      this.closeSessionFeed(previous.id, 'login_required', 'You connected a different broker.');
      this.personal.drop(previous.id);
    }
    this.log.info('broker connected', { broker: def.info.id });
    return session;
  }

  disconnect(id: Identity): void {
    const p = id.personal;
    if (!p) return;
    this.closeSessionFeed(p.id, 'login_required', 'You disconnected your broker.');
    this.personal.drop(p.id);
  }

  // ------------------------------------------------------------------------------------------------ publisher login (user mode)

  beginLogin(): { redirect: string; state: string } {
    const p = this.cfg.publisher;
    if (this.cfg.mode !== 'user' || !p) throw new HttpError(404, 'not_found', 'Publisher login is not enabled.');
    const state = this.sessions.newState();
    if (!state) throw new HttpError(503, 'busy', 'Too many login attempts right now.');
    const u = new URL(p.loginUrl);
    u.searchParams.set('api_key', p.apiKey);
    u.searchParams.set('state', state);
    return { redirect: u.toString(), state };
  }

  async completeLogin(q: Record<string, unknown>, cookieState: string | undefined): Promise<UserSession> {
    const p = this.cfg.publisher;
    if (this.cfg.mode !== 'user' || !p) throw new HttpError(404, 'not_found', 'Publisher login is not enabled.');
    if (!this.sessions.consumeState(cookieState)) throw new HttpError(400, 'bad_state', 'Login expired — start again.');
    if (typeof q.state === 'string' && q.state !== cookieState) throw new HttpError(400, 'bad_state', 'Login state mismatch.');
    const tok = (k: string): string => {
      const v = q[k];
      if (typeof v !== 'string' || !/^[A-Za-z0-9._~+/=-]{10,4096}$/.test(v)) throw new HttpError(400, 'bad_login', 'The broker did not return a valid login.');
      return v;
    };
    const jwt = tok('auth_token');
    const feed = tok('feed_token');
    const refresh = typeof q.refresh_token === 'string' && /^[A-Za-z0-9._~+/=-]{10,4096}$/.test(q.refresh_token) ? q.refresh_token : '';
    let clientCode: string;
    try {
      clientCode = (await this.rest.profile(p.apiKey, jwt)).clientCode;
    } catch (e) {
      this.log.warn('publisher login: profile lookup failed', { err: safeText(e, 120) });
      throw new HttpError(502, 'profile_failed', 'Could not read your Angel One profile.');
    }
    const s = this.sessions.create({ jwt, refresh, feed, apiKey: p.apiKey, clientCode, at: this.now() });
    if (!s) throw new HttpError(503, 'busy', 'The hub is full right now. Try again later.');
    return s;
  }

  logout(id: Identity): void {
    const s = id.session;
    if (!s) return;
    this.closeSessionFeed(s.id, 'login_required', 'You signed out.');
    this.sessions.drop(s.id);
  }

  // ------------------------------------------------------------------------------------------------ user feeds

  private feedForSession(s: AnySession): Feed {
    let f = this.userFeeds.get(s.id);
    if (!f || f.isClosed) {
      const make = (events: UpstreamEvents): UpstreamLike =>
        s instanceof PersonalSession ? s.link.makeUpstream(events) : new UpstreamWs({ cfg: this.cfg, log: this.log, tokens: () => s.get(), now: this.now, events });
      f = new Feed(this.cfg, this.log, make, (why) => s.invalidate(why), this.now);
      this.userFeeds.set(s.id, f);
    }
    const t = this.userFeedTimers.get(s.id);
    if (t) {
      clearTimeout(t);
      this.userFeedTimers.delete(s.id);
    }
    return f;
  }

  private closeSessionFeed(sid: string, code: string, message: string): void {
    const f = this.userFeeds.get(sid);
    this.userFeeds.delete(sid);
    const t = this.userFeedTimers.get(sid);
    if (t) clearTimeout(t);
    this.userFeedTimers.delete(sid);
    if (f) {
      f.broadcast({ type: 'error', code, message });
      f.broadcast({ type: 'status', feed: 'down', detail: message });
      f.close();
    }
    for (const [c] of this.clients) {
      if (c.sessionId === sid || c.personalId === sid) c.feed = null;
    }
  }

  private onSessionInvalid(s: AnySession, why: string): void {
    this.log.info('user session ended', { why: safeText(why, 60) });
    if (s instanceof PersonalSession) {
      const name = getBroker(s.link.broker)?.info.name ?? 'Broker';
      this.closeSessionFeed(s.id, 'login_required', `Your ${name} login ended. Connect again.`);
      this.personal.drop(s.id);
    } else {
      this.closeSessionFeed(s.id, 'login_required', 'Your Angel One login expired. Connect again.');
      this.sessions.drop(s.id);
    }
  }

  private releaseSocket(sid: string | undefined): void {
    if (!sid) return;
    const s: AnySession | undefined = this.personal.get(sid) ?? this.sessions.get(sid);
    if (!s) return;
    s.sockets = Math.max(0, s.sockets - 1);
    if (s.sockets === 0 && this.userFeeds.has(sid) && !this.userFeedTimers.has(sid)) {
      const t = setTimeout(() => {
        this.userFeedTimers.delete(sid);
        if (s.sockets === 0) {
          const f = this.userFeeds.get(sid);
          this.userFeeds.delete(sid);
          f?.close();
        }
      }, this.cfg.timing.userUpstreamGraceMs);
      t.unref?.();
      this.userFeedTimers.set(sid, t);
    }
  }

  private sweepSessions(): void {
    for (const s of this.sessions.sweep()) this.closeSessionFeed(s.id, 'login_required', 'Your login expired. Connect again.');
    for (const s of this.personal.sweep()) this.closeSessionFeed(s.id, 'login_required', 'Your broker login expired. Connect again.');
  }

  // ------------------------------------------------------------------------------------------------ ClientHost (browser sockets)

  resolve(sym: string, conn: ClientConn): InstrumentRecord | undefined {
    const p = conn.personalId ? this.personal.get(conn.personalId) : undefined;
    return this.masterFor(p).resolve(sym);
  }

  access(conn: ClientConn): Access {
    const a = this.feedAccess(this.identityOf(conn));
    if (a.state === 'ready' && a.feed) return { ok: true, feed: a.feed };
    const code = a.state === 'ready' ? 'feed_unavailable' : a.state === 'error' ? 'feed_unavailable' : a.state;
    const message = a.message ?? (a.state === 'unlock_required' ? 'Enter the access code to unlock Indian live data.' : a.state === 'login_required' ? (this.cfg.mode === 'user' ? 'Connect your Angel One account.' : 'Connect a broker account.') : 'Feed not available.');
    return { ok: false, code, message };
  }

  session(conn: ClientConn): SessionInfo {
    return this.sessionInfo(this.identityOf(conn));
  }

  /** the identity a live socket was opened with (looked up again, so an expired login is noticed) */
  private identityOf(conn: ClientConn): Identity {
    return {
      unlocked: conn.unlocked,
      session: conn.sessionId ? this.sessions.get(conn.sessionId) : undefined,
      personal: conn.personalId ? this.personal.get(conn.personalId) : undefined,
    };
  }

  // ------------------------------------------------------------------------------------------------ WebSocket upgrade

  /** Origin check shared by HTTP (state-changing requests) and WebSocket upgrades. Requests without Origin (non-browser) pass. */
  originAllowed(origin: string | undefined, host: string | undefined): boolean {
    if (!origin) return true;
    let o: URL;
    try {
      o = new URL(origin);
    } catch {
      return false;
    }
    if (this.cfg.allowedOrigins.includes(o.origin)) return true;
    if (this.cfg.publicBaseUrl && o.origin === this.cfg.publicBaseUrl) return true;
    return !!host && o.host.toLowerCase() === host.toLowerCase();
  }

  attach(server: HttpServer): void {
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => this.onUpgrade(req, socket, head));
  }

  private reject(socket: Duplex, status: number, text: string): void {
    try {
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    } catch {
      /* ignore */
    }
    socket.destroy();
  }

  private onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => {});
    if (this.closed) return this.reject(socket, 503, 'Service Unavailable');
    let pathname = '';
    try {
      pathname = new URL(req.url ?? '/', 'http://x').pathname;
    } catch {
      /* fallthrough */
    }
    if (pathname !== HUB_WS_PATH) return this.reject(socket, 404, 'Not Found');
    if (!this.originAllowed(req.headers.origin, req.headers.host)) return this.reject(socket, 403, 'Forbidden');
    if (this.clients.size >= this.cfg.limits.maxSockets) return this.reject(socket, 503, 'Service Unavailable');
    const ip = clientIp(req, this.cfg.trustProxy);
    if (!this.perIp.acquire(ip)) return this.reject(socket, 429, 'Too Many Requests');
    const id = this.identityFromHeaders(req.headers.cookie);
    this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, ip, id));
  }

  private onConnection(ws: WebSocket, ip: string, id: Identity): void {
    const tx: Transport = {
      isOpen: () => ws.readyState === WebSocket.OPEN,
      buffered: () => ws.bufferedAmount,
      send: (text) => ws.send(text),
      close: (code, reason) => ws.close(code, reason),
    };
    const conn = new ClientConn(this, tx);
    conn.sessionId = id.session?.id;
    conn.personalId = id.personal?.id;
    conn.unlocked = id.unlocked;
    const meta = { ws, ip, pongOk: true };
    this.clients.set(conn, meta);
    if (id.session) id.session.sockets++;
    if (id.personal) id.personal.sockets++;

    ws.on('pong', () => {
      meta.pongOk = true;
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return conn.error('bad_message', 'text frames only');
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      conn.onMessage(buf);
    });
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      this.clients.delete(conn);
      this.perIp.release(ip);
      conn.dispose();
      this.releaseSocket(conn.sessionId);
      this.releaseSocket(conn.personalId);
    };
    ws.on('close', finish);
    ws.on('error', () => {
      finish();
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    });

    conn.sendHello();
    // let the new socket follow status broadcasts of its feed even before it subscribes to anything
    const a = this.access(conn);
    if (a.ok) a.feed.attach(conn);
  }

  // ------------------------------------------------------------------------------------------------ periodic work

  private checkMarket(): void {
    const open = isMarketOpen(this.now());
    if (open === this.lastMarketOpen) return;
    this.lastMarketOpen = open;
    const feeds: Feed[] = [...(this.ownerFeed ? [this.ownerFeed] : []), ...(this.freeFeed ? [this.freeFeed] : []), ...this.userFeeds.values()];
    for (const f of feeds) {
      if (!open) f.broadcast({ type: 'status', feed: 'market_closed', detail: 'NSE session closed (09:15–15:30 IST, holidays are not modelled)' });
      else if (f.lastStatus) f.broadcast(f.lastStatus);
    }
  }

  private pingClients(): void {
    for (const m of this.clients.values()) {
      if (!m.pongOk) {
        this.log.info('dropping unresponsive browser socket');
        try {
          m.ws.terminate();
        } catch {
          /* ignore */
        }
        continue;
      }
      m.pongOk = false;
      try {
        m.ws.ping();
      } catch {
        /* ignore */
      }
    }
  }

  get stats(): { sockets: number; userSessions: number; personalSessions: number; upstreamSubs: number; upstreamState: string; badFrames: number } {
    const f = this.ownerFeed;
    return { sockets: this.clients.size, userSessions: this.sessions.size, personalSessions: this.personal.size, upstreamSubs: f?.upstreamSubs ?? 0, upstreamState: f?.upstreamState ?? 'idle', badFrames: f?.badFrames ?? 0 };
  }

  /** the owner's shared feed (tests inspect it) */
  get sharedFeed(): Feed | undefined {
    return this.ownerFeed;
  }

  /** coarse health for /health — never contains secrets */
  health(): { ok: true; mode: string; feed: string; mock?: boolean } {
    const a = this.feedAccess({ unlocked: true });
    return { ok: true, mode: this.cfg.mode, feed: a.state, ...(this.cfg.mock ? { mock: true } : {}) };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const t of this.userFeedTimers.values()) clearTimeout(t);
    this.userFeedTimers.clear();
    for (const [, m] of this.clients) {
      try {
        m.ws.close(1001, 'server shutting down');
      } catch {
        /* ignore */
      }
    }
    const killer = setTimeout(() => {
      for (const [, m] of this.clients) {
        try {
          m.ws.terminate();
        } catch {
          /* ignore */
        }
      }
    }, 500);
    killer.unref?.();
    this.ownerFeed?.close();
    this.freeFeed?.close();
    for (const f of this.userFeeds.values()) f.close();
    this.userFeeds.clear();
    this.owner?.stop();
    this.sessions.closeAll();
    this.personal.closeAll();
    this.master.stop();
    this.wss.close();
  }
}
