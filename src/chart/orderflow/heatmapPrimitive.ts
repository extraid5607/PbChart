// Depth heatmap: resting order-book quantity over time and price (bright = large resting size). The grid from
// DepthHeatmapBuffer is rasterised once per update into a small offscreen canvas (one pixel per cell) and the GPU scales it to
// the chart on every frame, so panning and zooming stay smooth even with ~200 000 cells.

import type { HeatmapGrid } from '../../analytics/types';
import type { OrderFlowFeed } from './flow';
import { BasePrimitive } from '../overlays';
import { logicalToX, type LogicalScale, type TimeMapper } from '../timeMapper';

export interface HeatmapDeps {
  flow: () => OrderFlowFeed | null;
  mapper: TimeMapper;
}

/** colour ramp (premultiplied-free RGBA): transparent → deep blue → cyan → amber → white */
const STOPS: [number, number, number, number, number][] = [
  [0, 10, 20, 70, 0],
  [0.12, 24, 52, 150, 70],
  [0.4, 20, 170, 210, 150],
  [0.7, 250, 200, 50, 205],
  [1, 255, 255, 255, 240],
];

function buildLut(): Uint32Array {
  const lut = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    const v = i / 255;
    let k = 1;
    while (k < STOPS.length - 1 && STOPS[k][0] < v) k++;
    const a = STOPS[k - 1];
    const b = STOPS[k];
    const f = b[0] === a[0] ? 0 : (v - a[0]) / (b[0] - a[0]);
    const c = [1, 2, 3, 4].map((j) => Math.round(a[j] + (b[j] - a[j]) * f));
    lut[i] = ((c[3] << 24) | (c[2] << 16) | (c[1] << 8) | c[0]) >>> 0; // little-endian ABGR = RGBA bytes
  }
  return lut;
}
const LUT = buildLut();

export class HeatmapPrimitive extends BasePrimitive {
  private src: HTMLCanvasElement | null = null;
  private geo: { t0: number; colMs: number; cols: number; pLow: number; rowSize: number; rows: number } | null = null;
  private lastBuild = 0;
  /** what the last paint did (diagnostics / browser tests) */
  lastPaint = 'never';

  constructor(private readonly d: HeatmapDeps) {
    super('bottom');
  }

  /** rasterise the newest grid (call at most a few times per second) */
  refresh(force = false): void {
    const now = performance.now();
    if (!force && now - this.lastBuild < 200) return;
    this.lastBuild = now;
    const grid = this.d.flow()?.heatmap() ?? null;
    if (!grid || grid.cols < 1 || !(grid.maxQty > 0)) {
      this.geo = null;
      this.redraw();
      return;
    }
    this.raster(grid);
    this.redraw();
  }

  private raster(g: HeatmapGrid): void {
    if (!this.src) this.src = document.createElement('canvas');
    const cv = this.src;
    if (cv.width !== g.cols || cv.height !== g.rows) {
      cv.width = g.cols;
      cv.height = g.rows;
    }
    const cx = cv.getContext('2d');
    if (!cx) return;
    const img = cx.createImageData(g.cols, g.rows);
    const px = new Uint32Array(img.data.buffer);
    // size is relative to the largest quantity in view; sqrt keeps mid-size walls visible next to one huge order
    const inv = 1 / (g.maxQty * 0.7);
    for (let c = 0; c < g.cols; c++) {
      for (let r = 0; r < g.rows; r++) {
        const q = g.data[c * g.rows + r];
        if (q <= 0) continue;
        const v = Math.min(1, Math.sqrt(q * inv));
        px[(g.rows - 1 - r) * g.cols + c] = LUT[(v * 255) | 0];
      }
    }
    cx.putImageData(img, 0, 0);
    this.geo = { t0: g.t0, colMs: g.colMs, cols: g.cols, pLow: g.pLow, rowSize: g.rowSize, rows: g.rows };
  }

  protected paint(ctx: CanvasRenderingContext2D, hpr: number, vpr: number): void {
    const g = this.geo;
    const src = this.src;
    if (!g || !src) {
      this.lastPaint = 'no grid';
      return;
    }
    const chart = this.chart!;
    const series = this.series!;
    const ts = chart.timeScale();
    const xl = logicalToX(ts as unknown as LogicalScale, this.d.mapper.timeToLogical(g.t0 / 1000));
    const xr = logicalToX(ts as unknown as LogicalScale, this.d.mapper.timeToLogical((g.t0 + g.cols * g.colMs) / 1000));
    const yT = series.priceToCoordinate(g.pLow + g.rows * g.rowSize);
    const yB = series.priceToCoordinate(g.pLow);
    if (xl === null || xr === null || yT === null || yB === null) {
      this.lastPaint = `null coords ${xl} ${xr} ${yT} ${yB}`;
      return;
    }
    const x = xl * hpr;
    const wpx = (xr - xl) * hpr;
    const y = (yT as number) * vpr;
    const hpx = ((yB as number) - (yT as number)) * vpr;
    this.lastPaint = `x=${x.toFixed(0)} w=${wpx.toFixed(0)} y=${y.toFixed(0)} h=${hpx.toFixed(0)}`;
    if (!(wpx > 0) || !(hpx > 0)) return;
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(src, 0, 0, g.cols, g.rows, x, y, wpx, hpx);
    ctx.restore();
  }
}
