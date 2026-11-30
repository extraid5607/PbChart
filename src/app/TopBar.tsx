import { Activity, Bell, Download, Info, LayoutGrid, Link2, Maximize2, Moon, PanelRight, Search, Settings, Sparkles, Sun } from 'lucide-preact';
import { LAYOUTS, activePanel, patchWorkspace, setLayout, workspace, type LayoutId, type SyncState } from '../state/workspace';
import { BRAND } from '../brand';
import { alertList } from './alertsRuntime';
import { dialog, goWatchlist, installPrompt, openChart, openSearch, openSideTab, openStudio, sideTab, triggerInstall } from './store';
import { MenuItem, PbLogo, Popover, usePopover } from './ui';

export function TopBar() {
  const ws = workspace.value;
  const p = activePanel.value;
  const layoutMenu = usePopover();
  const syncMenu = usePopover();
  const activeAlerts = alertList.value.filter((a) => a.status === 'active').length;
  const toggle = (k: keyof SyncState) => patchWorkspace({ sync: { ...ws.sync, [k]: !ws.sync[k] } });
  const anySync = Object.values(ws.sync).some(Boolean);

  const fullscreen = () => {
    try {
      if (document.fullscreenElement) void document.exitFullscreen();
      else void document.documentElement.requestFullscreen();
    } catch {
      /* not allowed */
    }
  };

  return (
    <header class="topbar">
      <div class="brand">
        <span class="brand-mark">
          <PbLogo size={22} />
        </span>
        <span class="brand-name">{BRAND.name}</span>
      </div>
      <span class="sep" />
      <button class="btn search-btn" onClick={() => openSearch({ kind: 'panel', panelId: p.id })} aria-label="Search symbols">
        <Search size={15} />
        <span class="hide-sm" style="flex:1;text-align:left">
          {p.symbolId.split(':')[1]} — search…
        </span>
        <span class="tag hide-sm">Ctrl K</span>
      </button>
      <span class="spacer" />
      <button class="pill" onClick={layoutMenu.toggle} aria-label="Chart layout" title="Chart layout">
        <LayoutGrid size={16} />
        <span class="hide-md">{LAYOUTS[ws.layout].label}</span>
      </button>
      <Popover rect={layoutMenu.rect} onClose={layoutMenu.close} align="right">
        {(Object.keys(LAYOUTS) as LayoutId[]).map((id) => (
          <MenuItem key={id} on={ws.layout === id} onClick={() => (setLayout(id), layoutMenu.close())}>
            {LAYOUTS[id].label}
          </MenuItem>
        ))}
      </Popover>
      <button class={`pill${anySync ? ' on' : ''}`} onClick={syncMenu.toggle} aria-label="Sync between charts" title="Sync between charts">
        <Link2 size={16} />
        <span class="hide-md">Sync</span>
      </button>
      <Popover rect={syncMenu.rect} onClose={syncMenu.close} align="right">
        <div class="menu-title">Sync across charts</div>
        {(
          [
            ['crosshair', 'Crosshair'],
            ['time', 'Scroll & zoom'],
            ['symbol', 'Symbol'],
            ['interval', 'Interval'],
          ] as [keyof SyncState, string][]
        ).map(([k, l]) => (
          <MenuItem key={k} on={ws.sync[k]} onClick={() => toggle(k)} k={ws.sync[k] ? 'On' : 'Off'}>
            {l}
          </MenuItem>
        ))}
      </Popover>
      <button class={`pill${sideTab.value === 'oi' ? ' on' : ''}`} onClick={() => (sideTab.value === 'oi' ? (typeof window !== 'undefined' && window.innerWidth <= 820 ? goWatchlist() : (sideTab.value = null)) : openSideTab('oi'))} aria-label="Open Interest" title="Indian Index Option Chain Open Interest">
        <Activity size={16} />
        <span class="hide-md">OI</span>
      </button>
      <button class="pill" onClick={() => openStudio()} aria-label="AI indicator studio" title="AI indicator studio — build your own indicator">
        <Sparkles size={16} />
        <span class="hide-md">AI Studio</span>
      </button>
      <button class={`pill${sideTab.value === 'alerts' ? ' on' : ''}`} onClick={() => (sideTab.value === 'alerts' ? (typeof window !== 'undefined' && window.innerWidth <= 820 ? goWatchlist() : (sideTab.value = null)) : openSideTab('alerts'))} aria-label="Alerts" title="Alerts" style="position:relative">
        <Bell size={16} />
        <span class="hide-md">Alerts</span>
        {activeAlerts > 0 ? <span class="count-dot">{activeAlerts}</span> : null}
      </button>
      <button class="pill" onClick={() => patchWorkspace({ theme: ws.theme === 'dark' ? 'light' : 'dark' })} aria-label="Toggle theme" title="Toggle theme">
        {ws.theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
        <span class="hide-md">{ws.theme === 'dark' ? 'Light' : 'Dark'}</span>
      </button>
      <button class="pill" onClick={fullscreen} aria-label="Fullscreen" title="Fullscreen">
        <Maximize2 size={15} />
        <span class="hide-md">Fullscreen</span>
      </button>
      {installPrompt.value ? (
        <button class="pill" onClick={() => void triggerInstall()} aria-label="Install app" title="Install PbChart app">
          <Download size={15} />
          <span class="hide-md">Install</span>
        </button>
      ) : null}
      <button class="pill" onClick={() => (dialog.value = 'about')} aria-label="About" title="About & data sources">
        <Info size={16} />
        <span class="hide-md">About</span>
      </button>
      <button class={`pill${sideTab.value === 'settings' ? ' on' : ''}`} onClick={() => (sideTab.value === 'settings' ? (typeof window !== 'undefined' && window.innerWidth <= 820 ? goWatchlist() : (sideTab.value = null)) : openSideTab('settings'))} aria-label="Settings" title="Settings">
        <Settings size={16} />
        <span class="hide-md">Settings</span>
      </button>
      <button class={`pill hide-sm${sideTab.value === 'watch' ? ' on' : ''}`} onClick={() => (sideTab.value === 'watch' ? openChart() : goWatchlist())} aria-label="Watchlist" title="Watchlist panel">
        <PanelRight size={16} />
        <span class="hide-md">Panel</span>
      </button>
    </header>
  );
}
