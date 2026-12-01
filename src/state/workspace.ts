// Workspace model (layout, panels, sync, watchlist, theme) + persistence. Pure functions + a tiny signal store.
// Persistence uses localStorage inside try/catch (private mode / blocked storage must not break the app).

import { signal, computed } from '@preact/signals';
import type { IndicatorInstance } from '../indicators/types';
import { INTERVALS, type Interval } from '../types';

export type ChartType = 'candles' | 'hollow' | 'heikin' | 'bars' | 'line' | 'area' | 'baseline' | 'footprint';
export const CHART_TYPES: ChartType[] = ['candles', 'hollow', 'heikin', 'bars', 'line', 'area', 'baseline', 'footprint'];
export type ScaleMode = 'normal' | 'log' | 'percent';
export type LayoutId = '1' | '2' | '2v' | '3' | '4' | '6';
export const LAYOUTS: Record<LayoutId, { panels: number; label: string }> = {
  '1': { panels: 1, label: 'Single chart' },
  '2': { panels: 2, label: '2 side by side' },
  '2v': { panels: 2, label: '2 stacked' },
  '3': { panels: 3, label: '1 + 2' },
  '4': { panels: 4, label: '2 × 2' },
  '6': { panels: 6, label: '3 × 2' },
};
export type ThemeId = 'dark' | 'light';
export type FontId = 'system' | 'jakarta' | 'dm' | 'ibm' | 'manrope';
export const FONT_OPTIONS: Array<{ id: FontId; label: string }> = [
  { id: 'system', label: 'System Sans (TradingView Classic)' },
  { id: 'jakarta', label: 'Plus Jakarta Sans (Modern Fintech)' },
  { id: 'dm', label: 'DM Sans (Exchange Geometric)' },
  { id: 'ibm', label: 'IBM Plex Sans (Institutional)' },
  { id: 'manrope', label: 'Manrope (Mobile Native Clean)' },
];
export type Magnet = 'off' | 'weak' | 'strong';

export interface PanelState {
  id: string;
  symbolId: string;
  interval: Interval;
  chartType: ChartType;
  scale: ScaleMode;
  showVolume: boolean;
  indicators: IndicatorInstance[];
  /** overlays on the price pane */
  volumeProfile: boolean;
  heatmap: boolean;
  /** footprint row height relative to the automatic size (0.5 = finer, 2 = coarser) */
  fpMult: number;
}

export const FP_MULTS = [0.5, 1, 2, 4, 8] as const;

export interface SyncState {
  crosshair: boolean;
  time: boolean;
  symbol: boolean;
  interval: boolean;
}

export interface WatchlistDef {
  id: string;
  name: string;
  symbols: string[];
}

export interface ChartSettings {
  colorPrevClose: boolean;
  showBody: boolean;
  upColor: string;
  downColor: string;
  showBorders: boolean;
  borderUpColor: string;
  borderDownColor: string;
  showWick: boolean;
  wickUpColor: string;
  wickDownColor: string;
  precision: 'default' | number;
  showTitle: boolean;
  showOhlc: boolean;
  showChange: boolean;
  showVolLegend: boolean;
  showIndTitles: boolean;
  showIndValues: boolean;
  showPriceLine: boolean;
  showCountdown: boolean;
  vertGrid: boolean;
  horzGrid: boolean;
  bgColor: string;
  crosshairStyle: 'dashed' | 'solid' | 'dotted';
  crosshairColor: string;
  watermark: boolean;
  showAlertLines: boolean;
  alertSound: boolean;
  alertTrigger: 'once' | 'every_time' | 'every_crossing';
  alertNotify: boolean;
  showShapes: boolean;
  showSessionBadge: boolean;
}

export const DEFAULT_CHART_SETTINGS: ChartSettings = {
  colorPrevClose: false,
  showBody: true,
  upColor: '#089981',
  downColor: '#f23645',
  showBorders: true,
  borderUpColor: '#089981',
  borderDownColor: '#f23645',
  showWick: true,
  wickUpColor: '#089981',
  wickDownColor: '#f23645',
  precision: 'default',
  showTitle: true,
  showOhlc: true,
  showChange: true,
  showVolLegend: true,
  showIndTitles: true,
  showIndValues: true,
  showPriceLine: true,
  showCountdown: true,
  vertGrid: true,
  horzGrid: true,
  bgColor: '',
  crosshairStyle: 'dashed',
  crosshairColor: '',
  watermark: false,
  showAlertLines: true,
  alertSound: true,
  alertTrigger: 'once',
  alertNotify: true,
  showShapes: true,
  showSessionBadge: true,
};

