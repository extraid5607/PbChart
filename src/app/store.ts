// App-level state: services (data hub), UI signals, toasts, symbol cache, controller registry and
// the cross-panel sync helpers. Components import from here; nothing in here renders.

import { signal } from '@preact/signals';
import { useEffect, useState } from 'preact/hooks';
import type { ChartController } from '../chart/controller';
import { createAppData } from '../data/registry';
import type { FeedStatus, Interval, MarketProvider, SymbolInfo } from '../types';
import { mutate, updatePanel, workspace, type PanelState } from '../state/workspace';

export const data = createAppData();

// ---------------------------------------------------------------- UI signals

export type SideTab = 'watch' | 'oi' | 'alerts' | 'settings';
export const sideTab = signal<SideTab | null>('watch');

export type DialogId = null | 'search' | 'indicators' | 'indicatorSettings' | 'about' | 'alert' | 'layout' | 'ai' | 'connect' | 'chartSettings';
export const dialog = signal<DialogId>(null);

export const indicatorTarget = signal<{ panelId: string; uid: string } | null>(null);
export function openIndicatorSettings(panelId: string, uid: string): void {
  indicatorTarget.value = { panelId, uid };
  dialog.value = 'indicatorSettings';
}

export interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}
export const installPrompt = signal<BeforeInstallPromptEvent | null>(null);
export async function triggerInstall(): Promise<void> {
  const p = installPrompt.value;
  if (!p) return;
  try {
    await p.prompt();
    const res = await p.userChoice;
    if (res.outcome === 'accepted') installPrompt.value = null;
  } catch {
    /* dismissed */
  }
}

/** which saved script the AI Studio should open with (null = a blank editor) */
export const aiScript = signal<string | null>(null);
export function openStudio(scriptId: string | null = null): void {
  aiScript.value = scriptId;
  dialog.value = 'ai';
}

export type SearchMode = { kind: 'panel'; panelId: string } | { kind: 'watch' };
export const searchMode = signal<SearchMode>({ kind: 'watch' });
export const searchSeed = signal('');
export function openSearch(mode: SearchMode, seed = ''): void {
  searchMode.value = mode;
  searchSeed.value = seed;
  dialog.value = 'search';
}

/** prefill for the alert dialog */
export const alertDraft = signal<{ symbolId: string; level?: number } | null>(null);

// ---------------------------------------------------------------- toasts

export interface Toast {
  id: number;
  title: string;
  body?: string;
  kind: 'info' | 'warn' | 'error';
}
export const toasts = signal<Toast[]>([]);
let toastSeq = 1;
export function toast(title: string, body?: string, kind: Toast['kind'] = 'info', ms = 6000): void {
  const t: Toast = { id: toastSeq++, title, body, kind };
  toasts.value = [...toasts.value.slice(-3), t];
  setTimeout(() => dismissToast(t.id), ms);
}
export function dismissToast(id: number): void {
  toasts.value = toasts.value.filter((t) => t.id !== id);
}

// ---------------------------------------------------------------- symbols

const symCache = new Map<string, SymbolInfo>();
const symPending = new Map<string, Promise<SymbolInfo | null>>();
export const symbolVersion = signal(0);

export function cacheSymbol(s: SymbolInfo): void {
  symCache.set(s.id, s);
}

export function getCachedSymbol(id: string): SymbolInfo | undefined {
  return symCache.get(id);
}

export function ensureSymbol(id: string): Promise<SymbolInfo | null> {
  const hit = symCache.get(id);
  if (hit) return Promise.resolve(hit);
  let p = symPending.get(id);
  if (!p) {
    p = data.registry.resolve(id).then((s) => {
      symPending.delete(id);
      if (s) {
        symCache.set(id, s);
        symbolVersion.value++;
      }
      return s;
    });
    symPending.set(id, p);
  }
  return p;
}

/** resolves a symbol id; `undefined` while loading, `null` if unknown */
export function useSymbol(id: string): SymbolInfo | null | undefined {
  const [s, setS] = useState<SymbolInfo | null | undefined>(() => symCache.get(id));
  useEffect(() => {
    let live = true;
    const hit = symCache.get(id);
    if (hit) setS(hit);
    else {
      setS(undefined);
      void ensureSymbol(id).then((r) => live && setS(r));
    }
    return () => {
      live = false;
    };
  }, [id]);
  return s;
}

export function useProviderStatus(p: MarketProvider | undefined): FeedStatus | undefined {
  const [st, setSt] = useState<FeedStatus | undefined>(() => p?.status());
  useEffect(() => {
    if (!p) return;
    setSt(p.status());
    return p.onStatus(setSt);
  }, [p]);
  return st;
}

// ---------------------------------------------------------------- panels: sync + controller registry

export const controllers = new Map<string, ChartController>();

export function setPanelSymbol(panelId: string, symbolId: string): void {
  const ws = workspace.peek();
  if (ws.sync.symbol) {
    mutate((w) => ({ ...w, panels: w.panels.map((p) => ({ ...p, symbolId })) }));
  } else updatePanel(panelId, { symbolId });
}

