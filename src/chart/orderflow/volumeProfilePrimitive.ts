// Visible-range volume profile drawn as a horizontal histogram on the right edge of the pane, with the point of control (POC)
// and the 70 % value area (VAH / VAL). Computed from the candles on screen (see analytics/volumeProfile.ts: candle volume is
// spread over each candle's range — an approximation of volume-at-price, not exact traded volume).

import { computeVolumeProfile } from '../../analytics/volumeProfile';
import type { VolumeProfile } from '../../analytics/types';
import type { Candle } from '../../types';
import { withAlpha, type Palette } from '../format';
import { BasePrimitive } from '../overlays';

export interface VolumeProfileDeps {
  candles: () => readonly Candle[];
  palette: () => Palette;
  fmtPrice: (p: number) => string;
}

const FONT = '"Inter Variable", system-ui, sans-serif';

export class VolumeProfilePrimitive extends BasePrimitive {
  private cacheKey = '';
  private cache: VolumeProfile | null = null;

  constructor(private readonly d: VolumeProfileDeps) {
    super('bottom');
  }

  refresh(): void {
    this.cacheKey = '';
    this.redraw();
  }

  private profileFor(vis: Candle[], rows: number): VolumeProfile | null {
    const last = vis[vis.length - 1];
    const key = `${vis[0].t}|${last.t}|${vis.length}|${last.v}|${last.h}|${last.l}|${rows}`;
    if (key !== this.cacheKey) {
      this.cache = computeVolumeProfile(vis, { rows, valueAreaPct: 0.7 });
      this.cacheKey = key;
    }
    return this.cache;
  }

  protected paint(ctx: CanvasRenderingContext2D, hpr: number, vpr: number, w: number): void {
    const chart = this.chart!;
    const series = this.series!;
    const range = chart.timeScale().getVisibleLogicalRange();
    const candles = this.d.candles();
    if (!range || candles.length < 2) return;
    const i0 = Math.max(0, Math.ceil(range.from));
    const i1 = Math.min(candles.length - 1, Math.floor(range.to));
    if (i1 - i0 < 1) return;
    const vis = candles.slice(i0, i1 + 1);
    let pMin = Infinity;
    let pMax = -Infinity;
    for (const c of vis) {
      if (c.l < pMin) pMin = c.l;
      if (c.h > pMax) pMax = c.h;
    }
    const yMax = series.priceToCoordinate(pMax);
    const yMin = series.priceToCoordinate(pMin);
    if (yMax === null || yMin === null) return;
    const spanPx = Math.abs((yMin as number) - (yMax as number));
    const rows = Math.max(8, Math.min(120, Math.round(spanPx / 6)));
    const vp = this.profileFor(vis, rows);
    if (!vp) return;

    const pal = this.d.palette();
    const Y = (p: number): number => {
      const y = series.priceToCoordinate(p);
      return y === null ? NaN : (y as number) * vpr;
    };
    const right = w * hpr;
    const maxW = right * 0.22;
    let maxVol = 0;
    for (const r of vp.rows) if (r.vol > maxVol) maxVol = r.vol;
    if (!(maxVol > 0)) return;

    ctx.save();
    for (let i = 0; i < vp.rows.length; i++) {
      const r = vp.rows[i];
      const yT = Y(r.pHigh);
      const yB = Y(r.pLow);
      if (!Number.isFinite(yT) || !Number.isFinite(yB)) continue;
      const inVa = r.pHigh > vp.val && r.pLow < vp.vah;
      const a = inVa ? 0.55 : 0.28;
      const wTot = (r.vol / maxVol) * maxW;
      const wBuy = r.vol > 0 ? (r.buyVol / r.vol) * wTot : 0;
      const wSell = wTot - wBuy;
      const h = Math.max(1, yB - yT - 1);
      ctx.fillStyle = withAlpha(pal.down, a);
      ctx.fillRect(right - wSell, yT + 0.5, wSell, h);
      ctx.fillStyle = withAlpha(pal.up, a);
      ctx.fillRect(right - wSell - wBuy, yT + 0.5, wBuy, h);
    }

    const line = (price: number, color: string, label: string, dash: number[]): void => {
      const y = Y(price);
      if (!Number.isFinite(y)) return;
      ctx.setLineDash(dash.map((d) => d * hpr));
      ctx.strokeStyle = color;
      ctx.lineWidth = Math.max(1, hpr);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(right, y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.font = `600 ${10 * vpr}px ${FONT}`;
      ctx.fillStyle = color;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'bottom';
      ctx.fillText(`${label} ${this.d.fmtPrice(price)}`, right - maxW - 6 * hpr, y - 2 * vpr);
    };
    const poc = vp.rows[vp.pocIndex];
    line((poc.pLow + poc.pHigh) / 2, withAlpha(pal.warn, 0.9), 'POC', [6, 3]);
    line(vp.vah, withAlpha(pal.text, 0.7), 'VAH', [2, 4]);
    line(vp.val, withAlpha(pal.text, 0.7), 'VAL', [2, 4]);
    ctx.restore();
  }
}
