// Footprint renderer: for every bar that has trade data, draws the volume traded at each price row
// (sell-aggressor volume on the left, buy-aggressor volume on the right), the point of control, diagonal imbalances,
// stacked imbalances and a delta/volume footer. Bars without trade data (history from before the chart was opened) are
// left to the normal candlesticks underneath.
//
// Level of detail, chosen per bar from the pixel size on screen:
//   • bar < 12 px wide ........ nothing extra (the candle shows)
//   • narrow, or rows too thin . a volume-at-price profile mirrored around the bar's centre
//   • wide and rows >= 9 px ... full numbers ("bid  ask") in every row

import type { FootprintBar } from '../../analytics/types';
import { stackedImbalances } from '../../analytics/footprint';
import type { Candle } from '../../types';
import { withAlpha, type Palette } from '../format';
import { BasePrimitive } from '../overlays';
import { fmtQty, fmtSigned } from './format';
import type { OrderFlowFeed } from './flow';

export interface FootprintDeps {
  candles: () => readonly Candle[];
  flow: () => OrderFlowFeed | null;
  palette: () => Palette;
}

const FONT = '"Inter Variable", system-ui, sans-serif';

export class FootprintPrimitive extends BasePrimitive {
  constructor(private readonly d: FootprintDeps) {
    super('top');
  }

  refresh(): void {
    this.redraw();
  }

  protected paint(ctx: CanvasRenderingContext2D, hpr: number, vpr: number): void {
    const chart = this.chart!;
    const series = this.series!;
    const ts = chart.timeScale();
    const range = ts.getVisibleLogicalRange();
    const flow = this.d.flow();
    const candles = this.d.candles();
    if (!range || !flow || candles.length === 0) return;
    const { byT } = flow.footprint();
    if (byT.size === 0) return;

    const n = candles.length;
    const i0 = Math.max(0, Math.floor(range.from) - 1);
    const i1 = Math.min(n - 1, Math.ceil(range.to) + 1);
    const xa = ts.logicalToCoordinate(i0 as never);
    const xb = ts.logicalToCoordinate((i0 + 1) as never);
    if (xa === null || xb === null) return;
    const barPx = (xb as number) - (xa as number);
    if (!(barPx >= 12)) return;

    const row = flow.config.fpRow;
    const pal = this.d.palette();
    const firstComplete = flow.firstCompleteBar;
    const Y = (p: number): number => {
      const y = series.priceToCoordinate(p);
      return y === null ? NaN : (y as number) * vpr;
    };
    ctx.save();
    ctx.textBaseline = 'middle';
    for (let i = i0; i <= i1; i++) {
      const c = candles[i];
      const fp = byT.get(c.t);
      if (!fp || fp.levels.length === 0) continue;
      const cxCss = ts.logicalToCoordinate(i as never);
      if (cxCss === null) continue;
      const cx = (cxCss as number) * hpr;
      this.drawBar(ctx, fp, c, cx, barPx * hpr, Y, row, hpr, vpr, pal, c.t < firstComplete);
    }
    ctx.restore();
  }

