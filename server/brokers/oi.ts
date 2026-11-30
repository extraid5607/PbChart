// Shared Open Interest (OI & OI Change) aggregator, Max Pain solver, and expiry helpers for Indian Option Chains.

import type { BrokerId, OpenInterestSnapshot, OptionChainStrike } from '../../shared/protocol';
import { DAY_SEC, formatIstMinute } from '../util/time';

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

/** Canonical date helper if a numeric UNIX seconds expiry is given. */
export function normalizeExpiryDate(v: unknown): string | null {
  if (typeof v === 'string') {
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(v.trim());
    if (m) return m[1];
  }
  if (typeof v === 'number' && Number.isFinite(v) && v > 1e9) {
    const sec = v > 1e12 ? Math.floor(v / 1000) : Math.floor(v);
    return formatIstMinute(sec + DAY_SEC / 4).slice(0, 10);
  }
  return null;
}
