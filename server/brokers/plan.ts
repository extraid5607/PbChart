// Which native interval to fetch for each client interval, given what a broker serves natively. Aggregation (2h/4h from 1h, 1w
// from 1d, or e.g. 15m from 5m for a broker without 15m) happens in the hub, aligned to the 09:15 IST session open.

import { NATIVE, INTERVAL_PLAN, type ClientInterval, type IntervalPlan } from '../angel/limits';

export function planFor(native: readonly string[], interval: ClientInterval): IntervalPlan {
  const p = INTERVAL_PLAN[interval];
  if (native.includes(p.base)) return p;
  // find the largest finer native interval that divides the bar exactly (so buckets stay aligned to 09:15)
  const finer = native
    .filter((n) => n !== '1d' && NATIVE[n] && NATIVE[n].sec < p.barSec && p.barSec % NATIVE[n].sec === 0)
    .sort((a, b) => NATIVE[b].sec - NATIVE[a].sec);
  if (finer.length === 0 || p.base === '1d') throw new Error(`this broker cannot serve ${interval} candles`);
  return { base: finer[0], aggregate: { kind: 'intraday', bucketSec: p.barSec }, barSec: p.barSec };
}
