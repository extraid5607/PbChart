// ChartController — the imperative core behind one chart panel.
// Owns a Lightweight Charts instance, the main price series (7 chart types), volume, indicator panes,
// overlay primitives, crosshair legend, replay, alert price lines and the bar-close countdown.
// UI components only talk to this class (and read its signals); they never touch LWC directly.

import {
  AreaSeries,
  BarSeries,
  BaselineSeries,
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  LineType,
  PriceScaleMode,
  createChart,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesPrimitive,
  type MouseEventParams,
  type SeriesType,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { effect, signal } from '@preact/signals';
import type { DataHub, ManagedSeries, SeriesEvent } from '../data/hub';
import { barEnd } from '../data/time';
import { Replay } from '../engine/replay';
import { computeIndicator, getCustomInfo, getIndicatorDef, isCustomId, onCustomIndicatorsChange, toCandleArrays } from '../indicators/registry';
import type { CandleArrays, IndicatorInstance, IndicatorResult, Plot, Shape } from '../indicators/types';
import { INTERVAL_SECONDS, type Candle, type Interval, type SymbolInfo } from '../types';
import { DEFAULT_CHART_SETTINGS, type ChartSettings, type ChartType, type ScaleMode } from '../state/workspace';
import { formatCountdown, formatCrosshairTime, formatPct, formatPrice, formatTick, formatVolume, readPalette, resolveTz, withAlpha, type Palette } from './format';
import { heikinAshi, heikinNext } from './heikin';
import { FillPrimitive, ShapesPrimitive } from './overlays';
import { TimeMapper } from './timeMapper';
import { autoRowSize, OrderFlowFeed, type FlowInfo } from './orderflow/flow';
import { FootprintPrimitive } from './orderflow/footprintPrimitive';
import { HeatmapPrimitive } from './orderflow/heatmapPrimitive';
import { VolumeProfilePrimitive } from './orderflow/volumeProfilePrimitive';
import { roundToStep } from '../analytics/helpers';

export interface LegendValue {
  title: string;
  value: string;
  color: string;
}
export interface LegendIndicator {
  uid: string;
  name: string;
  visible: boolean;
  values: LegendValue[];
}
export interface LegendState {
  time: number | null;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string;
  chg: string;
  chgPct: string;
  up: boolean;
  indicators: LegendIndicator[];
}

const EMPTY_LEGEND: LegendState = { time: null, o: '—', h: '—', l: '—', c: '—', v: '—', chg: '—', chgPct: '', up: true, indicators: [] };

export interface PriceLineSpec {
  id: string;
  price: number;
  color: string;
  title: string;
  dashed?: boolean;
}

export interface ControllerOptions {
  hub: DataHub;
  /** 'local' or an IANA zone */
  getTz: () => string;
  /** crosshair moved over this chart: UNIX seconds, or null when it left */
  onCrosshair?: (t: number | null) => void;
  /** visible time range changed because of user interaction */
  onVisibleRange?: (from: number, to: number) => void;
  /** user clicked this chart (used to activate the panel) */
  onFocus?: () => void;
  /** callback when the user clicks a bar while replay selection is armed */
  onReplayStarted?: () => void;
}

interface IndRuntime {
  inst: IndicatorInstance;
  def: NonNullable<ReturnType<typeof getIndicatorDef>>;
  pane: number;
  series: Map<string, ISeriesApi<SeriesType>>;
  fills: FillPrimitive[];
  result: IndicatorResult | null;
  hlinesDrawn: boolean;
}

const LS_MAP: Record<string, LineStyle> = { solid: LineStyle.Solid, dashed: LineStyle.Dashed, dotted: LineStyle.Dotted };

export class ChartController {
  readonly legend = signal<LegendState>(EMPTY_LEGEND);
  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly integrity = signal<string | null>(null);
  readonly replayInfo = signal({ active: false, playing: false, speed: 1, index: 0, total: 0, picking: false });
  readonly replay = new Replay();
  readonly mapper = new TimeMapper();
  readonly chart: IChartApi;

  private host: HTMLElement;
  private o: ControllerOptions;
  private sym: SymbolInfo | null = null;
  private interval: Interval = '15m';
  private managed: ManagedSeries | null = null;
  private offManaged: (() => void) | null = null;
  private disposers: (() => void)[] = [];
  private chartType: ChartType = 'candles';
  private scaleMode: ScaleMode = 'normal';
  private showVolume = true;
  private main: ISeriesApi<SeriesType> | null = null;
  /** y pixel (inside the chart pane) of a price, or null — used by browser tests to aim at a drawing */
  priceToY(price: number): number | null {
    const y = this.main?.priceToCoordinate(price);
    return y === null || y === undefined ? null : (y as number);
  }
  priceAtY(y: number): number | null {
    const p = this.main?.coordinateToPrice(y);
    return p === null || p === undefined || !Number.isFinite(p as number) ? null : (p as number);
  }
  timeAtX(x: number): number | null {
    const l = this.chart.timeScale().coordinateToLogical(x);
    if (l === null || l === undefined) return null;
    const t = this.mapper.logicalToTime(l);
    return Number.isFinite(t) ? t : null;
  }
  private cs: ChartSettings = { ...DEFAULT_CHART_SETTINGS };
  private vol: ISeriesApi<SeriesType> | null = null;
  private pal: Palette;
  private replayView: Candle[] | null = null;
  private ha: Candle[] = [];
  private indInst: IndicatorInstance[] = [];
  private ind = new Map<string, IndRuntime>();
  private indTimer: ReturnType<typeof setTimeout> | null = null;
  private indCount = 0;
  private barColors: (string | null)[] | null = null;
  private shapes: ShapesPrimitive;
  private prims: ISeriesPrimitive<Time>[] = [];
  private priceLines = new Map<string, IPriceLine>();
  private lineSpecs: PriceLineSpec[] = [];
  private flow: OrderFlowFeed | null = null;
  private fpPrim: FootprintPrimitive | null = null;
  private vpPrim: VolumeProfilePrimitive | null = null;
  private hmPrim: HeatmapPrimitive | null = null;
  private ofOpts = { volumeProfile: false, heatmap: false, fpMult: 1 };
  private fpBase = 0;
  private heatBase = 0;
  private flowInfoAt = 0;
  readonly flowInfo = signal<FlowInfo | null>(null);
  private firstLoad = true;
  private syncing = false;
  private loadingMoreGuard = false;
  private cdEl: HTMLDivElement;
  private cdTimer: ReturnType<typeof setInterval>;
  private destroyed = false;

  constructor(host: HTMLElement, o: ControllerOptions) {
    this.host = host;
    this.o = o;
    this.pal = readPalette();
    this.chart = createChart(host, this.chartOptions());
    this.shapes = new ShapesPrimitive(this.mapper, (t) => this.barAt(t));
    this.cdEl = document.createElement('div');
    this.cdEl.className = 'countdown';
    host.appendChild(this.cdEl);

    this.chart.subscribeCrosshairMove((p) => this.onCrosshairMove(p));
    this.chart.subscribeClick((p) => this.onClick(p));
    this.chart.timeScale().subscribeVisibleLogicalRangeChange((r) => this.onRangeChange(r));
    host.addEventListener('pointerdown', () => this.o.onFocus?.(), { passive: true });
    this.cdTimer = setInterval(() => this.tickCountdown(), 1000);

    this.disposers.push(onCustomIndicatorsChange(() => this.onCustomChanged()));
    this.disposers.push(
      this.replay.on((e) => {
        if (e.type === 'reset') {
          this.replayView = e.candles.slice();
          this.fullLoad(false);
        } else if (e.type === 'update') {
          const v = this.replayView;
          if (!v) return;
          if (e.isNew) v.push(e.candle);
          else v[v.length - 1] = e.candle;
          this.applyLast(e.candle, e.isNew);
        } else if (e.type === 'end') {
          this.replayView = null;
          this.fullLoad(false);
        }
        this.syncReplayInfo();
      }),
    );
  }

  // ------------------------------------------------------------------ setup

  private chartOptions() {
    const p = this.pal;
    const cs = this.cs ?? DEFAULT_CHART_SETTINGS;
    const chStyle = LS_MAP[cs.crosshairStyle] ?? LineStyle.Dashed;
    const chColor = cs.crosshairColor || p.crosshair;
    const fontFamily =
      (typeof document !== 'undefined' ? getComputedStyle(document.documentElement).getPropertyValue('--font-ui').trim() : '') ||
      "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
    return {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: cs.bgColor || p.bg },
        textColor: p.text,
        fontFamily,
        fontSize: 11,
        attributionLogo: false,
        panes: { separatorColor: p.border, separatorHoverColor: p.accent, enableResize: true },
      },
      grid: { vertLines: { color: p.grid, visible: cs.vertGrid }, horzLines: { color: p.grid, visible: cs.horzGrid } },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: chColor, width: 1 as const, style: chStyle, labelBackgroundColor: p.panel },
        horzLine: { color: chColor, width: 1 as const, style: chStyle, labelBackgroundColor: p.panel },
      },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.08, bottom: 0.08 }, minimumWidth: 64 },
      timeScale: {
        borderVisible: false,
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 8,
        barSpacing: 8,
        minBarSpacing: 0.4,
        tickMarkFormatter: (t: Time, type: number) => formatTick(t as number, this.tz(), type),
      },
      localization: {
        timeFormatter: (t: Time) => formatCrosshairTime(t as number, this.tz(), INTERVAL_SECONDS[this.interval] < 86400),
      },
      handleScale: { axisPressedMouseMove: true, axisDoubleClickReset: true, mouseWheel: true, pinch: true },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: true },
      kineticScroll: { touch: true, mouse: false },
    };
  }

  private tz(): string {
    return this.sym ? resolveTz(this.o.getTz(), this.sym, this.interval) : 'UTC';
  }

  /** re-read CSS variables (theme switch) and restyle everything */
  applyTheme(): void {
    this.pal = readPalette();
    this.chart.applyOptions(this.chartOptions() as never);
    this.rebuildMain();
    this.rebuildIndicators();
  }

  setChartSettings(s: ChartSettings): void {
    this.cs = s;
    this.chart.applyOptions(this.chartOptions() as never);
    this.rebuildMain();
    this.pushMainData();
    this.computeIndicators(true);
    this.tickCountdown();
  }

  /** time zone setting changed: force the time axis to re-format */
  refreshTimeAxis(): void {
    this.chart.applyOptions({ localization: { timeFormatter: (t: Time) => formatCrosshairTime(t as number, this.tz(), INTERVAL_SECONDS[this.interval] < 86400) } } as never);
    this.chart.timeScale().applyOptions({ tickMarkFormatter: (t: Time, type: number) => formatTick(t as number, this.tz(), type) } as never);
  }

  // ------------------------------------------------------------------ data binding

  setSymbol(sym: SymbolInfo, interval: Interval): void {
    if (this.destroyed) return;
    const same = this.sym?.id === sym.id && this.interval === interval;
    if (same && this.managed) return;
    if (this.replay.active) this.replay.stop();
    this.releaseManaged();
    if (this.flow && this.flow.symbolId !== sym.id) this.destroyFlow();
    this.fpBase = 0;
    this.heatBase = 0;
    this.sym = sym;
    this.interval = interval;
    this.firstLoad = true;
    this.replayView = null;
    this.loading.value = true;
    this.error.value = null;
    this.legend.value = EMPTY_LEGEND;
    this.rebuildMain();
    const m = this.o.hub.acquire(sym, interval);
    this.managed = m;
    this.offManaged = m.on((e) => this.onSeriesEvent(e));
    this.disposers.push(
      effect(() => {
        this.loading.value = m.loading.value;
        this.error.value = m.error.value;
        this.integrity.value = m.integrity.value;
      }),
    );
    this.refreshTimeAxis();
    if (!m.loading.peek()) this.fullLoad(true);
  }

  private releaseManaged(): void {
    this.offManaged?.();
    this.offManaged = null;
    if (this.managed) this.o.hub.release(this.managed);
    this.managed = null;
  }

  private get view(): Candle[] {
    return this.replayView ?? this.managed?.candles ?? [];
  }

  private barAt(t: number): { h: number; l: number } | undefined {
    const v = this.view;
    let lo = 0;
    let hi = v.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (v[mid].t === t) return v[mid];
      if (v[mid].t < t) lo = mid + 1;
      else hi = mid - 1;
    }
    return undefined;
  }

  private onSeriesEvent(e: SeriesEvent): void {
    if (this.replayView) return; // replay owns the display
    switch (e.type) {
      case 'reset':
        this.fullLoad(true);
        break;
      case 'prepend': {
        const r = this.chart.timeScale().getVisibleLogicalRange();
        this.fullLoad(false);
        if (r) this.chart.timeScale().setVisibleLogicalRange({ from: r.from + e.count, to: r.to + e.count });
        break;
      }
      case 'bar':
        this.applyLast(e.candle, e.isNew);
        break;
      case 'patch': {
        const v = this.view;
        const last = v[v.length - 1];
        if (e.candles.length === 1 && last && e.candles[0].t === last.t) this.applyLast(e.candles[0], false);
        else this.fullLoad(false);
        break;
      }
    }
  }

  // ------------------------------------------------------------------ main series

  setChartType(t: ChartType): void {
    if (t === this.chartType && this.main) return;
    const was = this.chartType;
    this.chartType = t;
    this.rebuildMain();
    this.pushMainData();
    this.syncOrderFlow();
    // a footprint is unreadable at the default zoom (bars a few pixels wide): bring the latest bars up close on first switch
    if (t === 'footprint' && was !== 'footprint' && this.firstLoad === false) {
      const r = this.chart.timeScale().getVisibleLogicalRange();
      const n = this.view.length;
      if (r && n > 0 && r.to - r.from > 30) this.chart.timeScale().setVisibleLogicalRange({ from: n - 14, to: n + 1 });
    }
  }

  setScale(m: ScaleMode): void {
    this.scaleMode = m;
    this.chart.priceScale('right').applyOptions({ mode: m === 'log' ? PriceScaleMode.Logarithmic : m === 'percent' ? PriceScaleMode.Percentage : PriceScaleMode.Normal });
  }

  setShowVolume(v: boolean): void {
    this.showVolume = v;
    this.rebuildMain();
    this.pushMainData();
  }

  private rebuildMain(): void {
    if (this.destroyed) return;
    const c = this.chart;
    for (const p of this.prims) this.main?.detachPrimitive(p);
    this.detachShapes();
    for (const pl of this.priceLines.values()) this.main?.removePriceLine(pl);
    this.priceLines.clear();
    if (this.main) c.removeSeries(this.main);
    if (this.vol) c.removeSeries(this.vol);
    this.main = null;
    this.vol = null;
    const p = this.pal;
    const cs = this.cs ?? DEFAULT_CHART_SETTINGS;
    const sym = this.sym;
    const precision = cs.precision === 'default' ? (sym?.precision ?? 2) : cs.precision;
    const minMove = cs.precision === 'default' ? (sym?.tickSize ?? 0.01) : Number((10 ** -cs.precision).toFixed(cs.precision));
    const priceFormat = { type: 'price' as const, precision, minMove };
    const common = { priceFormat, lastValueVisible: true, priceLineVisible: cs.showPriceLine, priceLineWidth: 1 as const, priceLineStyle: LineStyle.Dotted };
    const upCol = cs.showBody ? cs.upColor : 'transparent';
    const dnCol = cs.showBody ? cs.downColor : 'transparent';
    const wUp = cs.showWick ? cs.wickUpColor : 'transparent';
    const wDn = cs.showWick ? cs.wickDownColor : 'transparent';
    switch (this.chartType) {
      case 'hollow':
        this.main = c.addSeries(CandlestickSeries, { ...common, upColor: 'transparent', downColor: dnCol, borderUpColor: cs.borderUpColor, borderDownColor: cs.borderDownColor, wickUpColor: wUp, wickDownColor: wDn, borderVisible: cs.showBorders }, 0);
        break;
      case 'bars':
        this.main = c.addSeries(BarSeries, { ...common, upColor: cs.upColor, downColor: cs.downColor, thinBars: false }, 0);
        break;
      case 'line':
        this.main = c.addSeries(LineSeries, { ...common, color: p.accent, lineWidth: 2 }, 0);
        break;
      case 'area':
        this.main = c.addSeries(AreaSeries, { ...common, lineColor: p.accent, topColor: withAlpha(p.accent, 0.28), bottomColor: withAlpha(p.accent, 0.02), lineWidth: 2 }, 0);
        break;
      case 'baseline':
        this.main = c.addSeries(BaselineSeries, { ...common, baseValue: { type: 'price', price: this.view[0]?.c ?? 0 }, topLineColor: cs.upColor, bottomLineColor: cs.downColor, topFillColor1: withAlpha(cs.upColor, 0.25), topFillColor2: withAlpha(cs.upColor, 0.02), bottomFillColor1: withAlpha(cs.downColor, 0.02), bottomFillColor2: withAlpha(cs.downColor, 0.25), lineWidth: 2 }, 0);
        break;
      default: // candles, heikin, footprint (footprint series is added by the order-flow module when available)
        this.main = c.addSeries(CandlestickSeries, { ...common, upColor: upCol, downColor: dnCol, borderUpColor: cs.borderUpColor, borderDownColor: cs.borderDownColor, wickUpColor: wUp, wickDownColor: wDn, borderVisible: cs.showBorders }, 0);
    }
    c.priceScale('right').applyOptions({ scaleMargins: { top: 0.08, bottom: this.showVolume ? 0.24 : 0.08 } });
    if (this.showVolume) {
      this.vol = c.addSeries(HistogramSeries, { priceFormat: { type: 'volume' }, priceScaleId: 'vol', lastValueVisible: false, priceLineVisible: false }, 0);
      c.priceScale('vol').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 }, visible: false } as never);
    }
    this.attachShapes();
    for (const pr of this.prims) this.main.attachPrimitive(pr);
    this.setScale(this.scaleMode);
    this.redrawPriceLines();
  }

  private attachShapes(): void {
    this.main?.attachPrimitive(this.shapes);
  }
  private detachShapes(): void {
    this.main?.detachPrimitive(this.shapes);
  }

  /** attach an extra primitive (drawings, volume profile, heatmap…) to the main series; survives chart-type changes */
  addPrimitive(p: ISeriesPrimitive<Time>): void {
    this.prims.push(p);
    this.main?.attachPrimitive(p);
  }
  removePrimitive(p: ISeriesPrimitive<Time>): void {
    this.prims = this.prims.filter((x) => x !== p);
    this.main?.detachPrimitive(p);
  }
  get mainSeries(): ISeriesApi<SeriesType> | null {
    return this.main;
  }

  private mainPoint(c: Candle, i: number, ha?: Candle): unknown {
    const time = c.t as UTCTimestamp;
    switch (this.chartType) {
      case 'line':
      case 'area':
      case 'baseline':
        return { time, value: c.c };
      default: {
        const s = ha ?? c;
        let col = this.barColors?.[i] ?? null;
        if (!col && this.cs.colorPrevClose && i > 0) {
          const prev = this.chartType === 'heikin' ? this.ha[i - 1] : this.view[i - 1];
          if (prev) col = s.c >= prev.c ? this.cs.upColor : this.cs.downColor;
        }
        const pt: Record<string, unknown> = { time, open: s.o, high: s.h, low: s.l, close: s.c };
        if (col) {
          pt.color = this.cs.showBody ? col : 'transparent';
          pt.borderColor = col;
          pt.wickColor = this.cs.showWick ? col : 'transparent';
        }
        return pt;
      }
    }
  }

  private pushMainData(): void {
    if (!this.main) return;
    const v = this.view;
    this.mapper.setBars(v.map((c) => c.t), INTERVAL_SECONDS[this.interval]);
    if (this.chartType === 'heikin') this.ha = heikinAshi(v);
    const data = v.map((c, i) => this.mainPoint(c, i, this.chartType === 'heikin' ? this.ha[i] : undefined));
    this.main.setData(data as never);
    if (this.vol) {
      const up = withAlpha(this.pal.up, 0.38);
      const dn = withAlpha(this.pal.down, 0.38);
      this.vol.setData(v.map((c) => ({ time: c.t as UTCTimestamp, value: c.v, color: c.c >= c.o ? up : dn })) as never);
    }
    if (this.chartType === 'baseline' && v.length) (this.main as ISeriesApi<'Baseline'>).applyOptions({ baseValue: { type: 'price', price: v[0].c } });
  }

  private fullLoad(resetView: boolean): void {
    if (this.destroyed) return;
    this.pushMainData();
    this.syncOrderFlow();
    this.computeIndicators(true);
    this.updateLegend(null);
    const n = this.view.length;
    if (n > 0 && (this.firstLoad || resetView)) {
      this.firstLoad = false;
      const ts = this.chart.timeScale();
      const bars = this.chartType === 'footprint' ? 14 : 140; // footprint cells need wide bars
      ts.setVisibleLogicalRange({ from: Math.max(0, n - bars), to: n - 1 + (this.chartType === 'footprint' ? 2 : 10) });
    }
    this.syncReplayInfo();
    this.tickCountdown();
  }

  private applyLast(c: Candle, isNew: boolean): void {
    if (!this.main) return;
    const v = this.view;
    const i = v.length - 1;
    if (isNew) {
      this.mapper.setBars(v.map((x) => x.t), INTERVAL_SECONDS[this.interval]);
    }
    let ha: Candle | undefined;
    if (this.chartType === 'heikin') {
      if (isNew) this.ha.push(heikinNext(this.ha[this.ha.length - 1], c));
      else this.ha[this.ha.length - 1] = heikinNext(this.ha[this.ha.length - 2], c);
      ha = this.ha[this.ha.length - 1];
    }
    this.main.update(this.mainPoint(c, i, ha) as never);
    if (this.vol) this.vol.update({ time: c.t as UTCTimestamp, value: c.v, color: c.c >= c.o ? withAlpha(this.pal.up, 0.38) : withAlpha(this.pal.down, 0.38) } as never);
    this.scheduleIndicators();
    this.updateLegend(null);
  }

  // ------------------------------------------------------------------ order flow (footprint, volume profile, depth heatmap)

  /** panel flags changed (volume profile / heatmap toggles, footprint row multiplier) */
  setOrderFlow(o: { volumeProfile: boolean; heatmap: boolean; fpMult: number }): void {
    this.ofOpts = { ...o };
    this.syncOrderFlow();
  }

  private flowConfig() {
    const tick = this.sym?.tickSize ?? 0.01;
    const mult = this.ofOpts.fpMult > 0 ? this.ofOpts.fpMult : 1;
    const fpRow = Math.max(tick, roundToStep(Math.round((this.fpBase * mult) / tick) * tick, tick));
    return { interval: this.interval, fpRow, heatRow: this.heatBase };
  }

  private setPrim<T extends ISeriesPrimitive<Time>>(cur: T | null, on: boolean, make: () => T): T | null {
    if (on && !cur) {
      const p = make();
      this.addPrimitive(p);
      return p;
    }
    if (!on && cur) {
      this.removePrimitive(cur);
      return null;
    }
    return cur;
  }

  private syncOrderFlow(): void {
    if (this.destroyed) return;
    const sym = this.sym;
    this.vpPrim = this.setPrim(
      this.vpPrim,
      this.ofOpts.volumeProfile,
      () => new VolumeProfilePrimitive({ candles: () => this.view, palette: () => this.pal, fmtPrice: (p) => formatPrice(p, this.sym?.precision ?? 2) }),
    );
    const wantFp = this.chartType === 'footprint';
    const wantHeat = this.ofOpts.heatmap;
    if (!sym || (!wantFp && !wantHeat && !this.flow)) {
      this.fpPrim = this.setPrim(this.fpPrim, false, () => null as never);
      this.hmPrim = this.setPrim(this.hmPrim, false, () => null as never);
      if (!this.flow) this.flowInfo.value = null;
      return;
    }
    // row sizes come from the typical bar size; frozen once per symbol/interval so the data isn't re-bucketed on every candle
    if ((this.fpBase === 0 || this.heatBase === 0) && this.view.length >= 3) {
      this.fpBase = autoRowSize(this.view, sym.tickSize, 12);
      this.heatBase = autoRowSize(this.view, sym.tickSize, 27);
    }
    if (this.fpBase === 0) return; // candles not loaded yet — fullLoad() calls again
    if (!this.flow) {
      this.flow = new OrderFlowFeed(this.o.hub.provider(sym), sym, this.flowConfig(), () => this.onFlowChange());
    } else {
      this.flow.configure(this.flowConfig());
    }
    const f = this.flow;
    if (wantFp) f.startTrades();
    if (wantHeat) f.startDepth();
    else f.stopDepth();
    this.fpPrim = this.setPrim(this.fpPrim, wantFp && f.canTrades, () => new FootprintPrimitive({ candles: () => this.view, flow: () => this.flow, palette: () => this.pal }));
    this.hmPrim = this.setPrim(this.hmPrim, wantHeat && f.canDepth, () => new HeatmapPrimitive({ flow: () => this.flow, mapper: this.mapper }));
    this.flowInfo.value = f.info();
    this.fpPrim?.refresh();
    this.hmPrim?.refresh(true);
  }

  /** read-only snapshot of the order-flow state for browser tests and diagnostics */
  debugFlow(): Record<string, unknown> | null {
    const f = this.flow;
    if (!f) return null;
    const g = f.heatmap();
    const fp = f.footprint();
    return {
      info: f.info(),
      config: f.config,
      fpBars: fp.list.length,
      heat: g ? { t0: g.t0, colMs: g.colMs, cols: g.cols, rows: g.rows, pLow: g.pLow, rowSize: g.rowSize, maxQty: g.maxQty } : null,
      prims: { fp: !!this.fpPrim, vp: !!this.vpPrim, hm: !!this.hmPrim },
      hmPaint: this.hmPrim?.lastPaint ?? null,
      lastBar: this.view.at(-1)?.t ?? 0,
      lastPrice: this.view.at(-1)?.c ?? 0,
    };
  }

  private onFlowChange(): void {
    this.fpPrim?.refresh();
    this.hmPrim?.refresh();
    const now = Date.now();
    if (this.flow && now - this.flowInfoAt > 500) {
      this.flowInfoAt = now;
      this.flowInfo.value = this.flow.info();
    }
  }

  private destroyFlow(): void {
    this.flow?.stop();
    this.flow = null;
    this.fpPrim = this.setPrim(this.fpPrim, false, () => null as never);
    this.hmPrim = this.setPrim(this.hmPrim, false, () => null as never);
    this.flowInfo.value = null;
  }

  // ------------------------------------------------------------------ indicators

  setIndicators(list: IndicatorInstance[]): void {
    const sig = (l: IndicatorInstance[]) => JSON.stringify(l);
    if (sig(list) === sig(this.indInst) && this.ind.size === list.filter((i) => i.visible && getIndicatorDef(i.defId)).length) return;
    this.indInst = list;
    this.rebuildIndicators();
  }

  private customTimer: ReturnType<typeof setTimeout> | null = null;

  /** a custom (script) indicator loaded, changed or produced new values: redraw just those, at most ~15 times a second */
  private onCustomChanged(): void {
    if (this.destroyed || this.customTimer || !this.indInst.some((i) => isCustomId(i.defId))) return;
    this.customTimer = setTimeout(() => {
      this.customTimer = null;
      if (this.destroyed) return;
      let rebuild = false;
      for (const inst of this.indInst) {
        if (!isCustomId(inst.defId) || !inst.visible) continue;
        const def = getIndicatorDef(inst.defId);
        const rt = this.ind.get(inst.uid);
        if (!!def !== !!rt || (def && rt && rt.def !== def)) {
          rebuild = true; // appeared, disappeared or its script was edited
          break;
        }
      }
      if (rebuild) this.rebuildIndicators();
      else {
        this.computeIndicators(true, (rt) => rt.def.group === 'Custom');
        this.updateLegend(null);
      }
    }, 60);
  }

  private teardownIndicators(): void {
    for (const rt of this.ind.values()) {
      for (const s of rt.series.values()) {
        try {
          this.chart.removeSeries(s);
        } catch {
          /* already gone */
        }
      }
    }
    this.ind.clear();
    const panes = this.chart.panes();
    for (let i = panes.length - 1; i >= 1; i--) {
      const ser = (panes[i] as unknown as { getSeries?: () => unknown[] }).getSeries?.();
      if (!ser || ser.length === 0) {
        try {
          this.chart.removePane(i);
        } catch {
          /* ignore */
        }
      }
    }
  }

  private rebuildIndicators(): void {
    if (this.destroyed) return;
    this.teardownIndicators();
    for (const inst of this.indInst) {
      const def = getIndicatorDef(inst.defId);
      if (!def || !inst.visible) continue;
      this.ind.set(inst.uid, { inst, def, pane: 0, series: new Map(), fills: [], result: null, hlinesDrawn: false });
    }
    this.indCount = -1;
    this.computeIndicators(true);
    this.layoutPanes();
    this.updateLegend(null);
  }

  private layoutPanes(): void {
    const panes = this.chart.panes();
    if (panes.length <= 1) return;
    panes[0].setStretchFactor(3.2);
    for (let i = 1; i < panes.length; i++) panes[i].setStretchFactor(1);
  }

  private scheduleIndicators(): void {
    if (this.indTimer || this.ind.size === 0) return;
    this.indTimer = setTimeout(() => {
      this.indTimer = null;
      this.computeIndicators(false);
      this.updateLegend(null);
    }, 120);
  }

  /** `only`: recompute and redraw just these indicators (the others keep their last result) — used when a custom script finishes */
  private computeIndicators(full: boolean, only?: (rt: IndRuntime) => boolean): void {
    const v = this.view;
    if (this.ind.size === 0) {
      this.barColors = null;
      this.shapes.setShapes([]);
      this.indCount = v.length;
      return;
    }
    if (v.length === 0) return;
    const incremental = !full && this.indCount === v.length;
    const incrementalAppend = !full && this.indCount === v.length - 1;
    const arrays: CandleArrays = toCandleArrays(v, INTERVAL_SECONDS[this.interval], this.tz() === 'local' ? Intl.DateTimeFormat().resolvedOptions().timeZone : this.tz());
    const allShapes: Shape[] = [];
    let colors: (string | null)[] | null = null;
    for (const rt of this.ind.values()) {
      let res: IndicatorResult;
      if (only && !only(rt) && rt.result) res = rt.result;
      else {
        res = computeIndicator(rt.def, arrays, rt.inst.inputs);
        rt.result = res;
        this.pushPlots(rt, res, arrays, only ? true : !(incremental || incrementalAppend));
      }
      if (res.shapes) allShapes.push(...res.shapes);
      if (res.barColors && rt.def.overlay) colors = res.barColors;
    }
    this.shapes.setShapes(this.cs.showShapes ? allShapes : []);
    const hadColors = this.barColors !== null;
    this.barColors = colors;
    if (colors || hadColors) {
      if (full || colors?.length !== undefined) this.pushMainData();
    }
    this.indCount = v.length;
  }

  private plotData(p: Plot, t: Float64Array, color: string, from: number, to: number): unknown[] {
    const out: unknown[] = [];
    for (let i = from; i <= to; i++) {
      const val = p.data[i];
      if (!Number.isFinite(val)) {
        out.push({ time: t[i] as UTCTimestamp });
        continue;
      }
      const pt: Record<string, unknown> = { time: t[i] as UTCTimestamp, value: val };
      const col = p.colors?.[i];
      if (col) pt.color = col;
      else if (p.style === 'histogram') pt.color = color;
      out.push(pt);
    }
    return out;
  }

  private pushPlots(rt: IndRuntime, res: IndicatorResult, arrays: CandleArrays, full: boolean): void {
    const n = arrays.length;
    const overlay = rt.def.overlay;
    for (const p of res.plots) {
      let s = rt.series.get(p.id);
      const color = rt.inst.colors?.[p.id] ?? p.color;
      if (!s) {
        if (!overlay && rt.pane === 0) rt.pane = this.chart.panes().length;
        const pane = overlay ? 0 : rt.pane;
        const base = { priceLineVisible: false, lastValueVisible: !overlay && !p.hidden, crosshairMarkerVisible: false, title: '' };
        const lw = (p.width ?? 2) as 1 | 2 | 3 | 4;
        if (p.style === 'histogram') s = this.chart.addSeries(HistogramSeries, { ...base, color, base: p.base ?? 0 }, pane);
        else if (p.style === 'area') s = this.chart.addSeries(AreaSeries, { ...base, lineColor: color, topColor: withAlpha(color, 0.25), bottomColor: withAlpha(color, 0.02), lineWidth: lw }, pane);
        else if (p.style === 'circles' || p.style === 'cross') s = this.chart.addSeries(LineSeries, { ...base, color, lineVisible: false, pointMarkersVisible: true, pointMarkersRadius: 2 }, pane);
        else s = this.chart.addSeries(LineSeries, { ...base, color, lineWidth: lw, lineStyle: LS_MAP[p.lineStyle ?? 'solid'], lineType: p.style === 'step' ? LineType.WithSteps : LineType.Simple }, pane);
        rt.series.set(p.id, s);
        full = true;
        if (!overlay) this.layoutPanes();
      }
      if (full) s.setData(this.plotData(p, arrays.t, color, 0, n - 1) as never);
      else s.update(this.plotData(p, arrays.t, color, n - 1, n - 1)[0] as never);
    }
    // a plot that is no longer returned (a script that now fails, or changed its plots) must not keep painting its old values
    if (full) for (const [id, s] of rt.series) if (!res.plots.some((p) => p.id === id)) s.setData([]);
    if (!rt.hlinesDrawn && res.hlines && res.plots.length) {
      const first = rt.series.get(res.plots[0].id);
      if (first) {
        for (const h of res.hlines) first.createPriceLine({ price: h.value, color: h.color ?? '#7d8799', lineWidth: 1, lineStyle: LS_MAP[h.style ?? 'dashed'], axisLabelVisible: false, title: h.title ?? '' });
        rt.hlinesDrawn = true;
      }
    }
    if (res.fills && rt.fills.length === 0) {
      for (const f of res.fills) {
        const host = rt.series.get(f.a);
        if (!host) continue;
        const fp = new FillPrimitive();
        host.attachPrimitive(fp);
        rt.fills.push(fp);
      }
    }
    if (res.fills) {
      res.fills.forEach((f, i) => {
        const a = res.plots.find((p) => p.id === f.a);
        const b = res.plots.find((p) => p.id === f.b);
        if (a && b && rt.fills[i]) rt.fills[i].setData(a.data, b.data, f.up, f.down);
      });
    }
  }

  // ------------------------------------------------------------------ legend / crosshair

  private onCrosshairMove(p: MouseEventParams<Time>): void {
    const t = p.time === undefined ? null : (p.time as number);
    this.updateLegend(t);
    if (!this.syncing) this.o.onCrosshair?.(t);
  }

  private indexAtTime(t: number): number {
    const v = this.view;
    let lo = 0;
    let hi = v.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (v[mid].t <= t) {
        ans = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return ans;
  }

  private updateLegend(t: number | null): void {
    const v = this.view;
    if (!this.sym || v.length === 0) {
      this.legend.value = EMPTY_LEGEND;
      return;
    }
    let i = t === null ? v.length - 1 : this.indexAtTime(t);
    if (i < 0) i = v.length - 1;
    const c = v[i];
    const prev = i > 0 ? v[i - 1].c : c.o;
    const chg = c.c - prev;
    const pr = this.sym.precision;
    const inds: LegendIndicator[] = [];
    for (const inst of this.indInst) {
      const rt = this.ind.get(inst.uid);
      const def = getIndicatorDef(inst.defId);
      if (!def) {
        // a custom script that is still loading, failed, or was deleted: say so instead of silently showing nothing
        const info = getCustomInfo(inst.defId);
        if (info) inds.push({ uid: inst.uid, name: `${info.name ?? 'Custom script'}${info.state === 'error' ? ' ⚠ ' + (info.error ?? '') : info.state === 'missing' ? ' (deleted)' : ' …'}`.slice(0, 90), visible: inst.visible, values: [] });
        continue;
      }
      const values: LegendValue[] = [];
      if (rt?.result) {
        for (const p of rt.result.plots) {
          if (p.hidden) continue;
          const val = p.data[i];
          values.push({ title: p.title, value: Number.isFinite(val) ? formatPrice(val, Math.abs(val) >= 100 ? 2 : 4) : '—', color: rt.inst.colors?.[p.id] ?? p.colors?.[i] ?? p.color });
        }
      }
      const warn = isCustomId(inst.defId) && getCustomInfo(inst.defId)?.state === 'error' ? ` ⚠ ${getCustomInfo(inst.defId)?.error ?? ''}`.slice(0, 80) : '';
      inds.push({ uid: inst.uid, name: indLabel(def.shortName, inst.inputs) + warn, visible: inst.visible, values });
    }
    this.legend.value = {
      time: c.t,
      o: formatPrice(c.o, pr),
      h: formatPrice(c.h, pr),
      l: formatPrice(c.l, pr),
      c: formatPrice(c.c, pr),
      v: formatVolume(c.v),
      chg: (chg >= 0 ? '+' : '') + formatPrice(chg, pr),
      chgPct: formatPct(prev ? (chg / prev) * 100 : 0),
      up: chg >= 0,
      indicators: inds,
    };
  }

  /** mirror another panel's crosshair (UNIX s) or clear it */
  setExternalCrosshair(t: number | null): void {
    if (!this.main) return;
    this.syncing = true;
    try {
      if (t === null) this.chart.clearCrosshairPosition();
      else {
        const i = this.indexAtTime(t);
        if (i >= 0) this.chart.setCrosshairPosition(this.view[i].c, this.view[i].t as UTCTimestamp, this.main);
      }
    } finally {
      this.syncing = false;
    }
  }

  // ------------------------------------------------------------------ visible range sync / history paging

  private onRangeChange(r: { from: number; to: number } | null): void {
    if (!r || this.syncing) return;
    // lazy-load older history when the user scrolls near the left edge
    const m = this.managed;
    if (m && !this.replayView && r.from < 25 && !m.exhausted && !this.loadingMoreGuard) {
      this.loadingMoreGuard = true;
      void m.loadMore(1000).finally(() => {
        this.loadingMoreGuard = false;
      });
    }
    if (this.o.onVisibleRange) {
      const a = this.mapper.logicalToTime(r.from);
      const b = this.mapper.logicalToTime(r.to);
      this.o.onVisibleRange(a, b);
    }
    this.positionCountdown();
  }

  getVisibleTimeRange(): { from: number; to: number } | null {
    const r = this.chart.timeScale().getVisibleLogicalRange();
    return r ? { from: this.mapper.logicalToTime(r.from), to: this.mapper.logicalToTime(r.to) } : null;
  }

  setVisibleTimeRange(from: number, to: number): void {
    this.syncing = true;
    try {
      this.chart.timeScale().setVisibleLogicalRange({ from: this.mapper.timeToLogical(from), to: this.mapper.timeToLogical(to) });
    } finally {
      setTimeout(() => (this.syncing = false), 0);
    }
  }

  scrollToLatest(): void {
    this.chart.timeScale().scrollToRealTime();
  }

  fit(): void {
    const n = this.view.length;
    if (n) this.chart.timeScale().setVisibleLogicalRange({ from: 0, to: n - 1 + 5 });
  }

  zoom(factor: number): void {
    const ts = this.chart.timeScale();
    const r = ts.getVisibleLogicalRange();
    if (!r) return;
    const span = Math.max(5, Math.min(5000, (r.to - r.from) * factor));
    ts.setVisibleLogicalRange({ from: r.to - span, to: r.to });
  }

  panBars(fraction: number): void {
    const ts = this.chart.timeScale();
    const r = ts.getVisibleLogicalRange();
    if (!r) return;
    const shift = (r.to - r.from) * fraction;
    ts.setVisibleLogicalRange({ from: r.from + shift, to: r.to + shift });
  }

  resetView(): void {
    this.chart.priceScale('right').applyOptions({ autoScale: true });
    const n = this.view.length;
    if (!n) return;
    const bars = this.chartType === 'footprint' ? 14 : 140;
    this.chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - bars), to: n - 1 + (this.chartType === 'footprint' ? 2 : 10) });
  }

  // ------------------------------------------------------------------ replay

  beginReplayPick(): void {
    if (this.view.length < 5) return;
    this.replayPicking = true;
    this.syncReplayInfo();
  }
  cancelReplayPick(): void {
    this.replayPicking = false;
    this.syncReplayInfo();
  }
  private replayPicking = false;

  private onClick(p: MouseEventParams<Time>): void {
    this.o.onFocus?.();
    if (!this.replayPicking || p.time === undefined) return;
    this.replayPicking = false;
    this.startReplayAt(p.time as number);
  }

  startReplayAt(t: number): void {
    const all = this.managed?.candles;
    if (!all || all.length < 2) return;
    const idx = this.replay.indexAtOrBefore(all, t);
    this.replayPicking = false;
    this.replay.start(all.slice(), Math.max(0, idx));
    this.o.onReplayStarted?.();
  }

  /** start replay a little way back from the latest bar (one-click) */
  startReplayFromRecent(barsBack = 60): void {
    const all = this.managed?.candles;
    if (!all || all.length < 10) return;
    this.replay.start(all.slice(), Math.max(0, all.length - 1 - barsBack));
    this.o.onReplayStarted?.();
  }

  stopReplay(): void {
    this.replayPicking = false;
    this.replay.stop();
    this.syncReplayInfo();
  }

  private syncReplayInfo(): void {
    this.replayInfo.value = { active: this.replay.active, playing: this.replay.state === 'playing', speed: this.replay.speed, index: this.replay.index, total: this.replay.length, picking: this.replayPicking };
  }

  // ------------------------------------------------------------------ price lines (alerts)

  setPriceLines(lines: PriceLineSpec[]): void {
    this.lineSpecs = lines;
    this.redrawPriceLines();
  }

  updatePriceLine(id: string, price: number): void {
    const pl = this.priceLines.get(id);
    if (pl) pl.applyOptions({ price });
  }

  private redrawPriceLines(): void {
    if (!this.main) return;
    for (const pl of this.priceLines.values()) this.main.removePriceLine(pl);
    this.priceLines.clear();
    for (const l of this.lineSpecs) {
      this.priceLines.set(l.id, this.main.createPriceLine({ price: l.price, color: l.color, lineWidth: 1, lineStyle: l.dashed === false ? LineStyle.Solid : LineStyle.Dashed, axisLabelVisible: true, title: l.title }));
    }
  }

  // ------------------------------------------------------------------ countdown

  private tickCountdown(): void {
    const v = this.view;
    const sym = this.sym;
    const last = v[v.length - 1];
    if (!this.cs.showCountdown || !sym || !last || this.replayView) {
      this.cdEl.style.display = 'none';
      return;
    }
    const left = barEnd(sym.session, this.interval, last.t) - Date.now() / 1000;
    if (left < 0 || left > INTERVAL_SECONDS[this.interval] + 5) {
      this.cdEl.style.display = 'none';
      return;
    }
    this.cdEl.textContent = formatCountdown(left);
    this.positionCountdown();
  }

  private positionCountdown(): void {
    const v = this.view;
    const last = v[v.length - 1];
    if (!this.main || !last || this.replayView) return;
    const y = this.main.priceToCoordinate(last.c);
    if (y === null) {
      this.cdEl.style.display = 'none';
      return;
    }
    const w = this.chart.priceScale('right').width();
    this.cdEl.style.display = this.cdEl.textContent ? 'block' : 'none';
    this.cdEl.style.width = `${w}px`;
    this.cdEl.style.top = `${(y as number) + 13}px`;
  }

  // ------------------------------------------------------------------ misc

  get symbol(): SymbolInfo | null {
    return this.sym;
  }
  get currentInterval(): Interval {
    return this.interval;
  }
  get managedSeries(): ManagedSeries | null {
    return this.managed;
  }
  /** loaded candles (live, or the replay view while replaying) */
  candles(): Candle[] {
    return this.view;
  }
  async retry(): Promise<void> {
    await this.managed?.reload();
  }

  screenshot(): HTMLCanvasElement {
    return this.chart.takeScreenshot();
  }

  destroy(): void {
    this.destroyed = true;
    if (this.customTimer) clearTimeout(this.customTimer);
    clearInterval(this.cdTimer);
    if (this.indTimer) clearTimeout(this.indTimer);
    this.replay.stop();
    this.releaseManaged();
    this.destroyFlow();
    for (const d of this.disposers) d();
    this.disposers = [];
    this.cdEl.remove();
    this.chart.remove();
  }
}

function indLabel(short: string, inputs: Record<string, number | boolean | string>): string {
  const nums = Object.values(inputs).filter((v) => typeof v === 'number').slice(0, 3);
  return nums.length ? `${short} (${nums.join(', ')})` : short;
}
