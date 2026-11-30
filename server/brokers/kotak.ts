// Kotak Neo as a "bring your own broker" source of live Indian market data.
//
// What the visitor gives: the Neo API consumer key (token), mobile number, UCC, an authenticator (TOTP) code and the MPIN.
// Flow (from the official kotakneoapi 3.0.13 SDK):
//   POST {mis}/login/1.0/tradeApiLogin     { mobileNumber, ucc, totp }    headers Authorization=<consumer key>, neo-fin-key=neotradeapi
//   POST {mis}/login/1.0/tradeApiValidate  { mpin }                       headers Authorization, sid, Auth=<view token>, neo-fin-key
//   → trade token, sid, dataCenter, baseUrl, feedUrl;   history / quotes / instrument list then only need Authorization=<consumer key>.
//
// Written from that SDK source and its docstrings. NEVER run against a live Kotak account from here. Response shapes the SDK
// does not show (candles, quotes, index rows) are parsed defensively; anything unrecognised is an error, never a guessed price.

import type { BrokerInfo, CandleRow, OpenInterestSnapshot } from '../../shared/protocol';
import type { InstrumentRecord } from '../angel/instruments';
import { convertRows } from '../angel/aggregate';
import { totp as makeTotp } from '../totp';
import { TokenBucket } from '../util/bucket';
import { registerSecret, safeText } from '../util/log';
import { formatIstMinute } from '../util/time';
import { columns, parseCsv } from './csv';
import { BrokerError } from './errors';
import { checkCandleTimes } from './guard';
import { callJson, detailOf, fetchBytes } from './http';
import { KotakStream, SEG_NAME, isIndexToken } from './kotakStream';
import { lookupPrevOi, sharedPrevOi } from './bhavcopy';
import { buildOpenInterestSnapshot, normalizeExpiryDate, OptionBaseline, pickAtmContracts, sortUpcomingExpiries, type OptionContract } from './oi';
import { guardEvents } from './priceguard';
import { canonicalIndexTicker, ListMaster, SEG, makeRecord, recordByToken } from './symbols';
import type { BrokerDef, BrokerLink, CandleBackend, ConnectContext } from './types';

export const KOTAK_INFO: BrokerInfo = {
  id: 'kotak',
  name: 'Kotak Neo',
  tagline: 'Live ticks, depth and history from your Kotak Neo account',
  fields: [
    {
      key: 'consumerKey',
      label: 'Consumer key (API token)',
      kind: 'secret',
      required: true,
      stays: 'server',
      pattern: '^[A-Za-z0-9._~+/=-]{8,2048}$',
      maxLen: 2048,
      help: 'The token of the application you created in Kotak Neo\'s TradeAPI / API dashboard.',
    },
    {
      key: 'mobile',
      label: 'Registered mobile number',
      kind: 'text',
      required: true,
      stays: 'server',
      pattern: '^(\\+?91)?[6-9][0-9]{9}$',
      maxLen: 14,
      inputMode: 'numeric',
      placeholder: '10-digit number',
      help: 'The mobile number registered with Kotak. +91 is added for you.',
    },
    { key: 'ucc', label: 'UCC (client code)', kind: 'text', required: true, stays: 'server', pattern: '^[A-Za-z0-9]{3,20}$', maxLen: 20, help: 'Your Unique Client Code, shown in your Kotak Neo profile.' },
    {
      key: 'totp',
      label: 'Authenticator code or secret',
      kind: 'totp',
      required: true,
      stays: 'browser',
      pattern: '^([0-9]{6}|[A-Za-z2-7 =-]{16,128})$',
      maxLen: 128,
      inputMode: 'text',
      help: 'The 6-digit code from the authenticator app you registered for Kotak\'s TradeAPI. If you kept the secret text from that registration, paste it instead — the code is then made inside this browser and the secret never leaves it. Otherwise type the current 6-digit code.',
    },
    { key: 'mpin', label: 'MPIN', kind: 'secret', required: true, stays: 'server', pattern: '^[0-9]{4,6}$', maxLen: 6, inputMode: 'numeric', help: 'The MPIN you use in the Kotak Neo app.' },
  ],
  steps: [
    'In Kotak Neo open TradeAPI (API dashboard) and create an application; copy its token — that is the consumer key.',
    'Register an authenticator app for TradeAPI login (TOTP) in the same place, and keep the secret text if it shows one.',
    'Enter your registered mobile number, UCC, the current 6-digit authenticator code (or the secret) and your MPIN.',
  ],
  cost: 'Included with a Kotak Neo account as far as Kotak\'s public information says — please confirm the current terms with Kotak.',
  feed: 'stream',
  feedNote: 'Live tick stream (Kotak SFeed WebSocket).',
  loginLife: 'One trading day. To sign in again automatically ZeroTerminal needs a fresh code, so it can only do that if you saved the authenticator secret (not a typed 6-digit code).',
  docsUrl: 'https://github.com/Kotak-Neo/kotak-neo-api',
  verified: 'docs',
  caveats: [
    'Written from Kotak\'s official Python SDK, but never run against a live Kotak account. Compare one chart with the Neo app before relying on it.',
    'Several Kotak response layouts (candles, quotes, index list) are read defensively. If something shows no data, the message will say what Kotak returned.',
    'Wrong MPIN or authenticator codes can lock your Kotak login. ZeroTerminal limits attempts, but check your details before pressing Connect.',
    'Your mobile, UCC, MPIN and consumer key pass through this server once to sign in; they are kept in its memory only (never saved to disk or logged).',
  ],
};

