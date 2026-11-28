// Local order book for Binance's diff-depth stream ("How to manage a local order book correctly" in Binance's public docs):
//   1. subscribe to <symbol>@depth@100ms and BUFFER events,
//   2. fetch a REST snapshot (limit=1000) -> lastUpdateId,
//   3. drop buffered events with u <= lastUpdateId; the first kept event must satisfy U <= lastUpdateId+1 <= u,
//   4. apply every later event in order; if U > previous u + 1 an event was lost -> resync from a fresh snapshot,
//   5. quantity "0" removes a level.
// The @depth20 stream only covers the first 20 levels (a few cents for BTCUSDT), which is useless for a heatmap; this gives
// depth as far as the snapshot reached plus every level that has traded or been re-quoted since.
// UNVERIFIED against the live exchange (the build sandbox cannot reach Binance): the algorithm follows the public docs and is
// tested with a scripted feed only.

import type { DepthSnapshot } from '../types';

export interface DepthDiff {
  /** first update id in the event */
  U: number;
  /** final update id in the event */
  u: number;
  b: [string, string][];
  a: [string, string][];
}

export type DiffResult = 'ok' | 'gap';

const MAX_BUFFER = 1500;
const MAX_STORED = 6000;

function num(x: unknown): number {
  return typeof x === 'number' ? x : parseFloat(String(x));
}

export class LocalBook {
  private bids = new Map<number, number>();
  private asks = new Map<number, number>();
  private lastU = 0;
  private buf: DepthDiff[] = [];
  private hasSnapshot = false;
  private synced = false;

  /** true once a snapshot has been applied and the diff chain is continuous */
  get ready(): boolean {
    return this.synced;
  }

  get size(): number {
    return this.bids.size + this.asks.size;
  }

  reset(): void {
    this.bids.clear();
    this.asks.clear();
    this.buf = [];
    this.lastU = 0;
    this.hasSnapshot = false;
    this.synced = false;
  }

  private static valid(ev: DepthDiff): boolean {
    return !!ev && Number.isFinite(ev.U) && Number.isFinite(ev.u) && ev.u >= ev.U && Array.isArray(ev.b) && Array.isArray(ev.a);
  }

  private applyRows(m: Map<number, number>, rows: [string, string][]): void {
    for (const r of rows) {
      const p = num(r?.[0]);
      const q = num(r?.[1]);
      if (!Number.isFinite(p) || !Number.isFinite(q) || p <= 0) continue;
      if (q <= 0) m.delete(p);
      else m.set(p, q);
    }
  }

  private apply(ev: DepthDiff): void {
    this.applyRows(this.bids, ev.b);
    this.applyRows(this.asks, ev.a);
    this.lastU = ev.u;
  }

  /** Feed one diff event. 'gap' = continuity lost: call reset() and fetch a new snapshot. */
  onDiff(ev: DepthDiff): DiffResult {
    if (!LocalBook.valid(ev)) return 'ok'; // ignore garbage, never corrupt the book
    if (!this.hasSnapshot) {
      this.buf.push(ev);
      return this.buf.length > MAX_BUFFER ? 'gap' : 'ok';
    }
    if (ev.u <= this.lastU) return 'ok'; // duplicate / already covered by the snapshot
    if (ev.U > this.lastU + 1) return 'gap';
    this.apply(ev);
    return 'ok';
  }

  /** Install a REST snapshot and replay the buffered events. Returns 'gap' when the snapshot is too old to bridge to the stream. */
  loadSnapshot(lastUpdateId: number, bids: [string, string][], asks: [string, string][]): DiffResult {
    if (!Number.isFinite(lastUpdateId)) return 'gap';
    this.bids.clear();
    this.asks.clear();
    this.applyRows(this.bids, bids);
    this.applyRows(this.asks, asks);
    this.lastU = lastUpdateId;
    this.hasSnapshot = true;
    const pending = this.buf.filter((e) => e.u > lastUpdateId);
    this.buf = [];
    for (const ev of pending) {
      if (ev.U > this.lastU + 1) {
        // a hole between the snapshot and the first event (snapshot too old) or inside the stream
        this.reset();
        return 'gap';
      }
      this.apply(ev);
    }
    this.synced = true;
    return 'ok';
  }

  /** Levels within ±pct of the mid price, best first. Null while not synced or if the book is crossed (a sign of corruption). */
  snapshot(t: number, pct = 0.03): DepthSnapshot | null {
    if (!this.synced) return null;
    let bestBid = -Infinity;
    let bestAsk = Infinity;
    for (const p of this.bids.keys()) if (p > bestBid) bestBid = p;
    for (const p of this.asks.keys()) if (p < bestAsk) bestAsk = p;
    if (!Number.isFinite(bestBid) || !Number.isFinite(bestAsk)) return null;
    if (bestBid >= bestAsk) return null;
    const mid = (bestBid + bestAsk) / 2;
    const lo = mid * (1 - pct);
    const hi = mid * (1 + pct);
    this.prune(mid);
    const bids: { p: number; q: number }[] = [];
    const asks: { p: number; q: number }[] = [];
    for (const [p, q] of this.bids) if (p >= lo) bids.push({ p, q });
    for (const [p, q] of this.asks) if (p <= hi) asks.push({ p, q });
    bids.sort((a, b) => b.p - a.p);
    asks.sort((a, b) => a.p - b.p);
    return { t, bids, asks };
  }

  /** Levels far from the market that never update would pile up forever; keep the map bounded. */
  private prune(mid: number): void {
    for (const m of [this.bids, this.asks]) {
      if (m.size <= MAX_STORED) continue;
      const far = [...m.keys()].sort((a, b) => Math.abs(b - mid) - Math.abs(a - mid));
      for (let i = 0; i < far.length - MAX_STORED; i++) m.delete(far[i]);
    }
  }
}
