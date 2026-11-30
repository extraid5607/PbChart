// Instrument master: downloads Angel One's OpenAPIScripMaster.json (~100k+ rows), keeps ONLY the in-scope rows in compact
// form, caches them on disk and serves search / symbol resolution. Never hardcodes a token except the three
// "UNVERIFIED-but-likely" index tokens in BUILTIN (used only when there is neither a download nor a cache).
//
// UNVERIFIED (recalled field names/semantics): { token, symbol, name, expiry, strike, lotsize, instrumenttype, exch_seg,
// tick_size }; tick_size is in paise (rupees = tick_size / 100); NSE cash equities have symbol "<TICKER>-EQ" and
// name "<TICKER>"; indices have instrumenttype "AMXIDX" (also accept INDEX/INDICES); futures FUTIDX/FUTSTK on NFO.

import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import type { HubSymbol } from '../../shared/protocol';
import { EXCH_SEG_TO_TYPE } from './frames';
import { safeText, type Logger, silentLogger } from '../util/log';
import { canonicalIndexTicker, searchRecords, toHubSymbol } from '../brokers/symbols';
import { normalizeExpiryDate, type OptionContract } from '../brokers/oi';

export interface RawScrip {
  token?: string;
  symbol?: string;
  name?: string;
  expiry?: string;
  strike?: string;
  lotsize?: string;
  instrumenttype?: string;
  exch_seg?: string;
  tick_size?: string;
}

export interface InstrumentRecord extends HubSymbol {
  /** WS exchangeType (1 NSE_CM, 2 NSE_FO, 3 BSE_CM …) */
  exchangeType: number;
  /** Angel trading symbol, e.g. "RELIANCE-EQ" (needed for getLtpData) */
  tradingSymbol: string;
  /** upper-cased search keys */
  tk: string;
  nm: string;
}

export const SYM_RE = /^[A-Z0-9_&-]{1,40}:[A-Za-z0-9._&-]{1,60}$/;
const TOKEN_RE = /^[0-9A-Za-z]{1,20}$/;
const DEFAULT_TICK = 0.05; // UNVERIFIED fallback for rows without a usable tick_size (NSE minimum tick)
const INDEX_TYPES = new Set(['AMXIDX', 'INDEX', 'INDICES']);

/** The only hardcoded tokens: UNVERIFIED-but-likely (recalled). Used solely when nothing else is available. */
export const BUILTIN: RawScrip[] = [
  { token: '99926000', symbol: 'Nifty 50', name: 'NIFTY', exch_seg: 'NSE', instrumenttype: 'AMXIDX', tick_size: '-1', lotsize: '1' }, // UNVERIFIED-but-likely
  { token: '99926009', symbol: 'Nifty Bank', name: 'BANKNIFTY', exch_seg: 'NSE', instrumenttype: 'AMXIDX', tick_size: '-1', lotsize: '1' }, // UNVERIFIED-but-likely
  { token: '99919000', symbol: 'SENSEX', name: 'SENSEX', exch_seg: 'BSE', instrumenttype: 'AMXIDX', tick_size: '-1', lotsize: '1' }, // UNVERIFIED-but-likely
];

const cleanName = (s: string): string => s.trim().replace(/\s+/g, '_');

/** Map one raw master row to a record, or null if it is out of scope / malformed. */
export function classifyRow(r: RawScrip): InstrumentRecord | null {
  const token = typeof r.token === 'string' ? r.token.trim() : '';
  const symbol = typeof r.symbol === 'string' ? r.symbol.trim() : '';
  const name = typeof r.name === 'string' ? r.name.trim() : '';
  const seg = typeof r.exch_seg === 'string' ? r.exch_seg.trim().toUpperCase() : '';
  const itype = typeof r.instrumenttype === 'string' ? r.instrumenttype.trim().toUpperCase() : '';
  if (!TOKEN_RE.test(token) || !symbol || !seg) return null;
  const exchangeType = EXCH_SEG_TO_TYPE[seg];
  if (!exchangeType) return null;

  const tickRaw = Number(r.tick_size);
  const tickSize = Number.isFinite(tickRaw) && tickRaw > 0 ? tickRaw / 100 : DEFAULT_TICK; // paise -> rupees (UNVERIFIED)
  const lot = Number(r.lotsize);
  const lotSize = Number.isFinite(lot) && lot > 0 ? Math.round(lot) : undefined;

  let id: string;
  let ticker: string;
  let displayName: string;
  let exchange: HubSymbol['exchange'];
  let kind: HubSymbol['kind'];

  if ((seg === 'NSE' || seg === 'BSE') && INDEX_TYPES.has(itype)) {
    if (!name) return null;
    ticker = cleanName(name);
    id = `${seg}:${ticker}`;
    displayName = symbol;
    exchange = seg;
    kind = 'index';
  } else if (seg === 'NSE' && symbol.endsWith('-EQ') && (itype === '' || itype === 'EQ')) {
    ticker = cleanName(name || symbol.slice(0, -3));
    id = `NSE:${ticker}`;
    displayName = ticker;
    exchange = 'NSE';
    kind = 'stock';
  } else if (seg === 'BSE' && itype === '') {
    ticker = cleanName(name || symbol);
    id = `BSE:${ticker}`;
    displayName = ticker;
    exchange = 'BSE';
    kind = 'stock';
  } else if (seg === 'NFO' && (itype === 'FUTIDX' || itype === 'FUTSTK')) {
    ticker = symbol.replace(/\s+/g, '_');
    id = `NFO:${ticker}`;
    displayName = name ? `${name} ${r.expiry ?? ''} FUT`.trim() : symbol;
    exchange = 'NFO';
    kind = 'future';
  } else {
    return null;
  }
  if (!SYM_RE.test(id)) return null;
  const rec: InstrumentRecord = {
    id,
    ticker,
    name: displayName,
    exchange,
    kind,
    token,
    tickSize,
    exchangeType,
    tradingSymbol: symbol,
    tk: ticker.toUpperCase(),
    nm: displayName.toUpperCase(),
  };
  if (lotSize !== undefined && kind === 'future') rec.lotSize = lotSize;
  return rec;
}

