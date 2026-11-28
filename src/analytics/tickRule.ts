// Approximate trade classification for markets without a trade feed (Indian equities via Angel One quotes).
// Every Trade it returns has approx: true — the footprint built from it is an estimate, not exchange-reported aggressor data.

import type { Trade } from '../types';

export class TickRuleClassifier {
  private prevCum = NaN;
  private prevLtp = NaN;
  private lastSide: 'buy' | 'sell' = 'buy';

  reset(): void {
    this.prevCum = NaN;
    this.prevLtp = NaN;
    this.lastSide = 'buy';
  }

  /** Feed one quote update. Returns a Trade when volume was traded since the previous call. */
  push(ltp: number, cumVolume: number, tsMs: number, bid?: number, ask?: number): Trade | null {
    if (!Number.isFinite(ltp) || !Number.isFinite(cumVolume) || cumVolume < 0) return null;
    if (Number.isNaN(this.prevCum)) {
      this.prevCum = cumVolume;
      this.prevLtp = ltp;
      return null;
    }
    const delta = cumVolume - this.prevCum;
    if (delta < 0) {
      // a large drop means a new session (cumulative volume restarted): re-baseline. A small dip is an out-of-order packet: ignore it.
      if (cumVolume < this.prevCum * 0.5) {
        this.prevCum = cumVolume;
        this.prevLtp = ltp;
        this.lastSide = 'buy';
      }
      return null;
    }
    const prevLtp = this.prevLtp;
    this.prevLtp = ltp;
    if (delta === 0) return null;
    this.prevCum = cumVolume;

    let side: 'buy' | 'sell';
    if (ask !== undefined && Number.isFinite(ask) && ask > 0 && ltp >= ask) side = 'buy';
    else if (bid !== undefined && Number.isFinite(bid) && bid > 0 && ltp <= bid) side = 'sell';
    else if (ltp > prevLtp) side = 'buy';
    else if (ltp < prevLtp) side = 'sell';
    else side = this.lastSide;
    this.lastSide = side;
    return { t: tsMs, p: ltp, q: delta, side, approx: true };
  }
}