// ------------------------------------------------------------------------------------------------ instruments

/** Indices are subscribed by NAME on Kotak (inputtoken "nse_cm|Nifty 50"). Names are from Kotak's SDK docs; unverified. */
const INDEX_TABLE: ReadonlyArray<{ seg: 'nse_cm' | 'bse_cm'; ticker: string; token: string }> = [
  { seg: 'nse_cm', ticker: 'NIFTY', token: 'Nifty 50' },
  { seg: 'nse_cm', ticker: 'BANKNIFTY', token: 'Nifty Bank' },
  { seg: 'nse_cm', ticker: 'FINNIFTY', token: 'Nifty Fin Service' },
  { seg: 'nse_cm', ticker: 'MIDCPNIFTY', token: 'NIFTY MID SELECT' },
  { seg: 'nse_cm', ticker: 'NIFTYNXT50', token: 'Nifty Next 50' },
  { seg: 'nse_cm', ticker: 'INDIA_VIX', token: 'India VIX' },
  { seg: 'nse_cm', ticker: 'NIFTY_IT', token: 'Nifty IT' },
  { seg: 'nse_cm', ticker: 'NIFTY_MIDCAP_100', token: 'Nifty Midcap 100' },
  { seg: 'bse_cm', ticker: 'SENSEX', token: 'SENSEX' },
  { seg: 'bse_cm', ticker: 'BANKEX', token: 'BANKEX' },
];

export function kotakIndexRecords(): InstrumentRecord[] {
  const out: InstrumentRecord[] = [];
  for (const i of INDEX_TABLE) {
    const nse = i.seg === 'nse_cm';
    const r = makeRecord({ exchange: nse ? 'NSE' : 'BSE', kind: 'index', ticker: i.ticker, name: i.token, token: i.token, tradingSymbol: i.token, exchangeType: nse ? SEG.NSE_CM : SEG.BSE_CM });
    if (r) out.push(r);
  }
  return out;
}

/** Parse one Kotak scrip-master CSV (nse_cm or bse_cm) into stock records. Exported for tests. */
export function parseKotakCsv(text: string, seg: 'nse_cm' | 'bse_cm'): InstrumentRecord[] {
  const rows = parseCsv(text);
  if (rows.length < 2) return [];
  const col = columns(rows[0]);
  const iTok = col('pSymbol');
  const iName = col('pSymbolName');
  const iTrd = col('pTrdSymbol');
  const iDesc = col('pDesc');
  const iGroup = col('pGroup');
  const iTick = col('dTickSize');
  if (iTok < 0 || (iName < 0 && iTrd < 0)) throw new BrokerError('Kotak\'s instrument file has an unexpected layout.', 'server');
  const nse = seg === 'nse_cm';
  const eq: InstrumentRecord[] = [];
  const other: InstrumentRecord[] = [];
  for (let n = 1; n < rows.length; n++) {
    const r = rows[n];
    const token = (r[iTok] ?? '').trim();
    if (!/^\d{1,9}$/.test(token)) continue; // stock tokens are numbers; anything else is not a cash instrument row
    const trd = iTrd >= 0 ? (r[iTrd] ?? '').trim() : '';
    const group = iGroup >= 0 ? (r[iGroup] ?? '').trim().toUpperCase() : '';
    if (group === 'IN' || group === 'INDEX') continue;
    let ticker = (iName >= 0 ? (r[iName] ?? '').trim() : '') || trd.replace(/-(EQ|BE|BZ|SM|ST)$/i, '');
    ticker = ticker.replace(/\s+/g, '');
    if (!ticker) continue;
    const rawTick = iTick >= 0 ? Number(r[iTick]) : NaN;
    const rec = makeRecord({
      exchange: nse ? 'NSE' : 'BSE',
      kind: 'stock',
      ticker,
      name: (iDesc >= 0 ? (r[iDesc] ?? '').trim() : '') || ticker,
      token,
      tradingSymbol: trd || ticker,
      exchangeType: nse ? SEG.NSE_CM : SEG.BSE_CM,
      tickSize: Number.isFinite(rawTick) && rawTick > 0 ? (rawTick >= 1 ? rawTick / 100 : rawTick) : undefined,
    });
    if (!rec) continue;
    (group === 'EQ' || /-EQ$/i.test(trd) ? eq : other).push(rec);
  }
  return [...eq, ...other];
}

