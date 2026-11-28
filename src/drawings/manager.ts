// DrawingManager: creation / selection / editing / undo of drawings on one chart, rendered by ONE series primitive.
// Interaction rules (the part that decides how the chart *feels*):
//  - a pointerdown is "claimed" only when it creates or edits a drawing; otherwise it falls through to the chart (pan).
//  - while a gesture is claimed the chart's own scroll/scale handlers are switched off and restored on release.
//  - screen coordinates are recomputed inside the paint callback, so drawings stay glued to the chart at any frame rate.

import type { CanvasRenderingTarget2D } from 'fancy-canvas';
import type { Coordinate, IChartApi, ISeriesApi, ISeriesPrimitive, ISeriesPrimitiveAxisView, IPrimitivePaneRenderer, IPrimitivePaneView, SeriesAttachedParameter, SeriesType, Time } from 'lightweight-charts';
import type { ChartController } from '../chart/controller';
import { logicalToX, type LogicalScale } from '../chart/timeMapper';
import type { Candle } from '../types';
import { snapToOHLC } from './geometry';
import { History } from './history';
import { applyHandle, defaultPosition, hitBody, hitHandle, layoutDrawing, moveDrawing, type Layout, type View } from './layout';
import { TOOL_DEFS, cloneDrawing, newDrawingId, type Drawing, type DrawingStyle, type Point, type ToolId } from './model';

export type Magnet = 'off' | 'weak' | 'strong';
type Evt = 'change' | 'select' | 'tool' | 'request-text' | 'hint' | 'history';
type Cb = (arg?: unknown) => void;

interface Draft {
  tool: Exclude<ToolId, 'cursor'>;
  points: Point[];
  tentative: Point | null;
  /** pointer is currently held down after placing the first point (click-drag creation) */
  dragging: boolean;
  downX: number;
  downY: number;
}

interface Drag {
  kind: 'handle' | 'body';
  id: string;
  handleId?: string;
  orig: Drawing;
  start: Point | null;
  downX: number;
  downY: number;
  moved: boolean;
}

const FONT = 'Inter Variable, Inter, system-ui, sans-serif';

export interface ManagerOptions {
  ctrl: ChartController;
  fmtPrice: (p: number) => string;
  fmtTime: (t: number) => string;
}

class Prim implements ISeriesPrimitive<Time> {
  chart: IChartApi | null = null;
  series: ISeriesApi<SeriesType> | null = null;
  requestUpdate: (() => void) | null = null;
  private view: IPrimitivePaneView;
  constructor(private readonly m: DrawingManager) {
    const renderer: IPrimitivePaneRenderer = {
      draw: (target: CanvasRenderingTarget2D) => {
        target.useBitmapCoordinateSpace((s) => this.m.paint(s.context, s.horizontalPixelRatio, s.verticalPixelRatio, s.mediaSize.width, s.mediaSize.height));
      },
    };
    this.view = { zOrder: () => 'top', renderer: () => renderer };
  }
  attached(p: SeriesAttachedParameter<Time>): void {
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
  priceAxisViews(): readonly ISeriesPrimitiveAxisView[] {
    return this.m.priceAxisViews();
  }
  timeAxisViews(): readonly ISeriesPrimitiveAxisView[] {
    return this.m.timeAxisViews();
  }
}

export class DrawingManager {
  private ctrl: ChartController;
  private o: ManagerOptions;
  private el: HTMLElement;
  private prim: Prim;
  private drawings: Drawing[] = [];
  private selectedId: string | null = null;
  private hoverId: string | null = null;
  private tool: ToolId = 'cursor';
  private stay = false;
  private magnet: Magnet = 'weak';
  private draft: Draft | null = null;
  private drag: Drag | null = null;
  private tap: { id: string; x: number; y: number; at: number } | null = null;
  private hist = new History(100);
  private listeners = new Map<Evt, Set<Cb>>();
  private kbActive = false;
  private claimed = false;
  private suppress = false;
  private savedScroll: unknown = null;
  private savedScale: unknown = null;
  private allHidden = false;
  private hidePositions = false;
  private cleanup: (() => void)[] = [];

