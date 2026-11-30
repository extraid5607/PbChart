// Upstox as a "bring your own broker" source of live Indian market data.
//
// What the visitor gives: an Upstox *Analytics Token* (read-only market-data token, free, valid for a year) — or a normal access
// token. What this adapter does with it: symbol list from Upstox's public instrument files, history from the Historical Candle V3
// API, last price from Market Quote V3, ticks from the Market Data Feed V3 stream (see upstoxStream.ts).
//
// Written from Upstox's docs and the official upstox-js-sdk source. NEVER run against a live account from here — see `caveats`.

import { gunzipSync } from 'node:zlib';
import type { BrokerInfo, OpenInterestSnapshot } from '../../shared/protocol';
import type { InstrumentRecord } from '../angel/instruments';
import { convertRows } from '../angel/aggregate';
import { TokenBucket } from '../util/bucket';
import { registerSecret, safeText } from '../util/log';
import { DAY_SEC, formatIstMinute, istMidnight } from '../util/time';
import { BrokerError } from './errors';
import { callJson, fetchBytes } from './http';
import { JsonArrayScanner } from './jsonstream';
import { buildOpenInterestSnapshot, normalizeExpiryDate, sortUpcomingExpiries } from './oi';
import { guardEvents } from './priceguard';
import { ListMaster, SEG, canonicalIndexTicker, makeRecord, recordByToken } from './symbols';
import type { BrokerDef, BrokerLink, CandleBackend, ConnectContext } from './types';
import { UpstoxStream } from './upstoxStream';

export const UPSTOX_INFO: BrokerInfo = {
  id: 'upstox',
  name: 'Upstox',
  tagline: 'Live ticks, history and market depth — free with your Upstox account',
  fields: [
    {
      key: 'token',
      label: 'Analytics Token',
      kind: 'secret',
      required: true,
      stays: 'server',
      pattern: '^[A-Za-z0-9._~+/=-]{20,2500}$',
      maxLen: 2500,
      help: 'The long token from your Upstox developer app (Analytics Token — read-only, no orders). A normal access token also works but expires every day.',
    },
  ],
  steps: [
    'Log in at upstox.com and open the Developer Apps page (account.upstox.com/developer/apps).',
    'Create an app (any name; a redirect URL such as https://127.0.0.1 is fine).',
    'Open the app and generate its Analytics Token.',
    'Paste the token here. That is all — no mobile number, PIN or authenticator code is needed.',
  ],
  cost: 'Free. The Analytics Token is included with an Upstox account.',
  feed: 'stream',
  feedNote: 'Live tick stream (Upstox WebSocket).',
  loginLife: 'About one year for the Analytics Token — save it on this device and you will not need to enter it again.',
  docsUrl: 'https://upstox.com/developer/api-documentation/',
  verified: 'docs',
  caveats: [
    'Written from Upstox\'s documentation and official SDK, but never run against a live Upstox account. Compare one chart with the Upstox app before relying on it.',
    'Upstox allows one Analytics Token per account — generating a new one replaces the old one, so this device\'s saved token would stop working.',
    'Upstox rate limits are 50 requests per second and 500 per minute; ZeroTerminal stays well under that.',
  ],
};

// ------------------------------------------------------------------------------------------------ instrument list

const SEGMENT_RE = /"segment"\s*:\s*"(NSE_EQ|NSE_INDEX|BSE_EQ|BSE_INDEX)"/;
const MAX_FILE_BYTES = 120 * 1024 * 1024;
const MASTER_MAX_AGE_MS = 12 * 3_600_000;

