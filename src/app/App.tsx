import { effect, signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { Activity, Bell, CandlestickChart, List, PenLine, Settings } from 'lucide-preact';
import { BRAND } from '../brand';
import { formatPct, formatPrice } from '../chart/format';
import { activePanel, workspace } from '../state/workspace';
import { startAlertRuntime } from './alertsRuntime';
import { ChartPanel } from './ChartPanel';
import { AboutDialog, AlertDialog } from './Dialogs';
import { ChartSettingsDialog } from './ChartSettingsDialog';
import { ConnectDialog } from './ConnectDialog';
import { AiStudio } from './AiStudio';
import { IndicatorDialog, IndicatorSettingsDialog } from './IndicatorDialog';
import { Sidebar } from './Sidebar';
import { SymbolSearch } from './SymbolSearch';
import { DrawingHint, DrawingToolbar } from './Toolbar';
import { TopBar } from './TopBar';
import { activeController, controllers, data, dialog, dismissToast, ensureSymbol, goWatchlist, initSmartHistory, openChart, openSearch, openSideTab, sideTab, syncDialogHistory, toasts } from './store';

const mobileDraw = signal(false);

function Toasts() {
  const list = toasts.value;
  return (
    <div class="toasts" role="status" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} class={`toast ${t.kind}`} onClick={() => dismissToast(t.id)}>
          <b>{t.title}</b>
          {t.body ? <span class="muted">{t.body}</span> : null}
        </div>
      ))}
    </div>
  );
}

export function App() {
  const ws = workspace.value;
  const activeSymId = activePanel.value.symbolId;
  const dlg = dialog.value;
  const tab = sideTab.value;

  // live browser tab title: TICKER PRICE ▲/▼ PCT% · PbChart
  useEffect(() => {
    const ticker = activeSymId.split(':')[1] ?? activeSymId;
    document.title = `${ticker} · ${BRAND.name}`;
    let alive = true;
    let cleanup: (() => void) | null = null;
    void ensureSymbol(activeSymId).then((sym) => {
      if (!alive || !sym) return;
      const h = data.hub.watchQuote(sym);
      const stop = effect(() => {
        const q = h.quote.value;
        if (!q) return;
        const price = formatPrice(q.last, sym.precision);
        const pct = q.prevClose ? ((q.last - q.prevClose) / q.prevClose) * 100 : undefined;
        const chg = pct !== undefined ? ` ${pct >= 0 ? '▲' : '▼'} ${formatPct(pct)}` : '';
        document.title = `${sym.ticker} ${price}${chg} · ${BRAND.name}`;
      });
      cleanup = () => {
        stop();
        h.release();
      };
    });
    return () => {
      alive = false;
      cleanup?.();
    };
  }, [activeSymId]);

  // theme + font: set the attributes first, then let each chart re-read CSS variables
  useEffect(() => {
    document.documentElement.dataset.theme = ws.theme;
    document.documentElement.dataset.font = ws.font;
    const id = requestAnimationFrame(() => {
      for (const c of controllers.values()) c.applyTheme();
    });
    return () => cancelAnimationFrame(id);
  }, [ws.theme, ws.font]);

  useEffect(() => startAlertRuntime(), []);
  useEffect(() => initSmartHistory(), []);

  useEffect(() => {
    syncDialogHistory(dlg !== null);
  }, [dlg]);

  useEffect(() => {
    if (tab === 'watch') mobileDraw.value = false;
  }, [tab]);

  // sign in to a remembered broker by itself (careful: never repeats a refused login — see data/personal.ts)
  useEffect(() => {
    data.personal.start();
    return () => data.personal.stop();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        openSearch({ kind: 'panel', panelId: workspace.peek().active });
      } else if (e.altKey && e.key.toLowerCase() === 'r') {
        e.preventDefault();
        activeController()?.scrollToLatest();
      } else if (!mod && !e.altKey && !dialog.peek() && /^[a-zA-Z0-9]$/.test(e.key)) {
        const el = e.target as HTMLElement | null;
        const tag = el?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return;
        e.preventDefault();
        openSearch({ kind: 'panel', panelId: workspace.peek().active }, e.key.toUpperCase());
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div class="shell">
      <TopBar />
      <DrawingToolbar />
      <main class="main">
        <div class={`grid l-${ws.layout}`}>
          {ws.panels.map((p) => (
            <ChartPanel key={p.id} panel={p} single={ws.panels.length === 1} />
          ))}
        </div>
        <DrawingHint />
        {mobileDraw.value ? (
          <div class="mobile-draw">
            <DrawingToolbar vertical={false} />
          </div>
        ) : null}
      </main>
      <Sidebar />
      <nav class="bottom-nav" aria-label="Main">
        <button class={tab === 'watch' ? 'on' : ''} onClick={() => ((mobileDraw.value = false), goWatchlist())}>
          <List size={20} />
          Watch
        </button>
        <button class={!tab && !mobileDraw.value ? 'on' : ''} onClick={() => ((mobileDraw.value = false), openChart())}>
          <CandlestickChart size={20} />
          Chart
        </button>
        <button class={mobileDraw.value ? 'on' : ''} onClick={() => (openChart(), (mobileDraw.value = !mobileDraw.value))}>
          <PenLine size={20} />
          Draw
        </button>
        <button class={tab === 'oi' ? 'on' : ''} onClick={() => ((mobileDraw.value = false), openSideTab('oi'))}>
          <Activity size={20} />
          OI
        </button>
        <button class={tab === 'alerts' ? 'on' : ''} onClick={() => ((mobileDraw.value = false), openSideTab('alerts'))}>
          <Bell size={20} />
          Alerts
        </button>
        <button class={tab === 'settings' ? 'on' : ''} onClick={() => ((mobileDraw.value = false), openSideTab('settings'))}>
          <Settings size={20} />
          More
        </button>
      </nav>
      {dlg === 'search' ? <SymbolSearch /> : null}
      {dlg === 'indicators' ? <IndicatorDialog /> : null}
      {dlg === 'indicatorSettings' ? <IndicatorSettingsDialog /> : null}
      {dlg === 'ai' ? <AiStudio /> : null}
      {dlg === 'alert' ? <AlertDialog /> : null}
      {dlg === 'connect' ? <ConnectDialog /> : null}
      {dlg === 'chartSettings' ? <ChartSettingsDialog /> : null}
      {dlg === 'about' ? <AboutDialog /> : null}
      <Toasts />
    </div>
  );
}