async function loadMaster(ctx: ConnectContext, base: string, consumerKey: string): Promise<ListMaster> {
  const timeoutMs = Math.max(ctx.cfg.timing.instrumentTimeoutMs, 30_000);
  const idx = await callJson(ctx.fetchImpl, `${base}/script-details/1.0/masterscrip/file-paths`, { headers: { Authorization: consumerKey }, timeoutMs: ctx.cfg.timing.restTimeoutMs, what: 'Kotak instrument list' });
  const paths = (idx as { data?: { filesPaths?: unknown } } | null)?.data?.filesPaths;
  if (!Array.isArray(paths)) throw new BrokerError('Kotak did not list its instrument files.', 'server');
  const load = async (seg: 'nse_cm' | 'bse_cm'): Promise<InstrumentRecord[]> => {
    const url = paths.find((p): p is string => typeof p === 'string' && p.toLowerCase().includes(seg));
    if (!url) throw new BrokerError(`Kotak has no ${seg} instrument file.`, 'server');
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new BrokerError('Kotak returned an unexpected file address.', 'server');
    const bytes = await fetchBytes(ctx.fetchImpl, u.toString(), { timeoutMs, what: `Kotak ${seg} instrument file`, maxBytes: 60 * 1024 * 1024 });
    return parseKotakCsv(bytes.toString('utf8'), seg);
  };
  const [nse, bse] = await Promise.allSettled([load('nse_cm'), load('bse_cm')]);
  if (nse.status === 'rejected') throw nse.reason instanceof BrokerError ? nse.reason : new BrokerError('Could not load Kotak\'s instrument list.', 'server');
  if (bse.status === 'rejected') ctx.log.warn('Kotak BSE instrument file unavailable — continuing with NSE only', { err: safeText(bse.reason, 100) });
  const list = [...kotakIndexRecords(), ...nse.value, ...(bse.status === 'fulfilled' ? bse.value : [])];
  if (nse.value.length === 0) throw new BrokerError('Kotak\'s instrument list looked empty.', 'server');
  ctx.log.info('Kotak instruments loaded', { n: list.length });
  return new ListMaster(list);
}

/** Parse one Kotak F&O CSV (nse_fo or bse_fo) into option contracts indexed by `${seg}:${UNDERLYING}`. */
export function parseKotakFoCsv(text: string, seg: 'nse_fo' | 'bse_fo', out = new Map<string, OptionContract[]>()): Map<string, OptionContract[]> {
  const rows = parseCsv(text);
  if (rows.length < 2) return out;
  const header = rows[0]!.map((c) => c.trim().replace(/;+$/, '').toLowerCase());
  const colAny = (...names: string[]): number => {
    for (const n of names) {
      const idx = header.indexOf(n);
      if (idx >= 0) return idx;
    }
    return -1;
  };
  const iTok = colAny('psymbol');
  const iName = colAny('psymbolname');
  const iTrd = colAny('ptrdsymbol', 'pscriprefkey');
  const iOpt = colAny('poptiontype');
  const iStrike = colAny('dstrikeprice');
  const iExp = colAny('lexpirydate', 'pexpirydate');
  if (iTok < 0 || iOpt < 0 || iStrike < 0) return out;

  for (let n = 1; n < rows.length; n++) {
    const r = rows[n]!;
    const opt = (r[iOpt] ?? '').trim().toUpperCase();
    if (opt !== 'CE' && opt !== 'PE') continue;
    const token = (r[iTok] ?? '').trim();
    if (!token) continue;
    const rawStrike = Number(r[iStrike]);
    const strike = Number.isFinite(rawStrike) && rawStrike > 0 ? (rawStrike >= 500_000 ? rawStrike / 100 : rawStrike) : 0;
    if (strike <= 0) continue;

    const trd = iTrd >= 0 ? (r[iTrd] ?? '').trim() : '';
    let expiry = iExp >= 0 ? normalizeExpiryDate(Number.isFinite(Number(r[iExp])) && /^\d+$/.test((r[iExp] ?? '').trim()) ? Number(r[iExp]) : r[iExp]) : null;
    if (!expiry && trd) {
      const m = /(\d{2}[A-Z]{3}\d{2,4})/i.exec(trd);
      if (m) expiry = normalizeExpiryDate(m[1]);
    }
    if (!expiry) continue;

    const rawUnderlying = (iName >= 0 ? (r[iName] ?? '').trim() : '') || trd.replace(/\d.*/, '');
    const underlying = (canonicalIndexTicker(rawUnderlying) ?? rawUnderlying).toUpperCase().replace(/\s+/g, '');
    if (!underlying) continue;

    const k = `${seg}:${underlying}`;
    let arr = out.get(k);
    if (!arr) {
      arr = [];
      out.set(k, arr);
    }
    arr.push({ token, exchSeg: seg, underlying, expiry, strike, opt });
  }
  return out;
}