  constructor(o: ManagerOptions) {
    this.o = o;
    this.ctrl = o.ctrl;
    this.el = this.ctrl.chart.chartElement();
    this.prim = new Prim(this);
    this.ctrl.addPrimitive(this.prim);
    this.hist.reset('[]');

    const on = <K extends keyof HTMLElementEventMap>(t: K, f: (e: HTMLElementEventMap[K]) => void, capture = true, opts?: AddEventListenerOptions) => {
      this.el.addEventListener(t, f as EventListener, { capture, ...opts });
      this.cleanup.push(() => this.el.removeEventListener(t, f as EventListener, capture));
    };
    on('pointerdown', (e) => this.onDown(e));
    on('pointermove', (e) => this.onMove(e));
    on('pointerup', (e) => this.onUp(e));
    on('pointercancel', (e) => this.onCancel(e));
    on('pointerleave', () => this.setHover(null));
    // compatibility mouse/touch events must not reach the chart while a gesture is claimed
    const stop = (e: Event) => {
      if (this.suppress) {
        e.stopPropagation();
        if (e.cancelable) e.preventDefault();
      }
    };
    on('mousedown', stop);
    on('touchstart', stop, true, { passive: false });
    on('dblclick', (e) => this.onDblClick(e));
    const key = (e: KeyboardEvent) => this.onKey(e);
    document.addEventListener('keydown', key);
    this.cleanup.push(() => document.removeEventListener('keydown', key));
  }

  // ------------------------------------------------------------------ events

  on(evt: Evt, cb: Cb): () => void {
    let s = this.listeners.get(evt);
    if (!s) this.listeners.set(evt, (s = new Set()));
    s.add(cb);
    return () => s!.delete(cb);
  }
  private emit(evt: Evt, arg?: unknown): void {
    for (const cb of [...(this.listeners.get(evt) ?? [])]) cb(arg);
  }

  // ------------------------------------------------------------------ public API

  getTool(): ToolId {
    return this.tool;
  }

  setTool(tool: ToolId): void {
    if (this.drag) this.endDrag(false);
    this.draft = null;
    this.tool = tool;
    if (tool !== 'cursor') this.select(null);
    this.syncCursor();
    this.emit('tool', tool);
    this.emit('hint', tool === 'cursor' ? null : TOOL_DEFS[tool].hint);
    this.redraw();
  }

  setStayInTool(v: boolean): void {
    this.stay = v;
  }
  getStayInTool(): boolean {
    return this.stay;
  }
  setMagnet(m: Magnet): void {
    this.magnet = m;
  }
  setKeyboardActive(v: boolean): void {
    this.kbActive = v;
  }

  getDrawings(): Drawing[] {
    return this.drawings.map(cloneDrawing);
  }

  load(ds: Drawing[]): void {
    this.drawings = ds.map(cloneDrawing);
    this.selectedId = null;
    this.draft = null;
    this.hist.reset(this.snapshot());
    this.emit('select', null);
    this.emit('history');
    this.redraw();
  }

  clear(): void {
    if (this.drawings.length === 0) return;
    this.drawings = [];
    this.select(null);
    this.commit();
  }

  addHorizontalLine(price: number, t?: number): Drawing {
    const time = t ?? (this.ctrl.candles().at(-1)?.t || Math.floor(Date.now() / 1000));
    const d: Drawing = {
      id: newDrawingId(),
      tool: 'hline',
      points: [{ t: time, p: price }],
      style: { ...TOOL_DEFS.hline.style },
      createdAt: Date.now(),
    };
    this.drawings = [...this.drawings, d];
    this.select(d.id);
    this.commit();
    return d;
  }

  getSelected(): Drawing | null {
    return this.drawings.find((d) => d.id === this.selectedId) ?? null;
  }

  select(id: string | null): void {
    if (this.selectedId === id) return;
    this.selectedId = id;
    this.emit('select', this.getSelected());
    this.redraw();
  }

  updateSelectedStyle(patch: Partial<DrawingStyle>): void {
    const s = this.getSelected();
    if (!s) return;
    this.replace({ ...s, style: { ...s.style, ...patch } });
    this.commit();
  }

