// Shared Open Interest (OI & OI Change) aggregator, Max Pain solver, and expiry helpers for Indian Option Chains.

import type { BrokerId, OpenInterestSnapshot, OptionChainStrike } from '../../shared/protocol';
import { DAY_SEC, formatIstMinute } from '../util/time';

export interface OptionContract {
  token: string;
  exchSeg: string;
  underlying: string;
  expiry: string;
  strike: number;
  opt: 'CE' | 'PE';
}

const MONTHS_MMM: Record<string, string> = {
  JAN: '01',
  FEB: '02',
  MAR: '03',
  APR: '04',
  MAY: '05',
  JUN: '06',
  JUL: '07',
  AUG: '08',
  SEP: '09',
  OCT: '10',
  NOV: '11',
  DEC: '12',
};

/** Select up to maxStrikes nearest to spot (or middle if spot is unknown) for bulk quote endpoints. */
export function pickAtmContracts(
  contracts: readonly OptionContract[],
  expiry: string,
  spot: number,
  maxStrikes = 24,
): { byStrike: Map<number, { ce?: OptionContract; pe?: OptionContract }>; tokens: string[] } {
  const byStrike = new Map<number, { ce?: OptionContract; pe?: OptionContract }>();
  for (const c of contracts) {
    if (c.expiry !== expiry) continue;
    let entry = byStrike.get(c.strike);
    if (!entry) {
      entry = {};
      byStrike.set(c.strike, entry);
    }
    if (c.opt === 'CE') entry.ce = c;
    else entry.pe = c;
  }
  const allStrikes = [...byStrike.keys()].sort((a, b) => a - b);
  let kept = allStrikes;
  if (allStrikes.length > maxStrikes) {
    let centerIdx = Math.floor(allStrikes.length / 2);
    if (spot > 0) {
      let bestDiff = Infinity;
      for (let i = 0; i < allStrikes.length; i++) {
        const d = Math.abs(allStrikes[i]! - spot);
        if (d < bestDiff) {
          bestDiff = d;
          centerIdx = i;
        }
      }
    }
    const half = Math.floor(maxStrikes / 2);
    const start = Math.max(0, Math.min(allStrikes.length - maxStrikes, centerIdx - half));
    kept = allStrikes.slice(start, start + maxStrikes);
  }
  const selected = new Map<number, { ce?: OptionContract; pe?: OptionContract }>();
  const tokens: string[] = [];
  for (const k of kept) {
    const pair = byStrike.get(k)!;
    selected.set(k, pair);
    if (pair.ce) tokens.push(pair.ce.token);
    if (pair.pe) tokens.push(pair.pe.token);
  }
  return { byStrike: selected, tokens };
}

/** Tracks first-seen OI per strike in a session when a broker endpoint omits prev_oi / oi_change. */
export class OptionBaseline {
  private readonly store = new Map<string, Map<number, { ce: number; pe: number }>>();

  diff(seriesKey: string, strike: number, side: 'ce' | 'pe', oi: number): number {
    let m = this.store.get(seriesKey);
    if (!m) {
      m = new Map();
      this.store.set(seriesKey, m);
    }
    const prev = m.get(strike);
    if (!prev) {
      m.set(strike, { ce: side === 'ce' ? oi : 0, pe: side === 'pe' ? oi : 0 });
      return 0;
    }
    if (prev[side] === 0 && oi > 0) prev[side] = oi;
    return oi - prev[side];
  }
}

/** Return YYYY-MM-DD in IST for filtering upcoming expiries cleanly. */
export function todayIstDate(nowMs: number): string {
  return formatIstMinute(Math.floor(nowMs / 1000)).slice(0, 10);
}

export function sortUpcomingExpiries(raw: Iterable<string>, nowMs: number): string[] {
  const today = todayIstDate(nowMs);
  const valid = new Set<string>();
  for (const e of raw) {
    const clean = e.trim().slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(clean) && clean >= today) valid.add(clean);
  }
  return [...valid].sort();
}

/** Max Pain: strike where total intrinsic payout of all open CE + PE contracts is minimized. */
export function computeMaxPain(strikes: readonly OptionChainStrike[]): number {
  if (strikes.length === 0) return 0;
  let bestStrike = strikes[0].strike;
  let bestLoss = Infinity;
  for (const candidate of strikes) {
    const s = candidate.strike;
    let totalLoss = 0;
    for (const row of strikes) {
      if (s > row.strike && row.ceOi > 0) totalLoss += (s - row.strike) * row.ceOi;
      if (s < row.strike && row.peOi > 0) totalLoss += (row.strike - s) * row.peOi;
    }
    if (totalLoss < bestLoss) {
      bestLoss = totalLoss;
      bestStrike = s;
    }
  }
  return bestStrike;
}

export function buildOpenInterestSnapshot(params: {
  sym: string;
  broker: BrokerId;
  expiry: string;
  expiries: string[];
  spot: number;
  strikes: OptionChainStrike[];
  updatedAt: number;
}): OpenInterestSnapshot {
  const sorted = [...params.strikes]
    .filter((s) => Number.isFinite(s.strike) && s.strike > 0)
    .sort((a, b) => a.strike - b.strike);

  let totalCeOi = 0;
  let totalPeOi = 0;
  let totalCeOiChg = 0;
  let totalPeOiChg = 0;
  for (const s of sorted) {
    totalCeOi += s.ceOi;
    totalPeOi += s.peOi;
    totalCeOiChg += s.ceOiChg;
    totalPeOiChg += s.peOiChg;
  }

  return {
    sym: params.sym,
    broker: params.broker,
    expiry: params.expiry,
    expiries: params.expiries,
    spot: params.spot,
    totalCeOi,
    totalPeOi,
    totalOi: totalCeOi + totalPeOi,
    totalCeOiChg,
    totalPeOiChg,
    pcr: totalCeOi > 0 ? Number((totalPeOi / totalCeOi).toFixed(3)) : 0,
    maxPain: computeMaxPain(sorted),
    updatedAt: params.updatedAt,
    strikes: sorted,
  };
}

/** Canonical date helper supporting YYYY-MM-DD, DDMMMYYYY / DD-MMM-YY(YY), and UNIX timestamps. */
export function normalizeExpiryDate(v: unknown): string | null {
  if (typeof v === 'string') {
    const t = v.trim().toUpperCase();
    const iso = /^(\d{4}-\d{2}-\d{2})/.exec(t);
    if (iso) return iso[1];
    const dmy = /^(\d{1,2})[- ]?([A-Z]{3})[- ]?(\d{2,4})$/.exec(t);
    if (dmy && MONTHS_MMM[dmy[2]!]) {
      const yr = dmy[3]!.length === 2 ? `20${dmy[3]}` : dmy[3]!;
      return `${yr}-${MONTHS_MMM[dmy[2]!]}-${dmy[1]!.padStart(2, '0')}`;
    }
    if (/^\d{10,13}$/.test(t)) return normalizeExpiryDate(Number(t));
  }
  if (typeof v === 'number' && Number.isFinite(v) && v > 1e9) {
    const sec = v > 1e12 ? Math.floor(v / 1000) : Math.floor(v);
    return formatIstMinute(sec + DAY_SEC / 4).slice(0, 10);
  }
  return null;
}