export interface Workspace {
  v: 1;
  layout: LayoutId;
  panels: PanelState[];
  active: string;
  sync: SyncState;
  theme: ThemeId;
  font: FontId;
  /** 'local' = browser time zone, otherwise an IANA zone like Asia/Kolkata */
  tz: string;
  watchlist: string[];
  watchlists: WatchlistDef[];
  activeWatchlist: string;
  magnet: Magnet;
  snapIndicators: boolean;
  syncDrawings: boolean;
  hidePositions: boolean;
  chartSettings: ChartSettings;
}

export const DEFAULT_WATCHLIST = [
  'BINANCE:BTCUSDT',
  'BINANCE:ETHUSDT',
  'BINANCE:SOLUSDT',
  'US:ES_FUT',
  'US:NQ_FUT',
  'US:YM_FUT',
  'US:SPX',
  'US:NDX',
  'US:AAPL',
  'US:NVDA',
  'US:TSLA',
  'WORLD:GOLD_FUT',
  'WORLD:SILVER_FUT',
  'WORLD:FTSE',
  'WORLD:N225',
  'WORLD:GIFT_NIFTY',
  'NSE:NIFTY',
  'NSE:BANKNIFTY',
  'BSE:SENSEX',
  'NSE:RELIANCE',
  'NSE:TCS',
  'NSE:HDFCBANK',
  'NSE:INFY',
  'FX:EURUSD',
  'FX:GBPUSD',
  'FX:USDJPY',
  'FX:USDINR',
  'FX:XAUUSD',
  'FX:XAGUSD',
];

let pid = 0;
export const newPanelId = (): string => `p${Date.now().toString(36)}${(pid++).toString(36)}`;

export function newPanel(symbolId: string, interval: Interval = '15m'): PanelState {
  return { id: newPanelId(), symbolId, interval, chartType: 'candles', scale: 'normal', showVolume: true, indicators: [], volumeProfile: false, heatmap: false, fpMult: 1 };
}