export function setPanelInterval(panelId: string, interval: Interval): void {
  const ws = workspace.peek();
  if (ws.sync.interval) mutate((w) => ({ ...w, panels: w.panels.map((p) => ({ ...p, interval })) }));
  else updatePanel(panelId, { interval });
}

export function syncCrosshair(from: string, t: number | null): void {
  if (!workspace.peek().sync.crosshair) return;
  for (const [id, c] of controllers) if (id !== from) c.setExternalCrosshair(t);
}

export function syncRange(from: string, a: number, b: number): void {
  if (!workspace.peek().sync.time) return;
  for (const [id, c] of controllers) if (id !== from) c.setVisibleTimeRange(a, b);
}

export function activeController(): ChartController | undefined {
  return controllers.get(workspace.peek().active);
}

export function panelById(id: string): PanelState | undefined {
  return workspace.peek().panels.find((p) => p.id === id);
}

// ---------------------------------------------------------------- feed status helper

export const STATE_LABEL: Record<FeedStatus['state'], string> = {
  live: 'LIVE',
  delayed: 'DELAYED',
  stale: 'STALE',
  closed: 'MARKET CLOSED',
  connecting: 'CONNECTING',
  offline: 'OFFLINE',
  simulated: 'SIMULATED',
  login: 'LOCKED',
};

// ---------------------------------------------------------------- smart Back navigation (Watchlist -> Chart -> Back -> Watchlist -> Back -> exit)

type NavMark = 'watch' | 'chart' | 'tab' | 'dialog';
let historyReady = false;
let skipNextPop = false;

function navMark(): NavMark | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window.history.state as { pbNav?: NavMark } | null)?.pbNav;
}

export function initSmartHistory(): () => void {
  if (typeof window === 'undefined') return () => {};
  historyReady = true;
  if (!navMark()) {
    try {
      window.history.replaceState({ ...(window.history.state ?? {}), pbNav: 'watch' }, '');
    } catch {
      /* ignore */
    }
  }
  const onPop = (e: PopStateEvent) => {
    if (skipNextPop) {
      skipNextPop = false;
      return;
    }
    const st = (e.state as { pbNav?: NavMark; tab?: SideTab } | null) ?? null;
    const target = st?.pbNav ?? 'watch';
    if (dialog.peek() !== null) {
      dialog.value = null;
    }
    if (target === 'chart') {
      sideTab.value = null;
    } else if (target === 'tab') {
      const nextTab = st?.tab && st.tab !== 'watch' ? st.tab : 'alerts';
      if (sideTab.peek() === null || sideTab.peek() === 'watch') sideTab.value = nextTab;
    } else {
      sideTab.value = 'watch';
    }
  };
  window.addEventListener('popstate', onPop);
  return () => window.removeEventListener('popstate', onPop);
}

/** Switch to Chart view and push a single history entry from Watchlist so Back returns to Watchlist first. */
export function openChart(): void {
  sideTab.value = null;
  dialog.value = null;
  if (!historyReady || typeof window === 'undefined') return;
  const cur = navMark();
  try {
    if (cur === 'dialog') {
      window.history.replaceState({ pbNav: 'chart' }, '');
    } else if (cur !== 'chart') {
      window.history.pushState({ pbNav: 'chart' }, '');
    }
  } catch {
    /* ignore */
  }
}

/** Open a side tab on mobile/desktop; on mobile push one history entry so Back lands on Watchlist. */
export function openSideTab(tab: SideTab): void {
  if (tab === 'watch') {
    goWatchlist();
    return;
  }
  sideTab.value = tab;
  if (!historyReady || typeof window === 'undefined') return;
  if (window.innerWidth <= 820) {
    const cur = navMark();
    try {
      if (cur === 'chart' || cur === 'tab') window.history.replaceState({ pbNav: 'tab', tab }, '');
      else window.history.pushState({ pbNav: 'tab', tab }, '');
    } catch {
      /* ignore */
    }
  }
}

/** Return to Watchlist landing view and unwind any pushed chart/tab state so the next Back closes the app. */
export function goWatchlist(): void {
  dialog.value = null;
  sideTab.value = 'watch';
  if (!historyReady || typeof window === 'undefined') return;
  const cur = navMark();
  if (cur === 'chart' || cur === 'tab' || cur === 'dialog') {
    skipNextPop = true;
    window.history.back();
  }
}

/** Keep browser history aligned with open dialogs so Back dismisses overlays before navigating away. */
export function syncDialogHistory(open: boolean): void {
  if (!historyReady || typeof window === 'undefined') return;
  const cur = navMark();
  try {
    if (open && cur !== 'dialog') {
      window.history.pushState({ pbNav: 'dialog', under: cur ?? 'watch' }, '');
    } else if (!open && cur === 'dialog') {
      skipNextPop = true;
      window.history.back();
    }
  } catch {
    /* ignore */
  }
}
