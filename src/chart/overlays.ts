// Canvas primitives for indicator overlays: shapes (boxes, lines, labels, markers) and band fills.
// Everything is positioned in (time, price) space through TimeMapper, so it stays glued to the chart while
// panning/zooming and can extend into the future. Coordinates are recomputed inside draw() every frame.

import type { IChartApi, ISeriesApi, ISeriesPrimitive, IPrimitivePaneRenderer, IPrimitivePaneView, SeriesAttachedParameter, SeriesType, Time } from 'lightweight-charts';
import type { CanvasRenderingTarget2D } from 'fancy-canvas';
import type { Shape } from '../indicators/types';
import { logicalToX, type LogicalScale, type TimeMapper } from './timeMapper';

type Attached = SeriesAttachedParameter<Time>;

export abstract class BasePrimitive implements ISeriesPrimitive<Time> {
  protected chart: IChartApi | null = null;
  protected series: ISeriesApi<SeriesType> | null = null;
  protected requestUpdate: (() => void) | null = null;
  private view: IPrimitivePaneView;

  constructor(private readonly z: 'bottom' | 'normal' | 'top') {
    this.view = { zOrder: () => this.z, renderer: () => this.renderer };
  }

  attached(p: Attached): void {
    this.chart = p.chart as IChartApi;
    this.series = p.series as ISeriesApi<SeriesType>;
    this.requestUpdate = p.requestUpdate;
  }
  detached(): void {
    this.chart = null;
    this.series = null;
    this.requestUpdate = null;
  }
  paneViews(): readonly IPrimitivePaneView[] {
    return [this.view];
  }
  protected redraw(): void {
    this.requestUpdate?.();
  }
  private renderer: IPrimitivePaneRenderer = {
    draw: (target: CanvasRenderingTarget2D) => {
      if (!this.chart || !this.series) return;
      target.useBitmapCoordinateSpace((scope) => this.paint(scope.context, scope.horizontalPixelRatio, scope.verticalPixelRatio, scope.mediaSize.width, scope.mediaSize.height));
    },
  };
  protected abstract paint(ctx: CanvasRenderingContext2D, hpr: number, vpr: number, w: number, h: number): void;
}

const DASH: Record<string, number[]> = { solid: [], dashed: [6, 4], dotted: [1.5, 3] };

export class ShapesPrimitive extends BasePrimitive {
  private shapes: Shape[] = [];

  constructor(
    private readonly mapper: TimeMapper,
    private readonly barLookup: (t: number) => { h: number; l: number } | undefined,
  ) {
    super('normal');
  }

  setShapes(shapes: Shape[]): void {
    this.shapes = shapes;
    this.redraw();
  }

