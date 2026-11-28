// A sanity check on candle TIMES for adapters whose time format we could not verify (Kotak, Groww). A broker that sends India wall-clock
// time labelled as UTC (or the reverse) would otherwise draw a whole chart five and a half hours out, which looks fine and is wrong.
// NSE/BSE regular sessions run 09:15–15:30 IST, so intraday candles that mostly fall outside 09:00–15:31 IST mean the clock is off.
// Better an error that says so than a confident wrong chart.

import type { CandleRow } from '../../shared/protocol';
import { DAY_SEC, istDay, istMinuteOfDay } from '../util/time';
import { BrokerError } from './errors';

const SESSION_START_MIN = 9 * 60;
const SESSION_END_MIN = 15 * 60 + 31;

/** Throws BrokerError('bad_request') when the candle times cannot be right. `base` is our interval ('5m', '1d' …). */
export function checkCandleTimes(rows: readonly CandleRow[], base: string, from: number, to: number, who: string): void {
  if (rows.length === 0) return;
  // 1) the times must lie around what we asked for (a day of slack for the broker's day boundaries)
  if (rows.every((r) => r[0] < from - DAY_SEC || r[0] > to + DAY_SEC)) {
    throw new BrokerError(`${who} returned candle times outside the range that was asked for, so they were not drawn.`, 'bad_request');
  }
  // 2) intraday candles belong inside the trading session
  if (base === '1d') return;
  const days = new Set<number>();
  let outside = 0;
  for (const r of rows) {
    days.add(istDay(r[0]));
    const m = istMinuteOfDay(r[0]);
    if (m < SESSION_START_MIN || m >= SESSION_END_MIN) outside++;
  }
  // a lone special session (Muhurat trading, an evening session) is legitimate: only judge a range that spans several days
  if (days.size >= 2 && rows.length >= 20 && outside / rows.length > 0.6) {
    throw new BrokerError(`${who} candle times do not fit the 09:15–15:30 IST market hours (its clock may be shifted), so they were not drawn.`, 'bad_request');
  }
}