/** Map one raw master row to a compact option contract if it is an NFO/BFO OPTIDX/OPTSTK row. */
export function classifyOptionRow(r: RawScrip): OptionContract | null {
  const token = typeof r.token === 'string' ? r.token.trim() : '';
  const symbol = typeof r.symbol === 'string' ? r.symbol.trim() : '';
  const name = typeof r.name === 'string' ? r.name.trim() : '';
  const seg = typeof r.exch_seg === 'string' ? r.exch_seg.trim().toUpperCase() : '';
  const itype = typeof r.instrumenttype === 'string' ? r.instrumenttype.trim().toUpperCase() : '';
  if ((seg !== 'NFO' && seg !== 'BFO') || (itype !== 'OPTIDX' && itype !== 'OPTSTK')) return null;
  if (!TOKEN_RE.test(token) || !symbol) return null;
  const optMatch = /(CE|PE)$/i.exec(symbol);
  if (!optMatch) return null;
  const strikeRaw = Number(r.strike);
  const strike = Number.isFinite(strikeRaw) && strikeRaw > 0 ? strikeRaw / 100 : 0;
  if (strike <= 0) return null;
  const expiry = normalizeExpiryDate(r.expiry);
  if (!expiry) return null;
  const rawUnderlying = (name || symbol).trim();
  const underlying = (itype === 'OPTIDX' ? canonicalIndexTicker(rawUnderlying) ?? rawUnderlying : rawUnderlying).toUpperCase().replace(/\s+/g, '');
  if (!underlying) return null;
  return { token, exchSeg: seg, underlying, expiry, strike, opt: optMatch[1]!.toUpperCase() as 'CE' | 'PE' };
}

export { toHubSymbol };

export type MasterSource = 'builtin' | 'cache' | 'file' | 'download';

export interface InstrumentMasterOptions {
  url: string;
  file?: string;
  dataDir: string;
  timeoutMs: number;
  refreshMs: number;
  log?: Logger;
  fetchImpl?: typeof fetch;
}

interface CacheFile {
  v: 1;
  /** the master URL the rows came from — a cache written by another source (e.g. the mock broker) is never reused */
  src?: string;
  fetchedAt: number;
  rows: RawScrip[];
  options?: RawScrip[];
}

const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;