  protected paint(ctx: CanvasRenderingContext2D, hpr: number, vpr: number, w: number, h: number): void {
    const chart = this.chart!;
    const series = this.series!;
    const ts = chart.timeScale();
    const range = ts.getVisibleLogicalRange();
    if (!range || this.shapes.length === 0) return;
    const X = (t: number): number | null => {
      const x = logicalToX(ts as unknown as LogicalScale, this.mapper.timeToLogical(t));
      return x === null ? null : x * hpr;
    };
    const Y = (p: number): number | null => {
      const y = series.priceToCoordinate(p);
      return y === null ? null : (y as number) * vpr;
    };
    const lo = range.from - 2;
    const hi = range.to + 2;
    ctx.save();
    ctx.textBaseline = 'middle';
    for (const s of this.shapes) {
      if (s.kind === 'box') {
        const l1 = this.mapper.timeToLogical(s.t1);
        const l2 = s.t2 === null ? Infinity : this.mapper.timeToLogical(s.t2);
        if (l2 < lo || l1 > hi) continue;
        const x1 = X(s.t1);
        const xa = s.t2 === null ? w : X(s.t2);
        const ya = Y(s.p1);
        const yb = Y(s.p2);
        if (x1 === null || xa === null || ya === null || yb === null) continue;
        const left = Math.min(Math.max(x1, 0), w);
        const right = Math.min(xa, w);
        if (right <= left) continue;
        const top = Math.min(ya, yb);
        const bh = Math.abs(yb - ya);
        ctx.fillStyle = s.fill;
        ctx.fillRect(left, top, right - left, bh);
        if (s.border) {
          ctx.strokeStyle = s.border;
          ctx.lineWidth = Math.max(1, Math.round(hpr));
          ctx.strokeRect(left + 0.5, top + 0.5, right - left, bh);
        }
        if (s.text) {
          ctx.fillStyle = s.textColor ?? s.border ?? '#9aa5b8';
          ctx.font = `${Math.round(10 * vpr)}px Inter, system-ui, sans-serif`;
          ctx.textAlign = 'left';
          ctx.fillText(s.text, left + 4 * hpr, top + Math.min(bh / 2, 9 * vpr));
        }
      } else if (s.kind === 'line') {
        const l1 = this.mapper.timeToLogical(s.t1);
        const l2 = s.t2 === null ? Infinity : this.mapper.timeToLogical(s.t2);
        if (l2 < lo || l1 > hi) continue;
        const x1 = X(s.t1);
        const x2 = s.t2 === null ? w : X(s.t2);
        const y1 = Y(s.p1);
        const y2 = Y(s.p2);
        if (x1 === null || x2 === null || y1 === null || y2 === null) continue;
        ctx.strokeStyle = s.color;
        ctx.lineWidth = Math.max(1, (s.width ?? 1) * hpr);
        ctx.setLineDash((DASH[s.style ?? 'solid'] ?? []).map((d) => d * hpr));
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        ctx.setLineDash([]);
      } else if (s.kind === 'label') {
        const lg = this.mapper.timeToLogical(s.t);
        if (lg < lo || lg > hi) continue;
        const x = X(s.t);
        const y = Y(s.p);
        if (x === null || y === null) continue;
        const size = (s.size ?? 11) * vpr;
        ctx.font = `600 ${Math.round(size)}px Inter, system-ui, sans-serif`;
        const tw = ctx.measureText(s.text).width;
        const padX = 5 * hpr;
        const bh = size + 6 * vpr;
        const bw = tw + padX * 2;
        let bx = x - bw / 2;
        let by = y - bh / 2;
        const pos = s.position ?? 'center';
        if (pos === 'above') by = y - bh - 3 * vpr;
        else if (pos === 'below') by = y + 3 * vpr;
        else if (pos === 'right') bx = x + 4 * hpr;
        ctx.fillStyle = s.bg ?? 'rgba(20,26,40,0.82)';
        roundRect(ctx, bx, by, bw, bh, 4 * hpr);
        ctx.fill();
        ctx.fillStyle = s.color ?? '#dbe1ec';
        ctx.textAlign = 'center';
        ctx.fillText(s.text, bx + bw / 2, by + bh / 2 + 0.5);
      } else if (s.kind === 'marker') {
        const lg = this.mapper.timeToLogical(s.t);
        if (lg < lo || lg > hi) continue;
        const x = X(s.t);
        const bar = this.barLookup(s.t);
        if (x === null || !bar) continue;
        const above = s.position === 'aboveBar';
        const base = Y(above ? bar.h : bar.l);
        if (base === null) continue;
        const r = 5 * hpr;
        const gap = 7 * vpr;
        const cy = above ? base - gap - r : base + gap + r;
        ctx.fillStyle = s.color;
        ctx.beginPath();
        if (s.shape === 'arrowUp') {
          ctx.moveTo(x, cy - r);
          ctx.lineTo(x + r, cy + r);
          ctx.lineTo(x - r, cy + r);
        } else if (s.shape === 'arrowDown') {
          ctx.moveTo(x, cy + r);
          ctx.lineTo(x + r, cy - r);
          ctx.lineTo(x - r, cy - r);
        } else if (s.shape === 'square') {
          ctx.rect(x - r * 0.8, cy - r * 0.8, r * 1.6, r * 1.6);
        } else {
          ctx.arc(x, cy, r * 0.8, 0, Math.PI * 2);
        }
        ctx.fill();
        if (s.text) {
          ctx.font = `600 ${Math.round(10 * vpr)}px Inter, system-ui, sans-serif`;
          ctx.textAlign = 'center';
          ctx.fillText(s.text, x, above ? cy - r - 8 * vpr : cy + r + 8 * vpr);
        }
      }
    }
    ctx.restore();
    void h;
  }
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** Fills the area between two plots (Bollinger bands, Keltner, Ichimoku cloud…). Data is index-aligned with the bars. */
export class FillPrimitive extends BasePrimitive {
  private a: Float64Array = new Float64Array(0);
  private b: Float64Array = new Float64Array(0);
  private up = 'rgba(79,140,255,0.12)';
  private down = 'rgba(79,140,255,0.12)';

  constructor() {
    super('bottom');
  }

  setData(a: Float64Array, b: Float64Array, up: string, down?: string): void {
    this.a = a;
    this.b = b;
    this.up = up;
    this.down = down ?? up;
    this.redraw();
  }

  protected paint(ctx: CanvasRenderingContext2D, hpr: number, vpr: number): void {
    const ts = this.chart!.timeScale();
    const series = this.series!;
    const range = ts.getVisibleLogicalRange();
    const n = Math.min(this.a.length, this.b.length);
    if (!range || n < 2) return;
    const from = Math.max(0, Math.floor(range.from) - 1);
    const to = Math.min(n - 1, Math.ceil(range.to) + 1);
    let px: number | null = null;
    let pa = 0;
    let pb = 0;
    let pv = false;
    for (let i = from; i <= to; i++) {
      const av = this.a[i];
      const bv = this.b[i];
      const ok = Number.isFinite(av) && Number.isFinite(bv);
      const x = ts.logicalToCoordinate(i as never);
      const ya = ok ? series.priceToCoordinate(av) : null;
      const yb = ok ? series.priceToCoordinate(bv) : null;
      if (ok && x !== null && ya !== null && yb !== null) {
        const cx = (x as number) * hpr;
        const cya = (ya as number) * vpr;
        const cyb = (yb as number) * vpr;
        if (pv && px !== null) {
          ctx.fillStyle = av + this.a[i - 1] >= bv + this.b[i - 1] ? this.up : this.down;
          ctx.beginPath();
          ctx.moveTo(px, pa);
          ctx.lineTo(cx, cya);
          ctx.lineTo(cx, cyb);
          ctx.lineTo(px, pb);
          ctx.closePath();
          ctx.fill();
        }
        px = cx;
        pa = cya;
        pb = cyb;
        pv = true;
      } else {
        pv = false;
      }
    }
  }
}