  updateText(id: string, text: string): void {
    const d = this.drawings.find((x) => x.id === id);
    if (!d) return;
    this.replace({ ...d, text: text.slice(0, 500) });
    this.commit();
  }

  deleteSelected(): void {
    const s = this.getSelected();
    if (!s || s.locked) return;
    this.deleteById(s.id);
  }

  deleteById(id: string): void {
    this.drawings = this.drawings.filter((d) => d.id !== id);
    if (this.selectedId === id) this.select(null);
    this.commit();
  }

  duplicateSelected(): void {
    const s = this.getSelected();
    if (!s) return;
    const dt = this.ctrl.mapper.interval * 3;
    const copy: Drawing = { ...moveDrawing(cloneDrawing(s), dt, 0), id: newDrawingId(), createdAt: Date.now(), locked: false };
    this.drawings = [...this.drawings, copy];
    this.selectedId = copy.id;
    this.emit('select', copy);
    this.commit();
  }

  setLocked(id: string, v: boolean): void {
    const d = this.drawings.find((x) => x.id === id);
    if (!d) return;
    this.replace({ ...d, locked: v });
    this.commit();
    this.emit('select', this.getSelected());
  }

  setHidden(id: string, v: boolean): void {
    const d = this.drawings.find((x) => x.id === id);
    if (!d) return;
    this.replace({ ...d, hidden: v });
    this.commit();
  }

  toggleAllHidden(): boolean {
    this.allHidden = !this.allHidden;
    this.redraw();
    return this.allHidden;
  }
  get hiddenAll(): boolean {
    return this.allHidden;
  }

  setHidePositions(v: boolean): void {
    this.hidePositions = v;
    this.redraw();
  }

  toggleAllLocked(): boolean {
    const next = !this.allLocked;
    this.drawings = this.drawings.map((d) => ({ ...d, locked: next }));
    this.commit();
    this.emit('select', this.getSelected());
    return next;
  }

  get allLocked(): boolean {
    return this.drawings.length > 0 && this.drawings.every((d) => d.locked);
  }

  undo(): void {
    const s = this.hist.undo();
    if (s !== null) this.restore(s);
  }
  redo(): void {
    const s = this.hist.redo();
    if (s !== null) this.restore(s);
  }
  get canUndo(): boolean {
    return this.hist.canUndo;
  }
  get canRedo(): boolean {
    return this.hist.canRedo;
  }

  refresh(): void {
    this.redraw();
  }

  /** CSS-px position (in the chart element) of a drawing's first point, for anchoring UI such as the text editor */
  anchorOf(id: string): { x: number; y: number } | null {
    const d = this.drawings.find((x) => x.id === id);
    if (!d) return null;
    const v = this.makeView();
    const x = v.X(d.points[0].t);
    const y = v.Y(d.points[0].p);
    return x === null || y === null ? null : { x, y };
  }

  destroy(): void {
    this.releaseClaim();
    for (const c of this.cleanup) c();
    this.cleanup = [];
    this.ctrl.removePrimitive(this.prim);
    this.listeners.clear();
  }

  // ------------------------------------------------------------------ internals: state

  private snapshot(): string {
    return JSON.stringify(this.drawings);
  }

  private restore(s: string): void {
    try {
      this.drawings = JSON.parse(s) as Drawing[];
    } catch {
      this.drawings = [];
    }
    if (this.selectedId && !this.drawings.some((d) => d.id === this.selectedId)) this.select(null);
    this.emit('change');
    this.emit('history');
    this.redraw();
  }

  private commit(): void {
    this.hist.push(this.snapshot());
    this.emit('change');
    this.emit('history');
    this.redraw();
  }

  private replace(d: Drawing): void {
    this.drawings = this.drawings.map((x) => (x.id === d.id ? d : x));
    this.redraw();
  }

  private redraw(): void {
    this.prim.requestUpdate?.();
  }

  // ------------------------------------------------------------------ internals: geometry