export class InstrumentMaster {
  private byId = new Map<string, InstrumentRecord>();
  private list: InstrumentRecord[] = [];
  private optionsByKey = new Map<string, OptionContract[]>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  source: MasterSource = 'builtin';
  loadedAt = 0;
  lastError: string | undefined;
  private readonly log: Logger;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: InstrumentMasterOptions) {
    this.log = opts.log ?? silentLogger;
    this.fetchImpl = opts.fetchImpl ?? ((...a) => fetch(...a));
    this.setRows(BUILTIN, 'builtin'); // searchable immediately, even before the first download finishes
  }

  get size(): number {
    return this.list.length;
  }

  private cachePath(): string {
    return path.join(this.opts.dataDir, 'instrument-master.json');
  }

  private setRows(rows: RawScrip[], source: MasterSource, optionRows?: RawScrip[]): void {
    const byId = new Map<string, InstrumentRecord>();
    const list: InstrumentRecord[] = [];
    const optionsByKey = new Map<string, OptionContract[]>();
    const indexOption = (c: OptionContract | null) => {
      if (!c) return;
      const k = `${c.exchSeg}:${c.underlying}`;
      let arr = optionsByKey.get(k);
      if (!arr) {
        arr = [];
        optionsByKey.set(k, arr);
      }
      arr.push(c);
    };
    for (const raw of rows) {
      const rec = classifyRow(raw);
      if (rec && !byId.has(rec.id)) {
        byId.set(rec.id, rec);
        list.push(rec);
      } else if (!optionRows) {
        indexOption(classifyOptionRow(raw));
      }
    }
    if (optionRows) {
      for (const raw of optionRows) indexOption(classifyOptionRow(raw));
    }
    if (list.length === 0) throw new Error('no in-scope instruments in master');
    this.byId = byId;
    this.list = list;
    this.optionsByKey = optionsByKey;
    this.source = source;
    this.loadedAt = Date.now();
  }

  /** Never rejects. Resolves after the first load attempt (file / cache+download) has settled. */
  async start(): Promise<void> {
    if (this.opts.file) {
      try {
        const raw = JSON.parse(readFileSync(this.opts.file, 'utf8')) as unknown;
        if (!Array.isArray(raw)) throw new Error('master file is not a JSON array');
        this.setRows(raw as RawScrip[], 'file');
        this.log.info('instrument master loaded from file', { rows: this.size });
      } catch (e) {
        this.lastError = safeText(e);
        this.log.error('instrument master file failed — using built-in table', { err: this.lastError });
      }
      return;
    }
    // fast start from the cache, then refresh from the network
    const cached = this.readCache();
    if (cached) {
      try {
        this.setRows(cached.rows, 'cache', cached.options);
        this.log.info('instrument master loaded from cache', { rows: this.size, ageH: Math.round((Date.now() - cached.fetchedAt) / 3600000) });
      } catch (e) {
        this.log.warn('instrument cache unusable', { err: safeText(e) });
      }
    }
    await this.refresh();
    if (!this.stopped) {
      this.timer = setInterval(() => void this.refresh(), this.opts.refreshMs);
      this.timer.unref?.();
    }
  }

  /** Download + swap. Keeps the current data on any failure. */
  async refresh(): Promise<boolean> {
    try {
      const res = await this.fetchImpl(this.opts.url, { signal: AbortSignal.timeout(this.opts.timeoutMs), headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const len = Number(res.headers.get('content-length') ?? 0);
      if (len > MAX_DOWNLOAD_BYTES) throw new Error('master too large');
      const raw = (await res.json()) as unknown;
      if (!Array.isArray(raw)) throw new Error('master is not a JSON array');
      // filter first so the (large) raw array can be collected, and cache only the in-scope rows + option contracts
      const kept: RawScrip[] = [];
      const keptOpts: RawScrip[] = [];
      for (const r of raw as RawScrip[]) {
        if (!r || typeof r !== 'object') continue;
        if (classifyRow(r)) kept.push(slim(r));
        else if (classifyOptionRow(r)) keptOpts.push(slimOption(r));
      }
      this.setRows(kept, 'download', keptOpts);
      this.lastError = undefined;
      this.log.info('instrument master downloaded', { rows: this.size, options: keptOpts.length });
      this.writeCache({ v: 1, src: this.opts.url, fetchedAt: Date.now(), rows: kept, options: keptOpts });
      return true;
    } catch (e) {
      this.lastError = safeText(e);
      this.log.warn('instrument master download failed', { err: this.lastError, using: this.source });
      return false;
    }
  }

  private readCache(): CacheFile | null {
    try {
      const p = this.cachePath();
      if (!existsSync(p)) return null;
      const j = JSON.parse(readFileSync(p, 'utf8')) as CacheFile;
      return j && j.v === 1 && j.src === this.opts.url && Array.isArray(j.rows) ? j : null;
    } catch {
      return null;
    }
  }

  private writeCache(c: CacheFile): void {
    try {
      mkdirSync(this.opts.dataDir, { recursive: true });
      const gi = path.join(this.opts.dataDir, '.gitignore');
      if (!existsSync(gi)) writeFileSync(gi, '*\n');
      const tmp = this.cachePath() + `.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(c));
      renameSync(tmp, this.cachePath());
    } catch (e) {
      this.log.warn('could not write instrument cache', { err: safeText(e) });
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  resolve(id: string): InstrumentRecord | undefined {
    return this.byId.get(id);
  }

  /** Return all NFO/BFO option contracts matching this underlying index/equity. */
  optionContracts(rec: InstrumentRecord): OptionContract[] {
    const seg = rec.exchange === 'BSE' ? 'BFO' : 'NFO';
    return this.optionsByKey.get(`${seg}:${rec.ticker.toUpperCase()}`) ?? [];
  }

  /** Case-insensitive search; rank: exact ticker > ticker prefix > name prefix > substring. `q` may be "NSE:REL" to filter by exchange. */
  search(q: string, limit = 20): HubSymbol[] {
    return searchRecords(this.list, q, limit);
  }
}

function slim(r: RawScrip): RawScrip {
  return {
    token: r.token,
    symbol: r.symbol,
    name: r.name,
    expiry: r.expiry,
    lotsize: r.lotsize,
    instrumenttype: r.instrumenttype,
    exch_seg: r.exch_seg,
    tick_size: r.tick_size,
  };
}

function slimOption(r: RawScrip): RawScrip {
  return {
    token: r.token,
    symbol: r.symbol,
    name: r.name,
    expiry: r.expiry,
    strike: r.strike,
    instrumenttype: r.instrumenttype,
    exch_seg: r.exch_seg,
  };
}
