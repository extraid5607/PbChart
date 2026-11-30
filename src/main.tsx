import { render } from 'preact';
import './styles/theme.css';
import './styles/app.css';
import './styles/extra.css';
import { App } from './app/App';
import { scriptIndicators, scriptStore } from './ai/runtime';
import { initWorkspace, workspace } from './state/workspace';
import { activeController, installPrompt, type BeforeInstallPromptEvent } from './app/store';

initWorkspace();
document.documentElement.dataset.theme = workspace.value.theme;
document.documentElement.dataset.font = workspace.value.font;

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt.value = e as BeforeInstallPromptEvent;
});
window.addEventListener('appinstalled', () => {
  installPrompt.value = null;
});
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

// Tiny read-only handle for debugging / automated browser tests (no mutation, no secrets).
(window as unknown as { __zt?: unknown }).__zt = {
  ready: true,
  /** state of the saved indicator scripts (name + loading / ok / error) */
  custom: () => scriptStore.list().map((s) => ({ id: s.id, name: s.name, ...scriptIndicators.status('custom:' + s.id) })),
  range: () => activeController()?.getVisibleTimeRange() ?? null,
  bars: () => activeController()?.candles().length ?? 0,
  lastTime: () => activeController()?.candles().at(-1)?.t ?? 0,
  replay: () => activeController()?.replayInfo.value ?? null,
  /** zoom so the last n bars fill the pane (view only; used by browser tests) */
  showLastBars: (n: number) => {
    const c = activeController();
    const len = c?.candles().length ?? 0;
    if (c && len) c.chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, len - n), to: len + 1 });
  },
  flow: () => activeController()?.debugFlow() ?? null,
  /** pixel y of a price in the active chart pane (browser tests aim drags with it) */
  priceY: (p: number) => activeController()?.priceToY(p) ?? null,
  coord: (l: number) => {
    const ts = activeController()?.chart.timeScale();
    return ts ? { x: ts.logicalToCoordinate(l as never), range: ts.getVisibleLogicalRange(), w: ts.width() } : null;
  },
  scrollOpts: () => {
    const o = activeController()?.chart.options();
    return o ? { scroll: o.handleScroll, scale: o.handleScale } : null;
  },
};

render(<App />, document.getElementById('app')!);