interface UpstoxRow {
  instrument_key?: unknown;
  trading_symbol?: unknown;
  name?: unknown;
  short_name?: unknown;
  segment?: unknown;
  instrument_type?: unknown;
  tick_size?: unknown;
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');

/** One row of Upstox's instrument file → our record (or null). Exported for tests. */
export function upstoxRecord(r: UpstoxRow): InstrumentRecord | null {
  const seg = str(r.segment);
  const key = str(r.instrument_key);
  if (!key.includes('|')) return null;
  const isIndex = seg.endsWith('_INDEX');
  const nse = seg.startsWith('NSE');
  if (!nse && !seg.startsWith('BSE')) return null;
  const sym = str(r.trading_symbol);
  const name = str(r.name) || str(r.short_name) || sym;
  const ticker = isIndex ? canonicalIndexTicker(name || sym) : sym;
  // Upstox lists tick_size in paise (5 = ₹0.05); a value below 1 is already rupees
  const rawTick = Number(r.tick_size);
  const tickSize = Number.isFinite(rawTick) && rawTick > 0 ? (rawTick >= 1 ? rawTick / 100 : rawTick) : undefined;
  return makeRecord({
    exchange: nse ? 'NSE' : 'BSE',
    kind: isIndex ? 'index' : 'stock',
    ticker,
    name,
    token: key,
    tradingSymbol: sym || ticker,
    exchangeType: nse ? SEG.NSE_CM : SEG.BSE_CM,
    tickSize,
  });
}

/** Stream one downloaded instrument file (.json.gz or plain .json) and keep only the cash and index rows. */
export function parseUpstoxFile(bytes: Buffer): InstrumentRecord[] {
  const text = bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes, { maxOutputLength: MAX_FILE_BYTES }) : bytes;
  const scanner = new JsonArrayScanner();
  const eq: InstrumentRecord[] = [];
  const other: InstrumentRecord[] = [];
  // feed in 1 MiB slices so no single huge string is built
  for (let i = 0; i < text.length; i += 1 << 20) {
    scanner.feed(text.subarray(i, i + (1 << 20)), (objText) => {
      if (!SEGMENT_RE.test(objText)) return;
      let row: UpstoxRow;
      try {
        row = JSON.parse(objText) as UpstoxRow;
      } catch {
        return;
      }
      const rec = upstoxRecord(row);
      if (!rec) return;
      // when two rows share a ticker, the plain "EQ" series should win (ListMaster keeps the first one it sees)
      (str(row.instrument_type) === 'EQ' || rec.kind === 'index' ? eq : other).push(rec);
    });
  }
  return [...eq, ...other];
}

async function loadMaster(ctx: ConnectContext): Promise<ListMaster> {
  const base = ctx.cfg.brokers.upstox.assetsBase;
  const timeoutMs = Math.max(ctx.cfg.timing.instrumentTimeoutMs, 60_000);
  const get = async (ex: 'NSE' | 'BSE'): Promise<InstrumentRecord[]> => parseUpstoxFile(await fetchBytes(ctx.fetchImpl, `${base}/market-quote/instruments/exchange/${ex}.json.gz`, { timeoutMs, what: `Upstox ${ex} instrument list`, maxBytes: MAX_FILE_BYTES }));
  const [nse, bse] = await Promise.allSettled([get('NSE'), get('BSE')]);
  if (nse.status === 'rejected') throw nse.reason instanceof BrokerError ? nse.reason : new BrokerError('Could not load Upstox\'s instrument list.', 'server');
  if (bse.status === 'rejected') ctx.log.warn('Upstox BSE instrument list unavailable — continuing with NSE only', { err: safeText(bse.reason, 100) });
  const list = [...nse.value, ...(bse.status === 'fulfilled' ? bse.value : [])];
  if (list.length === 0) throw new BrokerError('Upstox\'s instrument list looked empty.', 'server');
  ctx.log.info('Upstox instruments loaded', { n: list.length });
  return new ListMaster(list);
}

// ------------------------------------------------------------------------------------------------ candles

/** our native interval → Upstox (unit, interval). 1h is asked as 60 minutes so its bars start at the 09:15 session open like every other minute bar (unverified for hours). */
const UNIT: Record<string, [string, number]> = {
  '1m': ['minutes', 1],
  '3m': ['minutes', 3],
  '5m': ['minutes', 5],
  '10m': ['minutes', 10],
  '15m': ['minutes', 15],
  '30m': ['minutes', 30],
  '1h': ['minutes', 60],
  '1d': ['days', 1],
};

