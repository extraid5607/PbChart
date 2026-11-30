// Previous-trading-day Open Interest (prev_oi) loader from official public NSE & BSE UDiFF F&O BhavCopy archives.
// Used so brokers whose live quote API returns only current OI (e.g., Angel One FULL quote) still compute exact full-day
// OI Change (current OI - previous session EOD OI), matching NSE / Sensibull full-day OI Change.

import { inflateRawSync } from 'node:zlib';
import { DAY_SEC, formatIstMinute } from '../util/time';
import { canonicalIndexTicker } from './symbols';

export function prevOiKey(exchange: 'NSE' | 'BSE', underlying: string, expiry: string, strike: number, opt: 'CE' | 'PE'): string {
  return `${exchange}:${underlying.toUpperCase()}|${expiry}|${strike}|${opt}`;
}

export function lookupPrevOi(
  prevMap: ReadonlyMap<string, number>,
  recExchange: string,
  ticker: string,
  expiry: string,
  strike: number,
  opt: 'CE' | 'PE',
): number | undefined {
  const ex = recExchange === 'BSE' || recExchange === 'BFO' ? 'BSE' : 'NSE';
  return prevMap.get(prevOiKey(ex, ticker, expiry, strike, opt));
}

/** Extract the first CSV payload from an uncompressed or Deflate PKZIP buffer (single-entry NSE archives). */
export function unzipFirstEntry(buf: Buffer): string {
  if (buf.length < 30 || buf.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('Not a valid ZIP archive');
  }
  const method = buf.readUInt16LE(8);
  const compSize = buf.readUInt32LE(18);
  const nameLen = buf.readUInt16LE(26);
  const extraLen = buf.readUInt16LE(28);
  const start = 30 + nameLen + extraLen;
  const slice = compSize > 0 && start + compSize <= buf.length ? buf.subarray(start, start + compSize) : buf.subarray(start);
  if (method === 0) return slice.toString('utf8');
  if (method === 8) return inflateRawSync(slice).toString('utf8');
  throw new Error(`Unsupported ZIP compression method ${method}`);
}

/** Parse NSE/BSE UDiFF F&O BhavCopy CSV lines into prevOiKey -> OpnIntrst map. */
export function parseUdiffBhavCopy(csvText: string, exchange: 'NSE' | 'BSE', out = new Map<string, number>()): Map<string, number> {
  const lines = csvText.split(/\r?\n/);
  if (lines.length < 2) return out;
  const header = lines[0]!.split(',').map((h) => h.trim());
  const idx = (name: string) => header.indexOf(name);
  const iTckr = idx('TckrSymb');
  const iExp = idx('XpryDt');
  const iStrk = idx('StrkPric');
  const iOpt = idx('OptnTp');
  const iOi = idx('OpnIntrst');
  if (iTckr < 0 || iExp < 0 || iStrk < 0 || iOpt < 0 || iOi < 0) return out;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cols = line.split(',');
    const opt = (cols[iOpt] ?? '').trim().toUpperCase();
    if (opt !== 'CE' && opt !== 'PE') continue;
    const strike = Number(cols[iStrk]);
    const oi = Number(cols[iOi]);
    if (!Number.isFinite(strike) || strike <= 0 || !Number.isFinite(oi) || oi < 0) continue;
    const rawSym = (cols[iTckr] ?? '').trim();
    const exp = (cols[iExp] ?? '').trim().slice(0, 10);
    if (!rawSym || !/^\d{4}-\d{2}-\d{2}$/.test(exp)) continue;
    const canonical = (canonicalIndexTicker(rawSym) ?? rawSym).toUpperCase().replace(/\s+/g, '');
    out.set(prevOiKey(exchange, canonical, exp, strike, opt), oi);
  }
  return out;
}