async function loadFoContracts(ctx: ConnectContext, base: string, consumerKey: string): Promise<Map<string, OptionContract[]>> {
  const timeoutMs = Math.max(ctx.cfg.timing.instrumentTimeoutMs, 30_000);
  const idx = await callJson(ctx.fetchImpl, `${base}/script-details/1.0/masterscrip/file-paths`, {
    headers: { Authorization: consumerKey },
    timeoutMs: ctx.cfg.timing.restTimeoutMs,
    what: 'Kotak F&O instrument list',
  });
  const paths = (idx as { data?: { filesPaths?: unknown } } | null)?.data?.filesPaths;
  if (!Array.isArray(paths)) throw new BrokerError('Kotak did not list its F&O instrument files.', 'server');
  const map = new Map<string, OptionContract[]>();
  const load = async (seg: 'nse_fo' | 'bse_fo') => {
    const url = paths.find((p): p is string => typeof p === 'string' && p.toLowerCase().includes(seg));
    if (!url) return;
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return;
    const bytes = await fetchBytes(ctx.fetchImpl, u.toString(), { timeoutMs, what: `Kotak ${seg} instrument file`, maxBytes: 80 * 1024 * 1024 });
    parseKotakFoCsv(bytes.toString('utf8'), seg, map);
  };
  await Promise.allSettled([load('nse_fo'), load('bse_fo')]);
  return map;
}

// ------------------------------------------------------------------------------------------------ candles

/** our interval → Kotak's, with the documented maximum range (days) of one request */
const IVAL: Record<string, { code: string; maxDays: number }> = {
  '1m': { code: '1min', maxDays: 30 },
  '3m': { code: '3min', maxDays: 30 },
  '5m': { code: '5min', maxDays: 30 },
  '10m': { code: '10min', maxDays: 60 },
  '15m': { code: '15min', maxDays: 60 },
  '30m': { code: '30min', maxDays: 90 },
  '1h': { code: '60min', maxDays: 90 },
  '1d': { code: 'D', maxDays: 180 },
};

const ymd = (sec: number): string => formatIstMinute(sec).slice(0, 10);

const KEYS = {
  t: ['time', 'timestamp', 'datetime', 'date', 'ts', 't', 'candle_time', 'candletime'],
  o: ['open', 'o'],
  h: ['high', 'h'],
  l: ['low', 'l'],
  c: ['close', 'c'],
  v: ['volume', 'vol', 'v'],
};

function pick(o: Record<string, unknown>, names: string[]): unknown {
  const lower = new Map(Object.keys(o).map((k) => [k.toLowerCase(), k]));
  for (const n of names) {
    const k = lower.get(n);
    if (k !== undefined) return o[k];
  }
  return undefined;
}

/** find the candle list in whatever envelope Kotak used: [..], {data:[..]}, {data:{candles:[..]}}, {candles:[..]} … */
export function candleList(j: unknown): unknown[] | undefined {
  if (Array.isArray(j)) return j;
  if (!j || typeof j !== 'object') return undefined;
  const o = j as Record<string, unknown>;
  for (const k of ['data', 'candles', 'result', 'history']) {
    const v = o[k];
    if (Array.isArray(v)) return v;
    if (v && typeof v === 'object') {
      const inner = candleList(v);
      if (inner) return inner;
    }
  }
  return undefined;
}