const ymd = (sec: number): string => formatIstMinute(sec).slice(0, 10);

class UpstoxCandles implements CandleBackend {
  readonly key = 'upstox';
  readonly native = ['1m', '3m', '5m', '10m', '15m', '30m', '1h', '1d'] as const;
  private readonly bucket: TokenBucket;

  constructor(
    private readonly ctx: ConnectContext,
    private readonly token: string,
    private readonly onAuth: (why: string) => void,
    rps: number,
  ) {
    this.bucket = new TokenBucket(rps, Math.max(2, rps * 2), ctx.now);
  }

  /** documented limits: minutes ≤15 → 1 month, other minutes and hours → 1 quarter, days → 10 years */
  maxDays(base: string): number {
    if (base === '1d') return 3650;
    const m = UNIT[base]?.[1] ?? 1;
    return m <= 15 ? 30 : 90;
  }
  pace(): Promise<void> {
    return this.bucket.take();
  }
  authFailed(reason: string): void {
    this.onAuth(reason);
  }
  close(): void {
    this.bucket.close();
  }

  private get(path: string): Promise<unknown> {
    return callJson(this.ctx.fetchImpl, `${this.ctx.cfg.brokers.upstox.apiBase}${path}`, {
      headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' },
      timeoutMs: this.ctx.cfg.timing.restTimeoutMs,
      what: 'Upstox candles',
    });
  }

  async fetch(rec: InstrumentRecord, base: string, from: number, to: number): Promise<{ rows: import('../../shared/protocol').CandleRow[]; dropped: number }> {
    const u = UNIT[base];
    if (!u) throw new BrokerError(`unsupported interval ${base}`, 'bad_request');
    const [unit, n] = u;
    const key = encodeURIComponent(rec.token);
    const today = istMidnight(Math.floor(this.ctx.now() / 1000));
    const fromDay = istMidnight(from);
    const toDay = istMidnight(to);
    const out: import('../../shared/protocol').CandleRow[] = [];
    let dropped = 0;
    const take = (j: unknown): void => {
      const candles = ((j as { data?: { candles?: unknown } } | null)?.data ?? {}).candles;
      const c = convertRows(candles);
      out.push(...c.rows);
      dropped += c.dropped;
    };
    // Upstox keeps "today" in a separate (intraday) endpoint; the history endpoint ends yesterday
    const histEnd = Math.min(toDay, today - DAY_SEC);
    if (fromDay <= histEnd) take(await this.get(`/v3/historical-candle/${key}/${unit}/${n}/${ymd(histEnd)}/${ymd(fromDay)}`));
    if (toDay >= today) {
      try {
        take(await this.get(`/v3/historical-candle/intraday/${key}/${unit}/${n}`));
      } catch (e) {
        // a failing "today" call must not throw away the history already fetched — except when the login is dead
        if (e instanceof BrokerError && (e.kind === 'auth' || out.length === 0)) throw e;
      }
    }
    return { rows: out, dropped };
  }
}

// ------------------------------------------------------------------------------------------------ connect

/** the JWT's own `exp` (seconds) if the token carries one; otherwise unknown */
function tokenExpiryMs(token: string, nowMs: number): number | undefined {
  try {
    const part = token.split('.')[1];
    if (!part) return undefined;
    const exp = (JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { exp?: unknown }).exp;
    const ms = typeof exp === 'number' ? exp * 1000 : NaN;
    return Number.isFinite(ms) && ms > nowMs ? ms : undefined;
  } catch {
    return undefined;
  }
}

const REST_RPS = 5; // 500 requests/minute is Upstox's cap; 5/s sustained is 300/min

