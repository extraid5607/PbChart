// Right sidebar: watchlist (live prices), alerts, settings.

import { effect } from '@preact/signals';
import { useEffect, useRef, useState } from 'preact/hooks';
import { Bell, BellOff, Download, Eye, ListPlus, MoreVertical, Pause, Play, Plus, Trash2, X, Info, Moon, Sun, Settings, List } from 'lucide-preact';
import { formatPct, formatPrice } from '../chart/format';
import { getBuiltin } from '../indicators/registry';
import type { Alert } from '../engine/alerts';
import type { Quote } from '../types';
import { createWatchlist, defaultWorkspace, deleteWatchlist, FONT_OPTIONS, mutate, patchWorkspace, renameWatchlist, reorderWatch, selectWatchlist, toggleWatch, updatePanel, workspace, type FontId, type SyncState } from '../state/workspace';
import { alertList, engine, firedLog } from './alertsRuntime';
import { alertDraft, data, dialog, goWatchlist, installPrompt, openChart, openSearch, setPanelSymbol, sideTab, triggerInstall, useProviderStatus, useSymbol } from './store';
import { OpenInterestPanel } from './OpenInterest';
import { FeedBadge, MenuItem, Popover, usePopover } from './ui';

// ------------------------------------------------------------------ watchlist

function WatchRow({ id, current, onPick }: { id: string; current: boolean; onPick: () => void }) {
  const sym = useSymbol(id);
  const [q, setQ] = useState<Quote | undefined>(() => (sym ? data.hub.peekQuote(sym.id) : undefined));
  const [flash, setFlash] = useState<'up' | 'down' | null>(null);
  const prev = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!sym) return;
    setQ((cur) => cur ?? data.hub.peekQuote(sym.id));
    const h = data.hub.watchQuote(sym);
    const stop = effect(() => setQ(h.quote.value));
    return () => {
      stop();
      h.release();
    };
  }, [sym]);

  useEffect(() => {
    const last = q?.last;
    if (last !== undefined && prev.current !== undefined && last !== prev.current) {
      setFlash(last > prev.current ? 'up' : 'down');
      const t = setTimeout(() => setFlash(null), 450);
      prev.current = last;
      return () => clearTimeout(t);
    }
    prev.current = last;
  }, [q?.last]);

  const pr = sym?.precision ?? 2;
  const diff = q?.prevClose ? q.last - q.prevClose : undefined;
  const pct = diff !== undefined && q?.prevClose ? (diff / q.prevClose) * 100 : undefined;
  const ticker = sym?.ticker ?? id.split(':')[1] ?? id;
  return (
    <div class={`wl-row${current ? ' cur' : ''}`} role="button" tabIndex={0} onClick={onPick} onKeyDown={(e) => (e.key === 'Enter' ? onPick() : null)}>
      <div style="min-width:0">
        <div class="sym">{ticker}</div>
        <div class="nm">{sym?.name ?? id.split(':')[0]}</div>
      </div>
      <div class={`px num${flash ? ` flash-${flash}` : ''}`}>{q ? formatPrice(q.last, pr) : '—'}</div>
      <div class={`chg num ${pct === undefined ? 'muted' : pct >= 0 ? 'up' : 'down'}`}>
        {pct !== undefined && diff !== undefined ? (
          <>
            <div class="chg-pct">{formatPct(pct)}</div>
            <div class="chg-amt">{`${diff >= 0 ? '+' : '−'}${formatPrice(Math.abs(diff), pr)}`}</div>
          </>
        ) : null}
      </div>
    </div>
  );
}