/** one candle as an array [time, o, h, l, c, v] — from an array, or from an object with the usual key names */
export function candleRow(c: unknown): unknown[] | null {
  if (Array.isArray(c)) return c;
  if (!c || typeof c !== 'object') return null;
  const o = c as Record<string, unknown>;
  let t = pick(o, KEYS.t);
  if (typeof t === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(t.trim())) t = `${t.trim()}T00:00:00`; // a date-only stamp is that day's IST midnight
  const row = [t, pick(o, KEYS.o), pick(o, KEYS.h), pick(o, KEYS.l), pick(o, KEYS.c), pick(o, KEYS.v) ?? 0];
  return row.slice(0, 5).some((x) => x === undefined) ? null : row;
}

class KotakCandles implements CandleBackend {
  readonly key = 'kotak';
  readonly native = ['1m', '3m', '5m', '10m', '15m', '30m', '1h', '1d'] as const;
  private readonly bucket: TokenBucket;

  constructor(
    private readonly ctx: ConnectContext,
    private readonly base: () => string,
    private readonly consumerKey: string,
    private readonly onAuth: (why: string) => void,
  ) {
    this.bucket = new TokenBucket(ctx.cfg.rps, ctx.cfg.burst, ctx.now);
  }

  maxDays(base: string): number {
    return IVAL[base]?.maxDays ?? 30;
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

  async fetch(rec: InstrumentRecord, base: string, from: number, to: number): Promise<{ rows: CandleRow[]; dropped: number }> {
    const iv = IVAL[base];
    if (!iv) throw new BrokerError(`unsupported interval ${base}`, 'bad_request');
    const seg = SEG_NAME[rec.exchangeType];
    if (!seg) throw new BrokerError('Kotak candles are available for NSE and BSE cash only.', 'bad_request');
    const q = new URLSearchParams({ neosymbol: `${seg}|${rec.token}`, interval: iv.code, fromdate: ymd(from), todate: ymd(to) });
    const j = await callJson(this.ctx.fetchImpl, `${this.base()}/market-data/1.0/historical/details?${q.toString()}`, {
      headers: { Authorization: this.consumerKey },
      timeoutMs: this.ctx.cfg.timing.restTimeoutMs,
      what: 'Kotak candles',
    });
    const list = candleList(j);
    if (!list) throw new BrokerError(`Kotak candles: ${safeText(detailOf(j) || 'unrecognised response', 120)}`, 'bad_request');
    const rows = list.map(candleRow).filter((r): r is unknown[] => r !== null);
    const res = convertRows(rows);
    const dropped = res.dropped + (list.length - rows.length);
    // candles came back but none could be read: say so, instead of returning an empty chart that looks like "no data"
    if (list.length > 0 && res.rows.length === 0) throw new BrokerError('Kotak returned candles in a layout ZeroTerminal could not read.', 'bad_request');
    checkCandleTimes(res.rows, base, from, to, 'Kotak');
    return { rows: res.rows, dropped };
  }
}

// ------------------------------------------------------------------------------------------------ login + link

/** first positive number stored under a price-like key, searched a few levels deep (the quote layout is not in the SDK) */
export function findLtp(j: unknown, depth = 0): number | undefined {
  if (depth > 4 || j === null || j === undefined) return undefined;
  if (Array.isArray(j)) {
    for (const x of j.slice(0, 3)) {
      const v = findLtp(x, depth + 1);
      if (v !== undefined) return v;
    }
    return undefined;
  }
  if (typeof j !== 'object') return undefined;
  const o = j as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (/^(ltp|last_?traded_?price|last_?price)$/i.test(k)) {
      const v = Number(o[k]);
      if (Number.isFinite(v) && v > 0) return v;
    }
  }
  for (const k of ['data', 'message', 'quote', 'quotes', 'result']) {
    const v = findLtp(o[k], depth + 1);
    if (v !== undefined) return v;
  }
  return undefined;
}

/** "9876543210" / "919876543210" / "+919876543210" → "+919876543210" */
export function normaliseMobile(m: string): string {
  const d = m.replace(/[\s()-]/g, '');
  if (/^\+91\d{10}$/.test(d)) return d;
  if (/^91\d{10}$/.test(d)) return `+${d}`;
  return `+91${d.replace(/^\+/, '')}`;
}

const hostOf = (u: string): string | undefined => {
  try {
    return new URL(u).hostname;
  } catch {
    return undefined;
  }
};