export const upstoxBroker: BrokerDef = {
  info: UPSTOX_INFO,

  async connect(fields, ctx): Promise<BrokerLink> {
    const token = fields.token;
    registerSecret(token);
    const api = ctx.cfg.brokers.upstox.apiBase;
    const auth = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    const rest = (path: string, what: string): Promise<unknown> => callJson(ctx.fetchImpl, `${api}${path}`, { headers: auth, timeoutMs: ctx.cfg.timing.restTimeoutMs, what });

    const priceOf = (j: unknown): number => {
      const data = (j as { data?: unknown } | null)?.data;
      const first = data && typeof data === 'object' ? Object.values(data as Record<string, unknown>)[0] : undefined;
      const v = Number((first as { last_price?: unknown } | undefined)?.last_price);
      if (!Number.isFinite(v) || v <= 0) throw new BrokerError('Upstox returned no price.', 'bad_request');
      return v;
    };

    // 1) prove the token works (one cheap market-data call) while the instrument list loads
    const probe = async (): Promise<void> => {
      try {
        priceOf(await rest(`/v3/market-quote/ltp?instrument_key=${encodeURIComponent('NSE_INDEX|Nifty 50')}`, 'Upstox login check'));
      } catch (e) {
        if (e instanceof BrokerError && e.kind === 'auth') throw new BrokerError('Upstox rejected this token. Check that it was copied completely and has not expired or been replaced.', 'auth', e.status);
        // a price-less answer outside market hours is still a valid login; only transport or auth problems matter
        if (e instanceof BrokerError && e.kind === 'bad_request' && e.message.includes('no price')) return;
        throw e;
      }
    };
    const [, master] = await Promise.all([probe(), ctx.masters.get('upstox:master', MASTER_MAX_AGE_MS, () => loadMaster(ctx))]);

    let link: BrokerLink;
    const candles = new UpstoxCandles(ctx, token, (why) => link.onInvalid?.(why), REST_RPS);
    const ltpBucket = new TokenBucket(REST_RPS, 5, ctx.now);
    const exp = tokenExpiryMs(token, ctx.now());

    const authorize = async (): Promise<string> => {
      const j = await rest('/v3/feed/market-data-feed/authorize', 'Upstox stream login');
      const d = (j as { data?: Record<string, unknown> } | null)?.data ?? {};
      const raw = d.authorized_redirect_uri ?? d.authorizedRedirectUri;
      let u: URL;
      try {
        u = new URL(typeof raw === 'string' ? raw : '');
      } catch {
        throw new BrokerError('Upstox did not return a stream address.', 'server');
      }
      // only ever connect to an Upstox host over TLS (or to the configured API host, which tests point at a local server)
      const apiHost = new URL(api).hostname;
      const ok = (u.protocol === 'wss:' && u.hostname.endsWith('.upstox.com')) || u.hostname === apiHost;
      if (!ok || (u.protocol !== 'wss:' && u.protocol !== 'ws:')) throw new BrokerError('Upstox returned an unexpected stream address.', 'server');
      return u.toString();
    };

    const byToken = recordByToken(master);
    const expiryCache = new Map<string, { at: number; expiries: string[] }>();
    const EXPIRY_CACHE_MS = 5 * 60_000;

    const loadExpiries = async (instrumentKey: string): Promise<string[]> => {
      const cached = expiryCache.get(instrumentKey);
      const now = ctx.now();
      if (cached && now - cached.at < EXPIRY_CACHE_MS) return cached.expiries;
      await ltpBucket.take();
      const j = (await rest(`/v2/option/contract?instrument_key=${encodeURIComponent(instrumentKey)}`, 'Upstox option contracts')) as {
        data?: Array<{ expiry?: unknown }>;
      } | null;
      const rows = Array.isArray(j?.data) ? j.data : [];
      const sorted = sortUpcomingExpiries(
        rows.map((r) => normalizeExpiryDate(r?.expiry)).filter((x): x is string => x !== null),
        now,
      );
      if (sorted.length === 0) throw new BrokerError(`No active option contracts found for ${instrumentKey}.`, 'bad_request');
      expiryCache.set(instrumentKey, { at: now, expiries: sorted });
      return sorted;
    };

    link = {
      broker: 'upstox',
      label: 'Upstox · market data',
      master,
      candles,
      ...(exp !== undefined ? { expiresAt: exp } : {}),
      feedNote: UPSTOX_INFO.feedNote,
      async ltp(rec) {
        await ltpBucket.take();
        return priceOf(await rest(`/v3/market-quote/ltp?instrument_key=${encodeURIComponent(rec.token)}`, 'Upstox price'));
      },
      async openInterest(rec, requestedExpiry): Promise<OpenInterestSnapshot> {
        const expiries = await loadExpiries(rec.token);
        const targetExpiry = requestedExpiry && expiries.includes(requestedExpiry) ? requestedExpiry : requestedExpiry ?? expiries[0]!;
        await ltpBucket.take();
        const q = new URLSearchParams({ instrument_key: rec.token, expiry_date: targetExpiry });
        const j = (await rest(`/v2/option/chain?${q.toString()}`, 'Upstox option chain')) as {
          data?: Array<{
            expiry?: unknown;
            strike_price?: unknown;
            underlying_spot_price?: unknown;
            call_options?: { market_data?: Record<string, unknown> };
            put_options?: { market_data?: Record<string, unknown> };
          }>;
        } | null;
        const rows = Array.isArray(j?.data) ? j.data : [];
        if (rows.length === 0) throw new BrokerError(`Upstox returned no option chain data for ${rec.ticker}.`, 'bad_request');

        let spot = 0;
        const legOf = (md: Record<string, unknown> | undefined) => {
          const oi = Number(md?.oi);
          const prev = md?.prev_oi;
          const prevNum = prev === null || prev === undefined ? NaN : Number(prev);
          const validOi = Number.isFinite(oi) && oi >= 0 ? oi : 0;
          const oiChg = Number.isFinite(prevNum) && prevNum >= 0 ? validOi - prevNum : 0;
          const ltp = Number(md?.ltp);
          const volume = Number(md?.volume);
          return {
            oi: validOi,
            oiChg,
            ltp: Number.isFinite(ltp) && ltp >= 0 ? ltp : 0,
            volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
          };
        };

        const strikes = [];
        for (const r of rows) {
          const strike = Number(r?.strike_price);
          if (!Number.isFinite(strike) || strike <= 0) continue;
          const s = Number(r?.underlying_spot_price);
          if (spot <= 0 && Number.isFinite(s) && s > 0) spot = s;
          const ce = legOf(r?.call_options?.market_data);
          const pe = legOf(r?.put_options?.market_data);
          strikes.push({
            strike,
            ceOi: ce.oi,
            ceOiChg: ce.oiChg,
            ceLtp: ce.ltp,
            ceVol: ce.volume,
            peOi: pe.oi,
            peOiChg: pe.oiChg,
            peLtp: pe.ltp,
            peVol: pe.volume,
          });
        }
        return buildOpenInterestSnapshot({
          sym: rec.id,
          broker: 'upstox',
          expiry: targetExpiry,
          expiries: expiries.includes(targetExpiry) ? expiries : sortUpcomingExpiries([targetExpiry, ...expiries], ctx.now()),
          spot,
          strikes,
          updatedAt: ctx.now(),
        });
      },
      makeUpstream: (events) =>
        new UpstoxStream({
          cfg: ctx.cfg,
          log: ctx.log,
          now: ctx.now,
          authorize,
          // the first tick of each symbol is checked against Upstox's own quote before it is shown (see priceguard.ts)
          events: guardEvents(events, { log: ctx.log, now: ctx.now, verify: async (ex, tok) => (byToken.get(`${ex}|${tok}`) ? link.ltp(byToken.get(`${ex}|${tok}`)!) : undefined), label: (ex, tok) => byToken.get(`${ex}|${tok}`)?.id ?? tok }),
        }),
      close() {
        candles.close();
        ltpBucket.close();
      },
    };
    return link;
  },
};