  private makeView(w?: number, h?: number): View {
    const chart = this.ctrl.chart;
    const series = this.ctrl.mainSeries;
    const ts = chart.timeScale();
    const mapper = this.ctrl.mapper;
    const size = chart.paneSize(0);
    return {
      w: w ?? size.width,
      h: h ?? size.height,
      interval: mapper.interval,
      fmt: this.o.fmtPrice,
      candles: this.ctrl.candles(),
      X: (t) => logicalToX(ts as unknown as LogicalScale, mapper.timeToLogical(t)),
      Y: (p) => {
        const y = series?.priceToCoordinate(p);
        return y === null || y === undefined ? null : (y as number);
      },
    };
  }

  private local(e: PointerEvent): { x: number; y: number } {
    const r = this.el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private inPane(x: number, y: number): boolean {
    const s = this.ctrl.chart.paneSize(0);
    return x >= 0 && y >= 0 && x <= s.width && y <= s.height;
  }

  private toPoint(x: number, y: number, snap: boolean): Point | null {
    const series = this.ctrl.mainSeries;
    if (!series) return null;
    const mapper = this.ctrl.mapper;
    const logical = this.ctrl.chart.timeScale().coordinateToLogical(x as Coordinate);
    if (logical === null) return null;
    const rawPrice = series.coordinateToPrice(y as Coordinate);
    if (rawPrice === null) return null;
    let price: number = rawPrice;
    let t = mapper.logicalToTime(logical as number);
    if (snap && this.magnet !== 'off') {
      const bars = this.ctrl.candles();
      const idx = mapper.nearestIndex(logical as number);
      const bar: Candle | undefined = bars[idx];
      if (bar && (logical as number) >= -0.5 && (logical as number) <= bars.length - 0.5) {
        t = bar.t;
        const delta = bar.h - bar.l || price * 0.001;
        const y1 = series.priceToCoordinate(price);
        const y2 = series.priceToCoordinate(price + delta);
        const pxPerPrice = y1 !== null && y2 !== null && delta > 0 ? Math.abs((y2 as number) - (y1 as number)) / delta : 1;
        price = snapToOHLC(price, bar, this.magnet, pxPerPrice);
      }
    }
    return { t, p: price };
  }

  // ------------------------------------------------------------------ internals: pointer handling

  private claim(e: PointerEvent): void {
    e.preventDefault();
    e.stopPropagation();
    try {
      this.el.setPointerCapture(e.pointerId);
    } catch {
      /* not capturable */
    }
    this.suppress = true;
    if (!this.claimed) {
      this.claimed = true;
      const o = this.ctrl.chart.options();
      // chart.options() returns the LIVE object, applyOptions mutates it in place — so take real copies
      this.savedScroll = JSON.parse(JSON.stringify(o.handleScroll));
      this.savedScale = JSON.parse(JSON.stringify(o.handleScale));
      this.ctrl.chart.applyOptions({ handleScroll: false, handleScale: false });
    }
  }

  private releaseClaim(): void {
    this.suppress = false;
    if (!this.claimed) return;
    this.claimed = false;
    this.ctrl.chart.applyOptions({ handleScroll: this.savedScroll as never, handleScale: this.savedScale as never });
  }

  private setHover(id: string | null): void {
    if (this.hoverId === id) return;
    this.hoverId = id;
    this.syncCursor();
    this.redraw();
  }

  private syncCursor(): void {
    const c = this.el.classList;
    c.toggle('dz-cross', this.tool !== 'cursor');
    c.toggle('dz-pointer', this.tool === 'cursor' && this.hoverId !== null && !this.drag);
    c.toggle('dz-move', this.drag !== null);
  }

  private layoutOf(d: Drawing, v: View): Layout {
    return layoutDrawing(d, v);
  }

  private hitTest(x: number, y: number, touch: boolean): { id: string; handle?: string } | null {
    const v = this.makeView();
    const sel = this.getSelected();
    if (sel && !sel.hidden) {
      const h = hitHandle(this.layoutOf(sel, v), x, y, touch ? 16 : 10);
      if (h) return { id: sel.id, handle: h.id };
    }
    const tol = touch ? 11 : 6;
    for (let i = this.drawings.length - 1; i >= 0; i--) {
      const d = this.drawings[i];
      if (d.hidden || this.allHidden) continue;
      if (this.hidePositions && (d.tool === 'long' || d.tool === 'short')) continue;
      if (hitBody(this.layoutOf(d, v), x, y, tol)) return { id: d.id };
    }
    return null;
  }

  private onDown(e: PointerEvent): void {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const { x, y } = this.local(e);
    if (!this.inPane(x, y)) return;
    const touch = e.pointerType === 'touch';

    if (this.tool !== 'cursor') {
      this.claim(e);
      this.createDown(x, y);
      return;
    }
    if (this.allHidden) return;

    const hit = this.hitTest(x, y, touch);
    if (!hit) {
      this.select(null);
      return; // empty space: let the chart pan
    }
    const d = this.drawings.find((q) => q.id === hit.id)!;
    if (touch && this.selectedId !== d.id) {
      this.tap = { id: d.id, x, y, at: performance.now() }; // select on tap, but let a drag pan the chart
      return;
    }
    this.select(d.id);
    this.claim(e);
    if (d.locked) return;
    const handleId = hit.handle && hit.handle !== 'e' ? hit.handle : undefined;
    this.drag = { kind: handleId ? 'handle' : 'body', id: d.id, handleId, orig: cloneDrawing(d), start: this.toPoint(x, y, false), downX: x, downY: y, moved: false };
    this.syncCursor();
  }

  private onMove(e: PointerEvent): void {
    const { x, y } = this.local(e);
    if (this.drag) {
      this.dragMove(x, y);
      return;
    }
    if (this.draft) {
      const def = TOOL_DEFS[this.draft.tool];
      if (def.freehand && this.draft.dragging) {
        const p = this.toPoint(x, y, false);
        if (p) {
          const last = this.draft.points[this.draft.points.length - 1];
          const v = this.makeView();
          const lx = last ? v.X(last.t) : null;
          const ly = last ? v.Y(last.p) : null;
          if (!last || lx === null || ly === null || Math.hypot(x - lx, y - ly) > 4) {
            if (this.draft.points.length < 900) this.draft.points.push(p);
          }
          this.draft.tentative = p;
          this.redraw();
        }
        return;
      }
      const p = this.toPoint(x, y, true);
      if (p) {
        this.draft.tentative = p;
        this.redraw();
      }
      return;
    }
    if (this.tool === 'cursor' && e.buttons === 0 && e.pointerType !== 'touch') {
      this.setHover(this.inPane(x, y) && !this.allHidden ? (this.hitTest(x, y, false)?.id ?? null) : null);
    }
  }

  private onUp(e: PointerEvent): void {
    const { x, y } = this.local(e);
    if (this.tap) {
      const t = this.tap;
      this.tap = null;
      if (Math.hypot(x - t.x, y - t.y) < 8 && performance.now() - t.at < 500) this.select(t.id);
    }
    if (this.drag) {
      this.endDrag(true);
    } else if (this.draft && this.draft.dragging) {
      this.draft.dragging = false;
      const def = TOOL_DEFS[this.draft.tool];
      if (def.freehand) {
        if (this.draft.points.length >= 2) this.finishDraft();
        else this.draft = null;
      } else if (Math.hypot(x - this.draft.downX, y - this.draft.downY) > 6) {
        const p = this.toPoint(x, y, true);
        if (p) this.addDraftPoint(p);
      }
    }
    if (e.pointerId !== undefined) {
      try {
        this.el.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    }
    // release the claim one tick later so the trailing compatibility events are still suppressed
    setTimeout(() => this.releaseClaim(), 0);
  }

  private onCancel(_e: PointerEvent): void {
    this.tap = null;
    if (this.drag) this.endDrag(false);
    if (this.draft) this.draft.dragging = false;
    this.releaseClaim();
  }

  private onDblClick(e: MouseEvent): void {
    if (this.draft && TOOL_DEFS[this.draft.tool].poly && this.draft.points.length >= 2) {
      this.finishDraft();
      return;
    }
    if (this.tool !== 'cursor') return;
    const r = this.el.getBoundingClientRect();
    const hit = this.hitTest(e.clientX - r.left, e.clientY - r.top, false);
    const d = hit ? this.drawings.find((q) => q.id === hit.id) : null;
    if (d && (d.tool === 'text' || TOOL_DEFS[d.tool].isText)) this.emit('request-text', d.id);
  }

  // ---- creation

  private createDown(x: number, y: number): void {
    const def = this.tool !== 'cursor' ? TOOL_DEFS[this.tool] : null;
    const p = this.toPoint(x, y, !def?.freehand);
    if (!p || this.tool === 'cursor' || !def) return;
    if (!this.draft) {
      this.draft = { tool: this.tool, points: [], tentative: p, dragging: true, downX: x, downY: y };
    } else {
      this.draft.dragging = true;
      this.draft.downX = x;
      this.draft.downY = y;
    }
    if (def.freehand) {
      this.draft.points.push(p);
      return;
    }
    if (def.poly) {
      this.draft.dragging = false;
      this.draft.points.push(p);
      this.emit('hint', `${this.draft.points.length} pts — double-click or press Enter to finish · Esc to cancel`);
      this.redraw();
      return;
    }
    // a click places a point immediately for single-click tools; multi-point tools place on release (drag) or next click
    const need = def.points;
    if (need === 1) {
      this.draft.dragging = false;
      this.addDraftPoint(p);
    } else if (this.draft.points.length === 0) {
      this.draft.points.push(p);
      this.hintNext();
    } else {
      // click-click: this click is the next point
      this.draft.dragging = false;
      this.addDraftPoint(p);
    }
  }

  private hintNext(): void {
    if (!this.draft) return;
    const need = TOOL_DEFS[this.draft.tool].points;
    this.emit('hint', `Point ${this.draft.points.length + 1} of ${need} — click to place · Esc to cancel`);
  }

  private addDraftPoint(p: Point): void {
    const dr = this.draft;
    if (!dr) return;
    const need = TOOL_DEFS[dr.tool].points;
    // the press that started a drag-create already pushed point #1; a release adds the next one
    if (dr.points.length < need) dr.points.push(p);
    if (dr.points.length >= need) {
      this.finishDraft();
    } else {
      this.hintNext();
      this.redraw();
    }
  }

  private finishDraft(): void {
    const dr = this.draft;
    if (!dr) return;
    this.draft = null;
    const def = TOOL_DEFS[dr.tool];
    let points = dr.points;
    if (dr.tool === 'long' || dr.tool === 'short') points = defaultPosition(points[0], dr.tool, this.ctrl.mapper.interval, this.recentRisk());
    const d: Drawing = { id: newDrawingId(), tool: dr.tool, points, style: { ...def.style, levels: def.style.levels ? [...def.style.levels] : undefined }, createdAt: Date.now() };
    if (dr.tool === 'text' || def.isText) d.text = '';
    if (dr.tool === 'icon') d.text = '🚀';
    this.drawings = [...this.drawings, d];
    if (!this.stay) {
      this.tool = 'cursor';
      this.emit('tool', 'cursor');
      this.emit('hint', null);
      this.syncCursor();
    } else this.emit('hint', def.hint);
    this.selectedId = d.id;
    this.emit('select', d);
    this.commit();
    if (dr.tool === 'text' || def.isText) this.emit('request-text', d.id);
  }

  /** 1.5 × ATR(14) of the loaded bars — a sensible first stop distance that scales with the instrument and interval */
  private recentRisk(): number | undefined {
    const bars = this.ctrl.candles();
    const n = bars.length;
    if (n < 16) return undefined;
    let sum = 0;
    for (let i = n - 14; i < n; i++) sum += Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i - 1].c), Math.abs(bars[i].l - bars[i - 1].c));
    const atr = sum / 14;
    return Number.isFinite(atr) && atr > 0 ? atr * 1.5 : undefined;
  }