/** Candidate prior IST trading dates strictly before today (YYYY-MM-DD), skipping Saturday/Sunday. */
export function priorWeekdaysIst(nowMs: number, count = 6): string[] {
  const todayStr = formatIstMinute(Math.floor(nowMs / 1000)).slice(0, 10);
  const [y, m, d] = todayStr.split('-').map(Number);
  const utcMid = Date.UTC(y!, m! - 1, d!, 6, 0, 0); // noon IST on todayStr
  const out: string[] = [];
  for (let offset = 1; offset <= 12 && out.length < count; offset++) {
    const tMs = utcMid - offset * DAY_SEC * 1000;
    const dt = new Date(tMs);
    const dow = dt.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    out.push(formatIstMinute(Math.floor(tMs / 1000)).slice(0, 10));
  }
  return out;
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export class PrevOiStore {
  private cachedForDate = '';
  private cachedAt = 0;
  private inflight: Promise<Map<string, number>> | null = null;

  async get(nowMs: number, fetchImpl: typeof fetch = fetch): Promise<Map<string, number>> {
    const today = formatIstMinute(Math.floor(nowMs / 1000)).slice(0, 10);
    if (this.inflight && this.cachedForDate === today && nowMs - this.cachedAt < 12 * 3_600_000) {
      return this.inflight;
    }
    this.cachedForDate = today;
    this.cachedAt = nowMs;
    this.inflight = this.fetchLatest(nowMs, fetchImpl).then((map) => {
      // Do not pin an empty map for 12h if both network archives were momentarily unreachable
      if (map.size === 0) this.cachedAt = nowMs - 11.9 * 3_600_000;
      return map;
    });
    return this.inflight;
  }

  private async fetchLatest(nowMs: number, fetchImpl: typeof fetch): Promise<Map<string, number>> {
    const dates = priorWeekdaysIst(nowMs, 5);

    const loadNse = async (): Promise<Map<string, number>> => {
      const nseMap = new Map<string, number>();
      for (const dt of dates) {
        const compact = dt.replace(/-/g, '');
        const url = `https://nsearchives.nseindia.com/content/fo/BhavCopy_NSE_FO_0_0_0_${compact}_F_0000.csv.zip`;
        try {
          const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000), headers: { 'user-agent': UA, accept: '*/*' } });
          if (!res.ok) continue;
          const buf = Buffer.from(await res.arrayBuffer());
          const csv = unzipFirstEntry(buf);
          parseUdiffBhavCopy(csv, 'NSE', nseMap);
          if (nseMap.size > 0) return nseMap;
        } catch {
          /* try earlier trading day (holiday fallback) */
        }
      }
      return nseMap;
    };

    const loadBse = async (): Promise<Map<string, number>> => {
      const bseMap = new Map<string, number>();
      for (const dt of dates) {
        const compact = dt.replace(/-/g, '');
        const url = `https://www.bseindia.com/download/BhavCopy/Derivative/BhavCopy_BSE_FO_0_0_0_${compact}_F_0000.csv`;
        try {
          const res = await fetchImpl(url, {
            signal: AbortSignal.timeout(10_000),
            headers: { 'user-agent': UA, referer: 'https://www.bseindia.com/', accept: 'text/csv,*/*' },
          });
          if (!res.ok) continue;
          const csv = await res.text();
          if (csv.includes('TckrSymb') && csv.includes('OpnIntrst')) {
            parseUdiffBhavCopy(csv, 'BSE', bseMap);
            if (bseMap.size > 0) return bseMap;
          }
        } catch {
          /* try earlier trading day */
        }
      }
      return bseMap;
    };

    const [nseRes, bseRes] = await Promise.allSettled([loadNse(), loadBse()]);
    const merged = new Map<string, number>();
    if (nseRes.status === 'fulfilled') for (const [k, v] of nseRes.value) merged.set(k, v);
    if (bseRes.status === 'fulfilled') for (const [k, v] of bseRes.value) merged.set(k, v);
    return merged;
  }
}

export const sharedPrevOi = new PrevOiStore();