function Watchlist() {
  const ws = workspace.value;
  const active = ws.panels.find((p) => p.id === ws.active) ?? ws.panels[0];
  const activeWl = ws.watchlists.find((w) => w.id === ws.activeWatchlist) ?? ws.watchlists[0];
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [nameInput, setNameInput] = useState('');
  const wlMenu = usePopover();
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [overIdx, setOverIdx] = useState<number | null>(null);
  const rowRefs = useRef<Array<HTMLDivElement | null>>([]);
  const suppressClick = useRef(false);

  const submitForm = () => {
    if (!nameInput.trim()) return;
    if (renaming) renameWatchlist(activeWl.id, nameInput);
    else createWatchlist(nameInput);
    setNameInput('');
    setCreating(false);
    setRenaming(false);
  };

  const startLongPress = (idx: number, e: PointerEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button.x')) return;
    suppressClick.current = false;
    const startX = e.clientX;
    const startY = e.clientY;
    let activeDrag = false;
    let currentOver = idx;

    const timer = setTimeout(() => {
      activeDrag = true;
      suppressClick.current = true;
      setDragIdx(idx);
      setOverIdx(idx);
    }, 220);

    const onMove = (ev: PointerEvent) => {
      if (!activeDrag) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > 6) cleanup(false);
        return;
      }
      ev.preventDefault();
      let found = currentOver;
      for (let i = 0; i < ws.watchlist.length; i++) {
        const el = rowRefs.current[i];
        if (!el) continue;
        const r = el.getBoundingClientRect();
        if (ev.clientY >= r.top && ev.clientY <= r.bottom) {
          found = i;
          break;
        }
      }
      if (found !== currentOver) {
        currentOver = found;
        setOverIdx(found);
      }
    };

    const cleanup = (commit: boolean) => {
      clearTimeout(timer);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      if (activeDrag) {
        if (commit && currentOver !== idx) reorderWatch(idx, currentOver);
        setDragIdx(null);
        setOverIdx(null);
        setTimeout(() => {
          suppressClick.current = false;
        }, 50);
      }
    };

    const onUp = () => cleanup(true);
    const onCancel = () => cleanup(false);

    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  };

  return (
    <div>
      <div style="display:flex;align-items:center;padding:6px 8px;gap:4px;border-bottom:1px solid var(--border)">
        <div class="wl-tabs" role="tablist" aria-label="Watchlists">
          {ws.watchlists.map((w) => {
            const on = w.id === ws.activeWatchlist;
            return (
              <button
                key={w.id}
                class={`wl-tab${on ? ' on' : ''}`}
                role="tab"
                aria-selected={on}
                onClick={() => selectWatchlist(w.id)}
              >
                {w.name}
              </button>
            );
          })}
        </div>
        <button
          class="ibtn"
          aria-label="New watchlist"
          title="New watchlist"
          onClick={() => {
            setRenaming(false);
            setNameInput('');
            setCreating((v) => !v);
          }}
        >
          <ListPlus size={16} />
        </button>
        <button class="ibtn" aria-label="Add symbol" title="Add symbol" onClick={() => openSearch({ kind: 'watch' })}>
          <Plus size={16} />
        </button>
        <button class="ibtn" aria-label="Watchlist options" title="Manage watchlists" onClick={wlMenu.toggle}>
          <MoreVertical size={15} />
        </button>
        <Popover rect={wlMenu.rect} onClose={wlMenu.close} align="right">
          <MenuItem
            icon={<ListPlus size={14} />}
            onClick={() => {
              wlMenu.close();
              setRenaming(false);
              setNameInput('');
              setCreating(true);
            }}
          >
            New watchlist
          </MenuItem>
          <MenuItem
            onClick={() => {
              wlMenu.close();
              setCreating(false);
              setNameInput(activeWl.name);
              setRenaming(true);
            }}
          >
            Rename “{activeWl.name}”
          </MenuItem>
          {ws.watchlists.length > 1 ? (
            <MenuItem
              icon={<Trash2 size={14} />}
              onClick={() => {
                wlMenu.close();
                if (window.confirm(`Delete watchlist "${activeWl.name}"?`)) deleteWatchlist(activeWl.id);
              }}
            >
              Delete “{activeWl.name}”
            </MenuItem>
          ) : null}
        </Popover>
        <button class="ibtn" aria-label="Open chart" title="Open chart" onClick={() => (typeof window !== 'undefined' && window.innerWidth <= 820 ? openChart() : (sideTab.value = null))}>
          <X size={15} />
        </button>
      </div>
      {creating || renaming ? (
        <div style="display:flex;align-items:center;gap:6px;padding:8px 10px;border-bottom:1px solid var(--border);background:var(--panel-2)">
          <input
            class="input"
            style="flex:1;min-width:0;height:28px;font-size:12px"
            placeholder={renaming ? 'Rename watchlist…' : 'New watchlist name…'}
            value={nameInput}
            maxLength={40}
            autoFocus
            onInput={(e) => setNameInput((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submitForm();
              if (e.key === 'Escape') {
                setCreating(false);
                setRenaming(false);
              }
            }}
          />
          <button class="btn primary" style="height:28px;padding:0 10px;font-size:12px" onClick={submitForm}>
            {renaming ? 'Save' : 'Add'}
          </button>
        </div>
      ) : null}
      {ws.watchlist.length === 0 ? <div class="empty">This watchlist is empty. Add symbols with +.</div> : null}
      {ws.watchlist.map((id, idx) => {
        const isDragging = dragIdx === idx;
        const dropClass = dragIdx !== null && overIdx === idx && dragIdx !== idx ? (overIdx < dragIdx ? ' drop-above' : ' drop-below') : '';
        return (
          <div
            key={id}
            ref={(el) => {
              rowRefs.current[idx] = el;
            }}
            class={`wl-wrap${isDragging ? ' dragging' : ''}${dropClass}`}
            onPointerDown={(e) => startLongPress(idx, e)}
          >
            <WatchRow
              id={id}
              current={active.symbolId === id}
              onPick={() => {
                if (suppressClick.current) return;
                setPanelSymbol(active.id, id);
                if (typeof window !== 'undefined' && window.innerWidth <= 820) openChart();
              }}
            />
            <button class="x" aria-label={`Remove ${id}`} onClick={() => toggleWatch(id)}>
              <X size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------------ alerts

function describe(a: Alert): string {
  const t = a.symbolId.split(':')[1] ?? a.symbolId;
  const c = a.cond;
  if (c.type === 'price') return `${t} ${c.dir === 'any' ? 'crosses' : c.dir === 'up' ? 'crosses above' : 'crosses below'} ${c.level}`;
  if (c.type === 'line') return `${t} crosses a trendline`;
  const def = getBuiltin(c.defId);
  return `${t} ${a.interval ?? ''}: ${def?.shortName ?? c.defId} ${c.op.replace('_', ' ')} ${c.level}`;
}

function AlertsPanel() {
  const list = alertList.value;
  const fired = firedLog.value;
  const ws = workspace.value;
  const active = ws.panels.find((p) => p.id === ws.active) ?? ws.panels[0];
  return (
    <div>
      <div class="note-box">
        <Info size={14} />
        <span>
          Alerts are checked <b>by this browser tab</b>. If you close the tab or your computer sleeps, they do not fire.
        </span>
      </div>
      <div style="display:flex;align-items:center;padding:4px 12px 8px;gap:8px">
        <span class="menu-title" style="padding:0;flex:1">
          Alerts ({list.length})
        </span>
        <button
          class="btn primary"
          style="height:28px"
          onClick={() => {
            alertDraft.value = { symbolId: active.symbolId };
            dialog.value = 'alert';
          }}
        >
          <Plus size={14} /> New
        </button>
      </div>
      {list.length === 0 ? <div class="empty">No alerts yet. Create one here or right-click… use the 🔔 button on a chart.</div> : null}
      {list.map((a) => (
        <div key={a.id} class="alert-row">
          <div style="flex:1;min-width:0">
            <div class="t">{describe(a)}</div>
            <div class="d muted" style="font-size:11px">
              {a.status === 'triggered' ? 'Triggered' : a.status === 'paused' ? 'Paused' : 'Active'} · {a.trigger === 'once' ? 'once' : 'every time'}
              {a.triggerCount ? ` · fired ${a.triggerCount}×` : ''}
              {a.note ? ` · ${a.note}` : ''}
            </div>
          </div>
          <button class="ibtn" aria-label={a.status === 'active' ? 'Pause' : 'Activate'} title={a.status === 'active' ? 'Pause' : 'Activate'} onClick={() => engine.setStatus(a.id, a.status === 'active' ? 'paused' : 'active')}>
            {a.status === 'active' ? <Pause size={15} /> : <Play size={15} />}
          </button>
          <button class="ibtn" aria-label="Delete alert" onClick={() => engine.remove(a.id)}>
            <Trash2 size={15} />
          </button>
        </div>
      ))}
      {fired.length > 0 ? (
        <>
          <div class="menu-title" style="padding:14px 12px 4px">
            Recently fired
          </div>
          {fired.slice(0, 10).map((f, i) => (
            <div key={i} class="alert-row" style="opacity:.85">
              <BellOff size={14} />
              <div style="flex:1;min-width:0">
                <div class="t" style="font-size:12px">
                  {f.alert.symbolId.split(':')[1]} · {f.detail}
                </div>
                <div class="muted" style="font-size:11px">
                  {new Date(f.at).toLocaleTimeString()} @ {f.price}
                </div>
              </div>
            </div>
          ))}
        </>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------ settings

const TZS: [string, string][] = [
  ['local', 'Browser time zone'],
  ['Asia/Kolkata', 'India (IST)'],
  ['UTC', 'UTC'],
  ['Asia/Dubai', 'Dubai'],
  ['Asia/Singapore', 'Singapore'],
  ['Europe/London', 'London'],
  ['America/New_York', 'New York'],
];

function SettingsPanel() {
  const ws = workspace.value;
  const india = useProviderStatus(data.india);
  const toggle = (k: keyof SyncState) => patchWorkspace({ sync: { ...ws.sync, [k]: !ws.sync[k] } });
  return (
    <div style="padding:12px;display:flex;flex-direction:column;gap:16px">
      <div class="field">
        <label>Theme</label>
        <div class="seg">
          <button class={ws.theme === 'dark' ? 'on' : ''} onClick={() => patchWorkspace({ theme: 'dark' })}>
            <Moon size={13} /> Dark
          </button>
          <button class={ws.theme === 'light' ? 'on' : ''} onClick={() => patchWorkspace({ theme: 'light' })}>
            <Sun size={13} /> Light
          </button>
        </div>
      </div>
      <div class="field">
        <label>Font style</label>
        <select class="select" value={ws.font} onChange={(e) => patchWorkspace({ font: (e.currentTarget as HTMLSelectElement).value as FontId })}>
          {FONT_OPTIONS.map((f) => (
            <option key={f.id} value={f.id}>
              {f.label}
            </option>
          ))}
        </select>
        <div class="num" style="display:flex;justify-content:space-between;padding:6px 10px;border-radius:7px;background:var(--panel-2);border:1px solid var(--border);font-size:13px;font-weight:700">
          <span>BTCUSDT</span>
          <span>60,104.57 <span class="up">+1.96%</span></span>
        </div>
      </div>
      <div class="field">
        <label>Time zone (intraday axis)</label>
        <select class="select" value={ws.tz} onChange={(e) => patchWorkspace({ tz: (e.currentTarget as HTMLSelectElement).value })}>
          {TZS.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
        <span class="muted" style="font-size:11px">
          Daily and weekly bars always use the exchange's own time zone.
        </span>
      </div>
      <div class="field">
        <label>Multi-chart sync</label>
        {(
          [
            ['crosshair', 'Crosshair'],
            ['time', 'Scroll & zoom (time)'],
            ['symbol', 'Symbol'],
            ['interval', 'Interval'],
          ] as [keyof SyncState, string][]
        ).map(([k, l]) => (
          <label key={k} class="check">
            <input type="checkbox" checked={ws.sync[k]} onChange={() => toggle(k)} />
            {l}
          </label>
        ))}
      </div>
      <div class="field">
        <label>Indian market feed</label>
        <div style="display:flex;align-items:center;gap:8px">
          <FeedBadge status={india} />
          <button class="btn" onClick={() => (dialog.value = 'connect')}>
            Connect broker
          </button>
        </div>
        <span class="muted" style="font-size:11px">
          Live NSE/BSE prices come from your own broker account (Upstox, Kotak Neo, Groww, Angel One) through the feed hub. Your details are saved on this device only. Nothing is shown as live unless it really is.
        </span>
      </div>
      <div class="field">
        <label>Install mobile / desktop app</label>
        {installPrompt.value ? (
          <button class="btn primary" onClick={() => void triggerInstall()}>
            <Download size={14} /> Install PbChart app
          </button>
        ) : typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)').matches ? (
          <span class="muted" style="font-size:12px">
            Installed — running as standalone app.
          </span>
        ) : (
          <span class="muted" style="font-size:11px">
            On Android Chrome: tap browser menu (⋮) → <b>Install app</b>. On iPhone Safari: tap <b>Share</b> → <b>Add to Home Screen</b>.
          </span>
        )}
      </div>
      <div class="field">
        <label>About</label>
        <button class="btn" onClick={() => (dialog.value = 'about')}>
          <Info size={14} /> Data sources, limits & credits
        </button>
      </div>
      <div class="field">
        <label>Workspace</label>
        <button
          class="btn danger"
          onClick={() => {
            if (window.confirm('Reset layout, panels and watchlist? Drawings and alerts are kept.')) mutate(() => defaultWorkspace());
          }}
        >
          Reset layout & watchlist
        </button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ container

export function Sidebar() {
  const tab = sideTab.value;
  const ws = workspace.value;
  void updatePanel;
  void ws;
  void List;
  void Settings;
  void Bell;
  return (
    <aside class={`side${tab ? '' : ' closed'}${tab === 'oi' ? ' oi-wide' : ''}`} aria-label="Side panel">
      {tab === 'oi' || tab === 'alerts' || tab === 'settings' ? (
        <div style="display:flex;align-items:center;padding:8px 10px 8px 12px;border-bottom:1px solid var(--border);gap:8px">
          <span class="menu-title" style="padding:0;flex:1">
            {tab === 'oi' ? 'Open Interest' : tab === 'alerts' ? 'Alerts' : 'Settings'}
          </span>
          <button class="ibtn" aria-label="Close panel" title="Close panel" onClick={() => (typeof window !== 'undefined' && window.innerWidth <= 820 ? goWatchlist() : (sideTab.value = null))}>
            <X size={15} />
          </button>
        </div>
      ) : null}
      <div class="side-body">
        <div style={tab === 'watch' ? 'display:contents' : 'display:none'}>
          <Watchlist />
        </div>
        {tab === 'oi' ? <OpenInterestPanel /> : tab === 'alerts' ? <AlertsPanel /> : tab === 'settings' ? <SettingsPanel /> : null}
      </div>
      <span style="display:none">
        <Eye size={1} />
      </span>
    </aside>
  );
}