  private drawBar(
    ctx: CanvasRenderingContext2D,
    fp: FootprintBar,
    c: Candle,
    cx: number,
    barW: number,
    Y: (p: number) => number,
    row: number,
    hpr: number,
    vpr: number,
    pal: Palette,
    partial: boolean,
  ): void {
    const lv = fp.levels;
    const top = lv[lv.length - 1].price + row / 2;
    const bot = lv[0].price - row / 2;
    const yTop = Y(top);
    const yBot = Y(bot);
    if (!Number.isFinite(yTop) || !Number.isFinite(yBot)) return;
    // pixel height of one row, measured at the bar itself (the price scale may be logarithmic)
    const rh = Math.abs(Y(lv[0].price - row / 2) - Y(lv[0].price + row / 2));
    if (!(rh > 0)) return;

    let maxSide = 0;
    let maxBidTxt = 0;
    let maxAskTxt = 0;
    for (const l of lv) {
      if (l.bid > maxSide) maxSide = l.bid;
      if (l.ask > maxSide) maxSide = l.ask;
      if (l.bid > maxBidTxt) maxBidTxt = l.bid;
      if (l.ask > maxAskTxt) maxAskTxt = l.ask;
    }
    if (!(maxSide > 0)) return;

    const wBar = barW * 0.9;
    const xl = cx - wBar / 2;
    const fontPx = Math.max(8, Math.min(12, Math.floor((rh / vpr) * 0.62))) * vpr;
    ctx.font = `${fontPx}px ${FONT}`;
    const half = (wBar - 8 * hpr) / 2;
    const textFits = rh >= 9 * vpr && ctx.measureText(`${fmtQty(maxBidTxt)}`).width + 6 * hpr <= half && ctx.measureText(`${fmtQty(maxAskTxt)}`).width + 6 * hpr <= half;

    const up = pal.up;
    const dn = pal.down;
    const buyImb = new Set(fp.buyImbalances);
    const sellImb = new Set(fp.sellImbalances);

    if (textFits) {
      // opaque backing so the plain candle underneath doesn't show through
      ctx.fillStyle = pal.bg;
      ctx.fillRect(xl, yTop, wBar, yBot - yTop);
      // candle strip on the left edge
      const sx = xl + 3 * hpr;
      const yH = Y(c.h);
      const yL = Y(c.l);
      const yO = Y(c.o);
      const yC = Y(c.c);
      const col = c.c >= c.o ? up : dn;
      ctx.strokeStyle = col;
      ctx.lineWidth = Math.max(1, hpr);
      if (Number.isFinite(yH) && Number.isFinite(yL)) {
        ctx.beginPath();
        ctx.moveTo(sx, yH);
        ctx.lineTo(sx, yL);
        ctx.stroke();
      }
      if (Number.isFinite(yO) && Number.isFinite(yC)) {
        ctx.fillStyle = col;
        ctx.fillRect(sx - 1.5 * hpr, Math.min(yO, yC), 3 * hpr, Math.max(hpr, Math.abs(yO - yC)));
      }
      const x0 = xl + 8 * hpr;
      const mid = x0 + half;
      for (const l of lv) {
        const yT = Y(l.price + row / 2);
        const yB = Y(l.price - row / 2);
        if (!Number.isFinite(yT) || !Number.isFinite(yB)) continue;
        const h = yB - yT;
        const bAlpha = 0.07 + 0.4 * (l.bid / maxSide);
        const aAlpha = 0.07 + 0.4 * (l.ask / maxSide);
        ctx.fillStyle = withAlpha(dn, bAlpha);
        ctx.fillRect(x0, yT + 0.5, half - 0.5, h - 1);
        ctx.fillStyle = withAlpha(up, aAlpha);
        ctx.fillRect(mid + 0.5, yT + 0.5, half - 0.5, h - 1);
        const yM = yT + h / 2;
        const sellStrong = sellImb.has(l.price);
        const buyStrong = buyImb.has(l.price);
        ctx.textAlign = 'right';
        ctx.fillStyle = sellStrong ? dn : pal.text;
        ctx.font = `${sellStrong ? '700 ' : ''}${fontPx}px ${FONT}`;
        ctx.fillText(fmtQty(l.bid), mid - 3 * hpr, yM);
        ctx.textAlign = 'left';
        ctx.fillStyle = buyStrong ? up : pal.text;
        ctx.font = `${buyStrong ? '700 ' : ''}${fontPx}px ${FONT}`;
        ctx.fillText(fmtQty(l.ask), mid + 3 * hpr, yM);
        if (sellStrong || buyStrong) {
          ctx.lineWidth = Math.max(1, hpr);
          if (sellStrong) {
            ctx.strokeStyle = withAlpha(dn, 0.9);
            ctx.strokeRect(x0 + 0.5, yT + 0.5, half - 1, h - 1);
          }
          if (buyStrong) {
            ctx.strokeStyle = withAlpha(up, 0.9);
            ctx.strokeRect(mid + 0.5, yT + 0.5, half - 1, h - 1);
          }
        }
      }
      // point of control
      const yPT = Y(fp.pocPrice + row / 2);
      const yPB = Y(fp.pocPrice - row / 2);
      if (Number.isFinite(yPT) && Number.isFinite(yPB)) {
        ctx.strokeStyle = pal.warn;
        ctx.lineWidth = 1.5 * hpr;
        ctx.strokeRect(x0, yPT, 2 * half, yPB - yPT);
      }
      // stacked imbalances: a solid marker on the outer edge
      for (const run of stackedImbalances(fp, 3)) {
        const yT = Y(run.to + row / 2);
        const yB = Y(run.from - row / 2);
        if (!Number.isFinite(yT) || !Number.isFinite(yB)) continue;
        ctx.fillStyle = run.side === 'buy' ? up : dn;
        ctx.fillRect(run.side === 'buy' ? x0 + 2 * half : xl + 5 * hpr, yT, 2.5 * hpr, yB - yT);
      }
    } else {
      // profile mode: mirrored bid/ask volume bars on top of the normal candle
      const reach = barW * 0.44;
      for (const l of lv) {
        const yT = Y(l.price + row / 2);
        const yB = Y(l.price - row / 2);
        if (!Number.isFinite(yT) || !Number.isFinite(yB)) continue;
        const h = Math.max(1, yB - yT - 1);
        const wb = (l.bid / maxSide) * reach;
        const wa = (l.ask / maxSide) * reach;
        ctx.fillStyle = withAlpha(dn, 0.62);
        ctx.fillRect(cx - wb, yT + 0.5, wb, h);
        ctx.fillStyle = withAlpha(up, 0.62);
        ctx.fillRect(cx, yT + 0.5, wa, h);
      }
      const yPT = Y(fp.pocPrice + row / 2);
      const yPB = Y(fp.pocPrice - row / 2);
      if (Number.isFinite(yPT) && Number.isFinite(yPB)) {
        ctx.strokeStyle = pal.warn;
        ctx.lineWidth = Math.max(1, hpr);
        ctx.strokeRect(cx - reach, yPT, reach * 2, yPB - yPT);
      }
    }

    if (partial) {
      ctx.save();
      ctx.setLineDash([4 * hpr, 3 * hpr]);
      ctx.strokeStyle = withAlpha(pal.warn, 0.7);
      ctx.lineWidth = Math.max(1, hpr);
      ctx.strokeRect(xl, yTop, wBar, yBot - yTop);
      ctx.restore();
    }

    // footer: delta and volume under the bar (needs enough width to be legible)
    if (wBar >= 40 * hpr) {
      const fs = Math.max(9, Math.min(11, Math.floor(wBar / hpr / 7))) * vpr;
      ctx.font = `600 ${fs}px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.fillStyle = fp.delta >= 0 ? up : dn;
      ctx.fillText(`${fp.approx ? '≈' : ''}Δ ${fmtSigned(fp.delta)}`, cx, yBot + fs * 1.1);
      ctx.font = `${fs}px ${FONT}`;
      ctx.fillStyle = pal.text;
      ctx.fillText(fmtQty(fp.volume), cx, yBot + fs * 2.3);
    }
  }
}
