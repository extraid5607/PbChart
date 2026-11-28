// Interval tables and Angel One getCandleData per-call day limits.
//
// UNVERIFIED: the day limits below are recalled from forum posts / docs and may be out of date (Angel changes them
// without notice). They are a CONFIG TABLE, overridable with env ANGEL_MAX_DAYS_JSON, e.g. '{"1m":15,"5m":50}'.
// Chunking uses (limit days) minus one minute per call, so a limit that is exactly right is never exceeded.

export const CLIENT_INTERVALS = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '1d', '1w'] as const;
export type ClientInterval = (typeof CLIENT_INTERVALS)[number];

/** Angel `interval` strings (UNVERIFIED spelling, recalled from the SDK docs). */
export type AngelInterval =
  | 'ONE_MINUTE'
  | 'THREE_MINUTE'
  | 'FIVE_MINUTE'
  | 'TEN_MINUTE'
  | 'FIFTEEN_MINUTE'
  | 'THIRTY_MINUTE'
  | 'ONE_HOUR'
  | 'ONE_DAY';

/** native intervals Angel serves, keyed by our short names (10m is not exposed to the browser but is kept in the table). */
export const NATIVE: Record<string, { angel: AngelInterval; sec: number }> = {
  '1m': { angel: 'ONE_MINUTE', sec: 60 },
  '3m': { angel: 'THREE_MINUTE', sec: 180 },
  '5m': { angel: 'FIVE_MINUTE', sec: 300 },
  '10m': { angel: 'TEN_MINUTE', sec: 600 },
  '15m': { angel: 'FIFTEEN_MINUTE', sec: 900 },
  '30m': { angel: 'THIRTY_MINUTE', sec: 1800 },
  '1h': { angel: 'ONE_HOUR', sec: 3600 },
  '1d': { angel: 'ONE_DAY', sec: 86400 },
};

/** What the hub fetches for each client interval, and how it post-processes. */
export interface IntervalPlan {
  /** native interval to fetch (key of NATIVE) */
  base: string;
  /** aggregation applied after fetching (hub-side) */
  aggregate?: { kind: 'intraday'; bucketSec: number } | { kind: 'weekly' };
  /** nominal bar length in seconds (used for sanity and cache keys) */
  barSec: number;
}

export const INTERVAL_PLAN: Record<ClientInterval, IntervalPlan> = {
  '1m': { base: '1m', barSec: 60 },
  '3m': { base: '3m', barSec: 180 },
  '5m': { base: '5m', barSec: 300 },
  '15m': { base: '15m', barSec: 900 },
  '30m': { base: '30m', barSec: 1800 },
  '1h': { base: '1h', barSec: 3600 },
  '2h': { base: '1h', aggregate: { kind: 'intraday', bucketSec: 7200 }, barSec: 7200 },
  '4h': { base: '1h', aggregate: { kind: 'intraday', bucketSec: 14400 }, barSec: 14400 },
  '1d': { base: '1d', barSec: 86400 },
  '1w': { base: '1d', aggregate: { kind: 'weekly' }, barSec: 7 * 86400 },
};

export function isClientInterval(s: string): s is ClientInterval {
  return (CLIENT_INTERVALS as readonly string[]).includes(s);
}

/** UNVERIFIED recollection of the max span (days) of one getCandleData call per native interval. */
export const DEFAULT_MAX_DAYS: Record<string, number> = {
  '1m': 30,
  '3m': 60,
  '5m': 100,
  '10m': 100,
  '15m': 200,
  '30m': 200,
  '1h': 400,
  '1d': 2000,
};

/** Merge defaults with an env override (JSON object of positive integers). Throws a clear error on malformed JSON. */
export function parseMaxDays(json: string | undefined): Record<string, number> {
  const out = { ...DEFAULT_MAX_DAYS };
  if (!json || !json.trim()) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error('ANGEL_MAX_DAYS_JSON is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('ANGEL_MAX_DAYS_JSON must be a JSON object');
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (!(k in NATIVE)) throw new Error(`ANGEL_MAX_DAYS_JSON: unknown interval "${k}"`);
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 10000) throw new Error(`ANGEL_MAX_DAYS_JSON: bad value for "${k}"`);
    out[k] = v;
  }
  return out;
}