  // ---- dragging

  private dragMove(x: number, y: number): void {
    const dr = this.drag;
    if (!dr) return;
    if (!dr.moved && Math.hypot(x - dr.downX, y - dr.downY) < 3) return;
    dr.moved = true;
    let next: Drawing | null = null;
    if (dr.kind === 'handle' && dr.handleId) {
      const p = this.toPoint(x, y, true);
      if (p) next = applyHandle(dr.orig, dr.handleId, p.t, p.p, this.ctrl.mapper.interval);
    } else if (dr.start) {
      const cur = this.toPoint(x, y, false);
      if (cur) next = moveDrawing(dr.orig, cur.t - dr.start.t, cur.p - dr.start.p);
    }
    if (next) this.replace(next);
  }

  private endDrag(commit: boolean): void {
    const dr = this.drag;
    this.drag = null;
    this.syncCursor();
    if (!dr) return;
    if (commit && dr.moved) this.commit();
    else if (!commit) this.replace(dr.orig);
  }

  // ---- keyboard

  private onKey(e: KeyboardEvent): void {
    if (!this.kbActive) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    const mod = e.ctrlKey || e.metaKey;
    if (e.key === 'Enter' && this.draft && TOOL_DEFS[this.draft.tool].poly && this.draft.points.length >= 2) {
      e.preventDefault();
      this.finishDraft();
      return;
    }
    if (e.key === 'Escape') {
      if (this.draft) {
        this.draft = null;
        this.emit('hint', this.tool === 'cursor' ? null : TOOL_DEFS[this.tool].hint);
        this.redraw();
      } else if (this.tool !== 'cursor') this.setTool('cursor');
      else this.select(null);
      return;
    }
    if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) this.redo();
      else this.undo();
      return;
    }
    if (mod && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      this.redo();
      return;
    }
    const sel = this.getSelected();
    if (!sel) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      this.deleteSelected();
    } else if (mod && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      this.duplicateSelected();
    } else if (e.key.startsWith('Arrow') && !sel.locked) {
      e.preventDefault();
      const v = this.makeView();
      const base = sel.points[0];
      const x0 = v.X(base.t);
      const y0 = v.Y(base.p);
      if (x0 === null || y0 === null) return;
      const step = e.shiftKey ? 10 : 1;
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      const p = this.toPoint(x0 + dx, y0 + dy, false);
      if (p) {
        this.replace(moveDrawing(sel, p.t - base.t, p.p - base.p));
        this.commit();
      }
    }
  }

  // ------------------------------------------------------------------ rendering

  paint(ctx: CanvasRenderingContext2D, hpr: number, vpr: number, w: number, h: number): void {
    const series = this.ctrl.mainSeries;
    if (!series || this.drawings.length + (this.draft ? 1 : 0) === 0) return;
    const v = this.makeView(w, h);
    ctx.save();
    ctx.scale(hpr, vpr);
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.clip();
    if (!this.allHidden) {
      for (const d of this.drawings) {
        if (d.hidden) continue;
        if (this.hidePositions && (d.tool === 'long' || d.tool === 'short')) continue;
        this.paintOne(ctx, d, v, d.id === this.hoverId || d.id === this.selectedId);
      }
    }
    if (this.draft && this.draft.points.length > 0 && this.draft.tentative) {
      const dr = this.draft;
      const def = TOOL_DEFS[dr.tool];
      let pts: Point[] = def.freehand ? [...dr.points] : [...dr.points, dr.tentative as Point];
      if (dr.tool === 'channel' && dr.points.length === 1) pts = [pts[0], pts[1], pts[1]];
      if (def.freehand || def.poly || pts.length >= def.points || dr.tool === 'channel') {
        const tmp: Drawing = { id: 'draft', tool: dr.tool, points: def.freehand || def.poly ? pts : pts.slice(0, Math.max(def.points, 2)), style: def.style, createdAt: 0 };
        ctx.globalAlpha = 0.85;
        this.paintOne(ctx, tmp, v, false);
        ctx.globalAlpha = 1;
      } else if (pts.length >= 2) {
        const preview: Drawing = { id: 'draft', tool: 'path', points: pts, style: { ...def.style, lineStyle: 'dashed', width: 1 }, createdAt: 0 };
        ctx.globalAlpha = 0.8;
        this.paintOne(ctx, preview, v, false);
        ctx.globalAlpha = 1;
      }
    }
    ctx.restore();
  }

  private paintOne(ctx: CanvasRenderingContext2D, d: Drawing, v: View, emph: boolean): void {
    const L = layoutDrawing(d, v);
    for (const pg of L.polys) {
      if (pg.fill === 'rgba(0,0,0,0)') continue;
      ctx.fillStyle = pg.fill;
      ctx.beginPath();
      ctx.moveTo(pg.pts[0], pg.pts[1]);
      for (let i = 2; i < pg.pts.length; i += 2) ctx.lineTo(pg.pts[i], pg.pts[i + 1]);
      ctx.closePath();
      ctx.fill();
    }
    for (const ln of L.lines) {
      ctx.strokeStyle = ln.color;
      ctx.lineWidth = ln.width + (emph && ln.hit ? 0.5 : 0);
      ctx.setLineDash(ln.dash ?? []);
      ctx.beginPath();
      ctx.moveTo(ln.x1, ln.y1);
      ctx.lineTo(ln.x2, ln.y2);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    for (const lb of L.labels) this.paintLabel(ctx, lb);
    if (d.id === this.selectedId) {
      for (const hd of L.handles) {
        ctx.beginPath();
        ctx.arc(hd.x, hd.y, 5, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = d.locked ? '#9ca3af' : d.style.color.startsWith('#') ? d.style.color : '#2962ff';
        ctx.stroke();
      }
    }
  }

  private paintLabel(ctx: CanvasRenderingContext2D, lb: Layout['labels'][number]): void {
    ctx.font = `${lb.bold ? 700 : 500} ${lb.size}px ${FONT}`;
    ctx.textBaseline = 'middle';
    const tw = ctx.measureText(lb.text).width;
    if (lb.bg === 'transparent') {
      ctx.fillStyle = lb.fg;
      ctx.textAlign = lb.align;
      ctx.fillText(lb.text, lb.x, lb.y);
      return;
    }
    const padX = 6;
    const bh = lb.size + 8;
    const bw = tw + padX * 2;
    const bx = lb.align === 'center' ? lb.x - bw / 2 : lb.align === 'right' ? lb.x - bw : lb.x;
    const by = lb.y - bh / 2;
    ctx.fillStyle = lb.bg;
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, bh, 4);
    ctx.fill();
    ctx.fillStyle = lb.fg;
    ctx.textAlign = 'left';
    ctx.fillText(lb.text, bx + padX, lb.y + 0.5);
  }

  // ------------------------------------------------------------------ axis labels

  priceAxisViews(): ISeriesPrimitiveAxisView[] {
    const series = this.ctrl.mainSeries;
    if (!series || this.allHidden) return [];
    const out: ISeriesPrimitiveAxisView[] = [];
    const mk = (p: number, color: string): ISeriesPrimitiveAxisView => ({
      coordinate: () => (series.priceToCoordinate(p) as number | null) ?? -1000,
      text: () => this.o.fmtPrice(p),
      textColor: () => '#ffffff',
      backColor: () => color,
      visible: () => series.priceToCoordinate(p) !== null,
    });
    const shown = new Set<number>();
    for (const d of this.drawings) {
      if (d.hidden) continue;
      if (d.tool === 'hline') out.push(mk(d.points[0].p, d.style.color));
      else if (d.id === this.selectedId) {
        for (const pt of d.points) {
          if (shown.has(pt.p)) continue;
          shown.add(pt.p);
          out.push(mk(pt.p, d.style.color.startsWith('#') ? d.style.color : '#2962ff'));
        }
      }
    }
    return out;
  }

  timeAxisViews(): ISeriesPrimitiveAxisView[] {
    if (this.allHidden) return [];
    const mapper = this.ctrl.mapper;
    const ts = this.ctrl.chart.timeScale();
    const out: ISeriesPrimitiveAxisView[] = [];
    for (const d of this.drawings) {
      if (d.hidden || d.tool !== 'vline') continue;
      const t = d.points[0].t;
      out.push({
        coordinate: () => logicalToX(ts as unknown as LogicalScale, mapper.timeToLogical(t)) ?? -1000,
        text: () => this.o.fmtTime(t),
        textColor: () => '#0b1220',
        backColor: () => d.style.color,
        visible: () => logicalToX(ts as unknown as LogicalScale, mapper.timeToLogical(t)) !== null,
      });
    }
    return out;
  }
}