export function defaultWorkspace(): Workspace {
  const p = newPanel('BINANCE:BTCUSDT', '15m');
  return {
    v: 1,
    layout: '1',
    panels: [p],
    active: p.id,
    sync: { crosshair: true, time: false, symbol: false, interval: false },
    theme: 'dark',
    font: 'system',
    tz: 'local',
    watchlist: [...DEFAULT_WATCHLIST],
    watchlists: [{ id: 'default', name: 'Watchlist', symbols: [...DEFAULT_WATCHLIST] }],
    activeWatchlist: 'default',
    magnet: 'weak',
    snapIndicators: false,
    syncDrawings: false,
    hidePositions: false,
    chartSettings: { ...DEFAULT_CHART_SETTINGS },
  };
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;

function normalizePanel(raw: unknown): PanelState | null {
  if (!isObj(raw) || typeof raw.symbolId !== 'string' || !/^[A-Z]+:[\w.&-]+$/i.test(raw.symbolId)) return null;
  const symbolId = raw.symbolId.toUpperCase().startsWith('SIM:') ? 'BINANCE:BTCUSDT' : raw.symbolId;
  const interval = INTERVALS.includes(raw.interval as Interval) ? (raw.interval as Interval) : '15m';
  const chartType = CHART_TYPES.includes(raw.chartType as ChartType) ? (raw.chartType as ChartType) : 'candles';
  const scale = (['normal', 'log', 'percent'] as const).includes(raw.scale as ScaleMode) ? (raw.scale as ScaleMode) : 'normal';
  const inds: IndicatorInstance[] = [];
  if (Array.isArray(raw.indicators)) {
    for (const i of raw.indicators.slice(0, 20)) {
      if (isObj(i) && typeof i.uid === 'string' && typeof i.defId === 'string') {
        inds.push({ uid: i.uid, defId: i.defId, inputs: isObj(i.inputs) ? (i.inputs as IndicatorInstance['inputs']) : {}, visible: i.visible !== false, colors: isObj(i.colors) ? (i.colors as Record<string, string>) : undefined });
      }
    }
  }
  return {
    id: typeof raw.id === 'string' ? raw.id : newPanelId(),
    symbolId,
    interval,
    chartType,
    scale,
    showVolume: raw.showVolume !== false,
    indicators: inds,
    volumeProfile: raw.volumeProfile === true,
    heatmap: raw.heatmap === true,
    fpMult: (FP_MULTS as readonly number[]).includes(raw.fpMult as number) ? (raw.fpMult as number) : 1,
  };
}

/** Accepts anything (old versions, corrupt JSON) and returns a valid workspace. */
export function normalizeWorkspace(raw: unknown): Workspace {
  const d = defaultWorkspace();
  if (!isObj(raw)) return d;
  const layout: LayoutId = typeof raw.layout === 'string' && raw.layout in LAYOUTS ? (raw.layout as LayoutId) : '1';
  let panels = (Array.isArray(raw.panels) ? raw.panels : []).map(normalizePanel).filter((p): p is PanelState => p !== null);
  if (panels.length === 0) panels = d.panels;
  panels = fitPanels(panels, layout);
  const ids = new Set<string>();
  for (const p of panels) {
    if (ids.has(p.id)) p.id = newPanelId();
    ids.add(p.id);
  }
  const syncRaw = isObj(raw.sync) ? raw.sync : {};
  const filterSyms = (arr: unknown): string[] =>
    Array.isArray(arr)
      ? arr.filter((s): s is string => typeof s === 'string' && /^[A-Z]+:[\w.&-]+$/i.test(s) && !s.toUpperCase().startsWith('SIM:')).slice(0, 100)
      : [];
  const watch = Array.isArray(raw.watchlist) ? filterSyms(raw.watchlist) : d.watchlist;
  let watchlists: WatchlistDef[] = [];
  if (Array.isArray(raw.watchlists)) {
    for (const w of raw.watchlists.slice(0, 20)) {
      if (isObj(w) && typeof w.id === 'string' && w.id && typeof w.name === 'string' && w.name.trim()) {
        watchlists.push({ id: w.id, name: w.name.trim().slice(0, 40), symbols: filterSyms(w.symbols) });
      }
    }
  }
  if (watchlists.length === 0) watchlists = [{ id: 'default', name: 'Watchlist', symbols: watch }];
  const activeWatchlist = typeof raw.activeWatchlist === 'string' && watchlists.some((w) => w.id === raw.activeWatchlist) ? raw.activeWatchlist : watchlists[0].id;
  const activeSyms = watchlists.find((w) => w.id === activeWatchlist)!.symbols;
  const csRaw = isObj(raw.chartSettings) ? raw.chartSettings : {};
  const hex = (v: unknown, def: string) => (typeof v === 'string' && /^#[0-9a-f]{3,8}$/i.test(v) ? v : def);
  const prec = csRaw.precision;
  const precision: ChartSettings['precision'] = typeof prec === 'number' && Number.isInteger(prec) && prec >= 0 && prec <= 6 ? prec : 'default';
  const chartSettings: ChartSettings = {
    colorPrevClose: csRaw.colorPrevClose === true,
    showBody: csRaw.showBody !== false,
    upColor: hex(csRaw.upColor, DEFAULT_CHART_SETTINGS.upColor),
    downColor: hex(csRaw.downColor, DEFAULT_CHART_SETTINGS.downColor),
    showBorders: csRaw.showBorders !== false,
    borderUpColor: hex(csRaw.borderUpColor, DEFAULT_CHART_SETTINGS.borderUpColor),
    borderDownColor: hex(csRaw.borderDownColor, DEFAULT_CHART_SETTINGS.borderDownColor),
    showWick: csRaw.showWick !== false,
    wickUpColor: hex(csRaw.wickUpColor, DEFAULT_CHART_SETTINGS.wickUpColor),
    wickDownColor: hex(csRaw.wickDownColor, DEFAULT_CHART_SETTINGS.wickDownColor),
    precision,
    showTitle: csRaw.showTitle !== false,
    showOhlc: csRaw.showOhlc !== false,
    showChange: csRaw.showChange !== false,
    showVolLegend: csRaw.showVolLegend !== false,
    showIndTitles: csRaw.showIndTitles !== false,
    showIndValues: csRaw.showIndValues !== false,
    showPriceLine: csRaw.showPriceLine !== false,
    showCountdown: csRaw.showCountdown !== false,
    vertGrid: csRaw.vertGrid !== false,
    horzGrid: csRaw.horzGrid !== false,
    bgColor: typeof csRaw.bgColor === 'string' && /^#[0-9a-f]{3,8}$/i.test(csRaw.bgColor) ? csRaw.bgColor : '',
    crosshairStyle: csRaw.crosshairStyle === 'solid' || csRaw.crosshairStyle === 'dotted' ? csRaw.crosshairStyle : 'dashed',
    crosshairColor: typeof csRaw.crosshairColor === 'string' && /^#[0-9a-f]{3,8}$/i.test(csRaw.crosshairColor) ? csRaw.crosshairColor : '',
    watermark: csRaw.watermark === true,
    showAlertLines: csRaw.showAlertLines !== false,
    alertSound: csRaw.alertSound !== false,
    alertTrigger: csRaw.alertTrigger === 'every_crossing' ? 'every_crossing' : csRaw.alertTrigger === 'every_time' ? 'every_time' : 'once',
    alertNotify: csRaw.alertNotify !== false,
    showShapes: csRaw.showShapes !== false,
    showSessionBadge: csRaw.showSessionBadge !== false,
  };
  return {
    v: 1,
    layout,
    panels,
    active: typeof raw.active === 'string' && ids.has(raw.active) ? raw.active : panels[0].id,
    sync: {
      crosshair: syncRaw.crosshair !== false,
      time: syncRaw.time === true,
      symbol: syncRaw.symbol === true,
      interval: syncRaw.interval === true,
    },
    theme: raw.theme === 'light' ? 'light' : 'dark',
    font: raw.font === 'jakarta' || raw.font === 'dm' || raw.font === 'ibm' || raw.font === 'manrope' ? raw.font : 'system',
    tz: typeof raw.tz === 'string' && raw.tz.length < 64 ? raw.tz : 'local',
    watchlist: activeSyms,
    watchlists,
    activeWatchlist,
    magnet: raw.magnet === 'off' || raw.magnet === 'strong' ? raw.magnet : 'weak',
    snapIndicators: raw.snapIndicators === true,
    syncDrawings: raw.syncDrawings === true,
    hidePositions: raw.hidePositions === true,
    chartSettings,
  };
}

/** Keep the first N panels, or clone the last panel's symbol to fill up (new panels reuse the active symbol/interval). */
export function fitPanels(panels: PanelState[], layout: LayoutId): PanelState[] {
  const n = LAYOUTS[layout].panels;
  if (panels.length >= n) return panels.slice(0, n);
  const out = [...panels];
  const seed = panels[panels.length - 1];
  while (out.length < n) out.push({ ...newPanel(seed.symbolId, seed.interval), chartType: seed.chartType });
  return out;
}

const KEY = 'zt.workspace.v1';

export function loadWorkspace(storage: Pick<Storage, 'getItem'> | null = safeStorage()): Workspace {
  try {
    const raw = storage?.getItem(KEY);
    if (raw) return normalizeWorkspace(JSON.parse(raw));
  } catch {
    /* corrupt or blocked — start fresh */
  }
  return defaultWorkspace();
}

export function saveWorkspace(ws: Workspace, storage: Pick<Storage, 'setItem'> | null = safeStorage()): void {
  try {
    storage?.setItem(KEY, JSON.stringify(ws));
  } catch {
    /* quota / blocked */
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

// ---------------- reactive store ----------------

export const workspace = signal<Workspace>(defaultWorkspace());
export const activePanel = computed(() => workspace.value.panels.find((p) => p.id === workspace.value.active) ?? workspace.value.panels[0]);

let saveTimer: ReturnType<typeof setTimeout> | null = null;
function persistSoon(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveWorkspace(workspace.value), 400);
}

export function initWorkspace(storage?: Pick<Storage, 'getItem'> | null): void {
  workspace.value = loadWorkspace(storage);
}

export function mutate(fn: (ws: Workspace) => Workspace): void {
  workspace.value = fn(workspace.value);
  persistSoon();
}

export function updatePanel(id: string, patch: Partial<PanelState>): void {
  mutate((ws) => {
    let panels = ws.panels.map((p) => (p.id === id ? { ...p, ...patch } : p));
    const changed = ws.panels.find((p) => p.id === id);
    // synced symbol / interval propagate to every panel
    if (changed) {
      if (ws.sync.symbol && patch.symbolId) panels = panels.map((p) => ({ ...p, symbolId: patch.symbolId! }));
      if (ws.sync.interval && patch.interval) panels = panels.map((p) => ({ ...p, interval: patch.interval! }));
    }
    return { ...ws, panels };
  });
}

export function setLayout(layout: LayoutId): void {
  mutate((ws) => {
    const panels = fitPanels(ws.panels, layout);
    return { ...ws, layout, panels, active: panels.some((p) => p.id === ws.active) ? ws.active : panels[0].id };
  });
}

export function setActive(id: string): void {
  if (workspace.value.active !== id) mutate((ws) => ({ ...ws, active: id }));
}

export function patchWorkspace(patch: Partial<Omit<Workspace, 'v' | 'panels'>>): void {
  mutate((ws) => ({ ...ws, ...patch }));
}

export function toggleWatch(symbolId: string): void {
  mutate((ws) => {
    const next = ws.watchlist.includes(symbolId) ? ws.watchlist.filter((s) => s !== symbolId) : [...ws.watchlist, symbolId];
    const watchlists = ws.watchlists.map((w) => (w.id === ws.activeWatchlist ? { ...w, symbols: next } : w));
    return { ...ws, watchlist: next, watchlists };
  });
}

export function reorderWatch(fromIndex: number, toIndex: number): void {
  if (fromIndex === toIndex) return;
  mutate((ws) => {
    if (fromIndex < 0 || fromIndex >= ws.watchlist.length || toIndex < 0 || toIndex >= ws.watchlist.length) return ws;
    const next = [...ws.watchlist];
    const [item] = next.splice(fromIndex, 1);
    next.splice(toIndex, 0, item);
    const watchlists = ws.watchlists.map((w) => (w.id === ws.activeWatchlist ? { ...w, symbols: next } : w));
    return { ...ws, watchlist: next, watchlists };
  });
}

export function selectWatchlist(id: string): void {
  mutate((ws) => {
    const target = ws.watchlists.find((w) => w.id === id);
    if (!target) return ws;
    return { ...ws, activeWatchlist: target.id, watchlist: target.symbols };
  });
}

export function createWatchlist(name: string): void {
  const clean = name.trim().slice(0, 40);
  if (!clean) return;
  mutate((ws) => {
    const id = `wl_${Date.now().toString(36)}`;
    const next: WatchlistDef = { id, name: clean, symbols: [] };
    return { ...ws, watchlists: [...ws.watchlists, next], activeWatchlist: id, watchlist: [] };
  });
}

export function deleteWatchlist(id: string): void {
  mutate((ws) => {
    if (ws.watchlists.length <= 1) return ws;
    const watchlists = ws.watchlists.filter((w) => w.id !== id);
    const active = ws.activeWatchlist === id ? watchlists[0] : watchlists.find((w) => w.id === ws.activeWatchlist) ?? watchlists[0];
    return { ...ws, watchlists, activeWatchlist: active.id, watchlist: active.symbols };
  });
}

export function renameWatchlist(id: string, name: string): void {
  const clean = name.trim().slice(0, 40);
  if (!clean) return;
  mutate((ws) => ({
    ...ws,
    watchlists: ws.watchlists.map((w) => (w.id === id ? { ...w, name: clean } : w)),
  }));
}

let uidSeq = 0;
export const newUid = (): string => `i${Date.now().toString(36)}${(uidSeq++).toString(36)}`;