/** Kotak-controlled hosts only (or the hosts the operator configured, which is how tests point at a local server). */
function trustedHost(host: string, ctx: ConnectContext): boolean {
  const c = ctx.cfg.brokers.kotak;
  return host.endsWith('.kotaksecurities.com') || host.endsWith('.kotaksecurities.online') || [c.sessionBase, c.configUrl, c.feedUrl].some((u) => hostOf(u) === host);
}

const TOTP_HINT = ' Authenticator codes last about 30 seconds — enter a fresh one.';

/** https/http → wss/ws, and only for a host the caller trusts; anything else is undefined (never a guessed address). Exported for tests. */
export function toFeedWs(u: string, trusted: (host: string) => boolean): string | undefined {
  try {
    const x = new URL(u);
    const proto = x.protocol === 'https:' ? 'wss:' : x.protocol === 'http:' ? 'ws:' : x.protocol;
    if ((proto !== 'wss:' && proto !== 'ws:') || !trusted(x.hostname)) return undefined;
    x.protocol = proto;
    return x.toString();
  } catch {
    return undefined;
  }
}

function loginError(j: unknown, what: string): BrokerError {
  const d = safeText(detailOf(j) || ((j as { stat?: unknown } | null)?.stat as string | undefined) || '', 160);
  const lower = d.toLowerCase();
  const hint = lower.includes('totp') || lower.includes('otp') ? TOTP_HINT : '';
  return new BrokerError(`Kotak refused the ${what}${d ? `: ${d}` : ''}.${hint}`, 'auth');
}

/** Kotak said "no" with a 4xx: keep its explanation, mark it as a login problem, and add the authenticator hint when it applies. */
function refused(e: unknown): unknown {
  if (e instanceof BrokerError && e.kind === 'bad_request') return new BrokerError(`${e.message}${/totp|otp/i.test(e.message) ? TOTP_HINT : ''}`, 'auth', e.status);
  return e;
}

