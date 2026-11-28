// Depth heatmap accumulation (crypto order book). Columns are time slices of `colMs`; each column keeps the MAXIMUM resting
// quantity seen per price row in that slice, so short-lived walls stay visible. Memory: maxCols * rows * 4 bytes.

import type { DepthSnapshot } from '../types';
import type { HeatmapGrid } from './types';

export interface HeatmapOptions {
  colMs: number;
  maxCols: number;
  rows: number;
}

const EPS = 1e-9;

export class DepthHeatmapBuffer {
  private readonly ring: Float32Array;
  /** absolute column number stored in each ring slot (-1 = empty) */
  private readonly slotCol: Float64Array;
  private readonly out: Float32Array;
  private newest = -Infinity;
  private oldest = Infinity;
  private pLow = NaN;
  private rowSize = NaN;
  private readonly tmp: Float32Array;

  constructor(private readonly o: HeatmapOptions) {
    this.ring = new Float32Array(o.maxCols * o.rows);
    this.out = new Float32Array(o.maxCols * o.rows);
    this.tmp = new Float32Array(o.rows);
    this.slotCol = new Float64Array(o.maxCols).fill(-1);
  }

  private rowOf(price: number): number {
    return Math.floor((price - this.pLow) / this.rowSize + EPS);
  }

  /** Re-centre the price axis. A shift smaller than half the window re-bins existing columns; anything else clears them. */
  setWindow(centerPrice: number, rowSize: number): void {
    if (!(rowSize > 0) || !Number.isFinite(centerPrice)) return;
    const { rows } = this.o;
    const pLow = Math.floor((centerPrice - (rows * rowSize) / 2) / rowSize + EPS) * rowSize;
    if (Number.isNaN(this.pLow)) {
      this.pLow = pLow;
      this.rowSize = rowSize;
      return;
    }
    const sameSize = Math.abs(rowSize - this.rowSize) < 1e-12;
    const shift = Math.round((pLow - this.pLow) / rowSize);
    if (!sameSize || Math.abs(shift) > rows / 2) {
      this.ring.fill(0);
      this.slotCol.fill(-1);
      this.newest = -Infinity;
      this.oldest = Infinity;
    } else if (shift !== 0) {
      for (let s = 0; s < this.o.maxCols; s++) {
        if (this.slotCol[s] < 0) continue;
        const base = s * rows;
        const copy = this.ring.slice(base, base + rows);
        this.ring.fill(0, base, base + rows);
        // new row r corresponds to old row r + shift
        for (let r = 0; r < rows; r++) {
          const src = r + shift;
          if (src >= 0 && src < rows) this.ring[base + r] = copy[src];
        }
      }
    }
    this.pLow = pLow;
    this.rowSize = rowSize;
  }

  push(snap: DepthSnapshot): void {
    if (Number.isNaN(this.pLow) || !Number.isFinite(snap.t)) return;
    const { rows, maxCols, colMs } = this.o;
    const col = Math.floor(snap.t / colMs);
    if (col < this.newest - maxCols + 1) return; // older than the ring can hold
    const slot = ((col % maxCols) + maxCols) % maxCols;
    const base = slot * rows;
    if (this.slotCol[slot] !== col) {
      this.ring.fill(0, base, base + rows);
      this.slotCol[slot] = col;
    }
    if (col > this.newest) this.newest = col;
    const lowest = this.newest - maxCols + 1;
    this.oldest = Math.max(lowest, Math.min(this.oldest, col));

    // levels that share a row add up within one snapshot; the column keeps the max over snapshots
    this.tmp.fill(0);
    for (const l of snap.bids) this.add(l.p, l.q);
    for (const l of snap.asks) this.add(l.p, l.q);
    for (let r = 0; r < rows; r++) if (this.tmp[r] > this.ring[base + r]) this.ring[base + r] = this.tmp[r];
  }

  private add(p: number, q: number): void {
    const r = this.rowOf(p);
    if (r >= 0 && r < this.o.rows && q > 0) this.tmp[r] += q;
  }

  grid(): HeatmapGrid | null {
    if (Number.isNaN(this.pLow) || this.newest === -Infinity) return null;
    const { rows, maxCols, colMs } = this.o;
    const first = Math.max(this.oldest, this.newest - maxCols + 1);
    const cols = this.newest - first + 1;
    let maxQty = 0;
    for (let c = 0; c < cols; c++) {
      const absCol = first + c;
      const slot = ((absCol % maxCols) + maxCols) % maxCols;
      const dst = c * rows;
      if (this.slotCol[slot] === absCol) {
        const src = slot * rows;
        for (let r = 0; r < rows; r++) {
          const v = this.ring[src + r];
          this.out[dst + r] = v;
          if (v > maxQty) maxQty = v;
        }
      } else this.out.fill(0, dst, dst + rows);
    }
    return { t0: first * colMs, colMs, cols, pLow: this.pLow, rowSize: this.rowSize, rows, data: this.out.subarray(0, cols * rows), maxQty };
  }

  clear(): void {
    this.ring.fill(0);
    this.slotCol.fill(-1);
    this.newest = -Infinity;
    this.oldest = Infinity;
    this.pLow = NaN;
    this.rowSize = NaN;
  }
}