export const kotakBroker: BrokerDef = {
  info: KOTAK_INFO,

  async connect(fields, ctx): Promise<BrokerLink> {
    const cfg = ctx.cfg.brokers.kotak;
    const consumerKey = fields.consumerKey;
    registerSecret(consumerKey);
    registerSecret(fields.mpin);
    const timeoutMs = ctx.cfg.timing.restTimeoutMs;
    const neoFinKey = 'neotradeapi';

    // 1) mobile + UCC + authenticator code → view token + session id
    const j1 = await callJson(ctx.fetchImpl, `${cfg.sessionBase}/login/1.0/tradeApiLogin`, {
      method: 'POST',
      headers: { Authorization: consumerKey, 'neo-fin-key': neoFinKey },
      json: { mobileNumber: normaliseMobile(fields.mobile), ucc: fields.ucc, totp: fields.totp },
      timeoutMs,
      what: 'Kotak login',
    }).catch((e: unknown) => {
      // a 4xx here is Kotak saying "no" to the details; other errors (network, 5xx) keep their kind
      throw refused(e);
    });
    const d1 = (j1 as { data?: { token?: unknown; sid?: unknown; ucc?: unknown } } | null)?.data;
    if (!d1 || typeof d1.token !== 'string' || typeof d1.sid !== 'string') throw loginError(j1, 'login');
    registerSecret(d1.token);
    registerSecret(d1.sid);

    // 2) MPIN → trade token, data centre, base URL
    const j2 = await callJson(ctx.fetchImpl, `${cfg.sessionBase}/login/1.0/tradeApiValidate`, {
      method: 'POST',
      headers: { Authorization: consumerKey, sid: d1.sid, Auth: d1.token, 'neo-fin-key': neoFinKey },
      json: { mpin: fields.mpin },
      timeoutMs,
      what: 'Kotak MPIN check',
    }).catch((e: unknown) => {
      // a 4xx here is Kotak saying "no" to the details; other errors (network, 5xx) keep their kind
      throw refused(e);
    });
    const d2 = (j2 as { data?: Record<string, unknown> } | null)?.data;
    if (!d2 || typeof d2.token !== 'string' || typeof d2.sid !== 'string') throw loginError(j2, 'MPIN');
    registerSecret(d2.token);
    registerSecret(d2.sid);
    const ucc = typeof d2.ucc === 'string' && d2.ucc ? d2.ucc : typeof d1.ucc === 'string' && d1.ucc ? d1.ucc : fields.ucc;

    // REST base for data calls: the one Kotak assigned to this account, if it is a Kotak host
    let base = cfg.sessionBase;
    if (typeof d2.baseUrl === 'string') {
      try {
        const u = new URL(d2.baseUrl);
        if ((u.protocol === 'https:' || u.protocol === 'http:') && trustedHost(u.hostname, ctx)) base = u.origin;
      } catch {
        /* keep the default */
      }
    }

    // 3) live-feed address (config service → login reply → default) while the instrument list loads
    const feedAddress = async (): Promise<string> => {
      const toWs = (u: string): string | undefined => toFeedWs(u, (h) => trustedHost(h, ctx));
      const dc = typeof d2.dataCenter === 'string' ? d2.dataCenter : '';
      if (dc) {
        try {
          const q = new URLSearchParams({ appVersion: '3.0.13', platform: 'api', environment: 'prod' });
          const j = await callJson(ctx.fetchImpl, `${cfg.configUrl}${cfg.configUrl.includes('?') ? '&' : '?'}${q.toString()}`, { timeoutMs: 5000, what: 'Kotak config' });
          const configs = ((j as { data?: { configs?: Record<string, unknown> } } | null)?.data?.configs ?? {}) as Record<string, unknown>;
          const src = configs[`${dc}_broadcast_source`];
          if (typeof src === 'string' && src) {
            const ep = configs[`${dc}_${src}_broadcast_endpoint`];
            const ok = typeof ep === 'string' ? toWs(ep) : undefined;
            if (ok) return ok;
          }
        } catch (e) {
          ctx.log.warn('Kotak config service unavailable — using the login reply', { err: safeText(e, 80) });
        }
      }
      return (typeof d2.feedUrl === 'string' ? toWs(d2.feedUrl) : undefined) ?? cfg.feedUrl;
    };
    const [feedUrl, master] = await Promise.all([feedAddress(), ctx.masters.get('kotak:master', 12 * 3_600_000, () => loadMaster(ctx, base, consumerKey))]);

    let link: BrokerLink;
    const candles = new KotakCandles(ctx, () => base, consumerKey, (why) => link.onInvalid?.(why));
    const quoteBucket = new TokenBucket(ctx.cfg.rps, ctx.cfg.burst, ctx.now);
    const byToken = recordByToken(master);
    const baseline = new OptionBaseline();
    link = {
      broker: 'kotak',
      label: `Kotak Neo · ${ucc}`,
      master,
      candles,
      feedNote: KOTAK_INFO.feedNote,
      async ltp(rec) {
        const seg = SEG_NAME[rec.exchangeType];
        if (!seg) throw new BrokerError('Kotak quotes are available for NSE and BSE cash only.', 'bad_request');
        await quoteBucket.take();
        const sym = encodeURIComponent(`${seg}|${rec.token}`).replace(/%7C/gi, '|');
        const j = await callJson(ctx.fetchImpl, `${base}/script-details/1.0/quotes/neosymbol/${sym}/all`, { headers: { Authorization: consumerKey }, timeoutMs, what: 'Kotak price' });
        const v = findLtp(j);
        if (v === undefined) throw new BrokerError(`Kotak price: ${safeText(detailOf(j) || 'unrecognised response', 120)}`, 'bad_request');
        return v;
      },
      async openInterest(rec, requestedExpiry, maxStrikes): Promise<OpenInterestSnapshot> {
        const foMap = await ctx.masters.get('kotak:fo-options', 12 * 3_600_000, () => loadFoContracts(ctx, base, consumerKey));
        const foSeg = rec.exchange === 'BSE' ? 'bse_fo' : 'nse_fo';
        const contracts = foMap.get(`${foSeg}:${rec.ticker.toUpperCase()}`) ?? [];
        const expiries = sortUpcomingExpiries(
          contracts.map((c) => c.expiry),
          ctx.now(),
        );
        if (expiries.length === 0) throw new BrokerError(`No active Kotak Neo option contracts found for ${rec.ticker}.`, 'bad_request');
        const targetExpiry = requestedExpiry && expiries.includes(requestedExpiry) ? requestedExpiry : requestedExpiry ?? expiries[0]!;
        const [spot, prevOiMap] = await Promise.all([
          link.ltp(rec).catch((e) => {
            if (e instanceof BrokerError && e.kind === 'auth') throw e;
            return 0;
          }),
          sharedPrevOi.get(ctx.now(), ctx.fetchImpl),
        ]);
        const { byStrike, tokens } = pickAtmContracts(contracts, targetExpiry, spot, maxStrikes ?? 21);
        if (tokens.length === 0) throw new BrokerError(`No option strikes found for ${rec.ticker} (${targetExpiry}).`, 'bad_request');

        const quoteByTok = new Map<string, Record<string, unknown>>();
        for (let i = 0; i < tokens.length; i += 40) {
          const chunk = tokens.slice(i, i + 40);
          await quoteBucket.take();
          const joined = chunk.map((t) => encodeURIComponent(`${foSeg}|${t}`).replace(/%7C/gi, '|')).join(',');
          const j = await callJson(ctx.fetchImpl, `${base}/script-details/1.0/quotes/neosymbol/${joined}/all`, {
            headers: { Authorization: consumerKey },
            timeoutMs,
            what: 'Kotak option quotes',
          });
          const rows = Array.isArray(j)
            ? j
            : Array.isArray((j as { data?: unknown } | null)?.data)
              ? ((j as { data: unknown[] }).data)
              : Array.isArray((j as { quotes?: unknown } | null)?.quotes)
                ? ((j as { quotes: unknown[] }).quotes)
                : [];
          for (const item of rows) {
            if (!item || typeof item !== 'object') continue;
            const o = item as Record<string, unknown>;
            const tok = String(o.exchange_token ?? o.instrument_token ?? o.pSymbol ?? o.token ?? '').trim();
            if (tok) quoteByTok.set(tok, o);
          }
        }

        const seriesKey = `${rec.id}|${targetExpiry}`;
        const num = (v: unknown): number => {
          const x = Number(v);
          return Number.isFinite(x) ? x : 0;
        };
        const parseLeg = (c: OptionContract | undefined, side: 'ce' | 'pe') => {
          if (!c) return { oi: 0, chg: 0, ltp: 0, vol: 0 };
          const o = quoteByTok.get(c.token);
          if (!o) return { oi: 0, chg: 0, ltp: 0, vol: 0 };
          const oi = Math.max(0, num(o.open_interest ?? o.oi ?? o.opnInterest));
          const ltp = Math.max(0, num(o.ltp ?? o.last_traded_price ?? o.last_price));
          const vol = Math.max(0, num(o.volume ?? o.trade_volume));
          let chg: number;
          if (o.oi_change !== undefined && o.oi_change !== null && Number.isFinite(Number(o.oi_change))) {
            chg = Number(o.oi_change);
          } else if (o.prev_open_interest !== undefined && o.prev_open_interest !== null && Number.isFinite(Number(o.prev_open_interest))) {
            chg = oi - Number(o.prev_open_interest);
          } else if (o.prev_oi !== undefined && o.prev_oi !== null && Number.isFinite(Number(o.prev_oi))) {
            chg = oi - Number(o.prev_oi);
          } else {
            const bhavPrev = lookupPrevOi(prevOiMap, rec.exchange, rec.ticker, targetExpiry, c.strike, side === 'ce' ? 'CE' : 'PE');
            chg = bhavPrev !== undefined ? oi - bhavPrev : baseline.diff(seriesKey, c.strike, side, oi);
          }
          return { oi, chg, ltp, vol };
        };

        const strikes = [];
        for (const [strike, pair] of byStrike) {
          const ce = parseLeg(pair.ce, 'ce');
          const pe = parseLeg(pair.pe, 'pe');
          strikes.push({
            strike,
            ceOi: ce.oi,
            ceOiChg: ce.chg,
            ceLtp: ce.ltp,
            ceVol: ce.vol,
            peOi: pe.oi,
            peOiChg: pe.chg,
            peLtp: pe.ltp,
            peVol: pe.vol,
          });
        }
        return buildOpenInterestSnapshot({
          sym: rec.id,
          broker: 'kotak',
          expiry: targetExpiry,
          expiries: expiries.includes(targetExpiry) ? expiries : sortUpcomingExpiries([targetExpiry, ...expiries], ctx.now()),
          spot,
          strikes,
          updatedAt: ctx.now(),
        });
      },
      makeUpstream: (events) =>
        new KotakStream({
          cfg: ctx.cfg,
          log: ctx.log,
          now: ctx.now,
          feedUrl: () => feedUrl,
          user: ucc,
          auth: d2.sid as string,
          // the first tick of each symbol is checked against Kotak's own quote before it is shown (see priceguard.ts)
          events: guardEvents(events, { log: ctx.log, now: ctx.now, verify: async (ex, tok) => (byToken.get(`${ex}|${tok}`) ? link.ltp(byToken.get(`${ex}|${tok}`)!) : undefined), label: (ex, tok) => byToken.get(`${ex}|${tok}`)?.id ?? tok }),
        }),
      close() {
        candles.close();
        quoteBucket.close();
      },
    };
    return link;
  },
};

// kept for adapters that want to pre-compute a code from a secret server-side (API clients; the browser never sends a secret)
export { makeTotp, isIndexToken };
