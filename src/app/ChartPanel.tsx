// One chart panel: header (symbol, intervals, chart type, tools), the chart itself, legend, replay bar,
// status overlays and the feed badge. All chart logic lives in ChartController.

import { useEffect, useRef, useState } from 'preact/hooks';
import { Activity, ArrowLeft, BarChart3, Bell, Camera, ChevronDown, ChevronLeft, ChevronRight, Crosshair, Eye, EyeOff, Maximize, Minus, Pause, Play, Plus, Rewind, RotateCcw, SkipForward, SlidersHorizontal, StepForward, Settings, Settings2, Square, Trash2, X, Lock } from 'lucide-preact';
import { ChartController } from '../chart/controller';
import { formatPrice } from '../chart/format';
import { getCustomInfo, getIndicatorDef } from '../indicators/registry';
import { REPLAY_SPEEDS } from '../engine/replay';
import { INTERVALS, type Interval, type SymbolInfo } from '../types';
import type { FlowInfo } from '../chart/orderflow/flow';
import { CHART_TYPES, FP_MULTS, mutate, setActive, updatePanel, workspace, type ChartType, type PanelState, type ScaleMode } from '../state/workspace';
import { alertList, engine } from './alertsRuntime';
import { alertDraft, controllers, data, dialog, goWatchlist, openIndicatorSettings, openSearch, openSideTab, setPanelInterval, sideTab, syncCrosshair, syncRange, toast, useProviderStatus, useSymbol } from './store';
import { FeedBadge, MenuItem, PbLogo, Popover, usePopover } from './ui';
import { BRAND } from '../brand';
import { activeTool, DrawingLayer, drawingsTick, managers } from './drawingsHook';

const QUICK: Interval[] = ['1m', '5m', '15m', '1h', '4h', '1d', '1w'];
/** one honest line about what the order-flow layers are showing (or why they show nothing) */
function describeFlow(panel: PanelState, sym: SymbolInfo | null | undefined, info: FlowInfo | null): { text: string; warn: boolean } | null {
  if (!sym) return null;
  if (panel.chartType === 'footprint') {
    if (!sym.hasTrades && !sym.tradesApprox) return { text: 'FOOTPRINT needs trades — none available for this symbol, showing candles', warn: true };
    const approx = !sym.hasTrades && sym.tradesApprox === true;
    if (!info || !info.trades || info.tradeCount === 0) return { text: 'FOOTPRINT builds from live trades received while this chart is open — waiting for trades…', warn: false };
    const since = new Date(info.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return { text: `FOOTPRINT · ${approx ? 'ESTIMATED from quote updates (tick rule), not real trades' : 'live trades'} · since ${since} · ${info.tradeCount.toLocaleString('en-US')} trades`, warn: approx };
  }
  if (panel.heatmap && sym.hasDepth) {
    if (!info || !info.depth || info.depthCount === 0) return { text: 'HEATMAP builds from live order-book depth received while this chart is open — waiting…', warn: false };
    return { text: 'HEATMAP · live order-book depth since this chart was opened', warn: false };
  }
  return null;
}

const TYPE_LABEL: Record<ChartType, string> = { candles: 'Candles', hollow: 'Hollow candles', heikin: 'Heikin Ashi', bars: 'OHLC bars', line: 'Line', area: 'Area', baseline: 'Baseline', footprint: 'Footprint' };

export function ChartPanel({ panel, single }: { panel: PanelState; single: boolean }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [ctrl, setCtrl] = useState<ChartController | null>(null);
  const sym = useSymbol(panel.symbolId);
  const ws = workspace.value;
  const active = ws.active === panel.id;
  const provider = sym ? data.registry.provider(sym.provider) : undefined;
  const status = useProviderStatus(provider);
  const typeMenu = usePopover();
  const moreMenu = usePopover();
  const ivMenu = usePopover();
  const [ctxMenu, setCtxMenu] = useState<{ rect: DOMRect; price: number | null; time: number | null } | null>(null);
  const [alertHover, setAlertHover] = useState(false);
  const [navHover, setNavHover] = useState(false);
  const lpTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lpStart = useRef<{ x: number; y: number } | null>(null);
  const alertDragging = useRef(false);
  void drawingsTick.value;
  const cs = ws.chartSettings;

  // ---- create / destroy the controller with the panel
  useEffect(() => {
    const c = new ChartController(hostRef.current!, {
      hub: data.hub,
      getTz: () => workspace.peek().tz,
      onCrosshair: (t) => syncCrosshair(panel.id, t),
      onVisibleRange: (a, b) => syncRange(panel.id, a, b),
      onFocus: () => setActive(panel.id),
    });
    controllers.set(panel.id, c);
    setCtrl(c);
    return () => {
      controllers.delete(panel.id);
      c.destroy();
      setCtrl(null);
    };
  }, [panel.id]);

  // ---- push state into the controller
  useEffect(() => {
    if (ctrl) ctrl.setChartType(panel.chartType);
  }, [ctrl, panel.chartType]);
  useEffect(() => {
    if (ctrl) ctrl.setScale(panel.scale);
  }, [ctrl, panel.scale]);
  useEffect(() => {
    if (ctrl) ctrl.setShowVolume(panel.showVolume);
  }, [ctrl, panel.showVolume]);
  useEffect(() => {
    if (ctrl) ctrl.setOrderFlow({ volumeProfile: panel.volumeProfile, heatmap: panel.heatmap, fpMult: panel.fpMult });
  }, [ctrl, panel.volumeProfile, panel.heatmap, panel.fpMult]);
  useEffect(() => {
    if (ctrl && sym) ctrl.setSymbol(sym, panel.interval);
  }, [ctrl, sym, panel.interval]);
  useEffect(() => {
    if (ctrl) ctrl.setIndicators(panel.indicators);
  }, [ctrl, panel.indicators]);
  useEffect(() => {
    if (ctrl) ctrl.refreshTimeAxis();
  }, [ctrl, ws.tz]);
  useEffect(() => {
    if (ctrl) ctrl.setChartSettings(ws.chartSettings);
  }, [ctrl, ws.chartSettings]);

  // ---- alert price lines on the chart
  const alerts = alertList.value;
  useEffect(() => {
    if (!ctrl || !sym) return;
    if (!ws.chartSettings.showAlertLines) {
      ctrl.setPriceLines([]);
      return;
    }
    const lines = alerts
      .filter((a) => a.symbolId === sym.id && a.status === 'active' && a.cond.type === 'price')
      .map((a) => ({ id: a.id, price: (a.cond as { level: number }).level, color: '#f5b942', title: a.note ? `🔔 ${a.note}` : '🔔' }));
    ctrl.setPriceLines(lines);
  }, [ctrl, sym, alerts, ws.chartSettings.showAlertLines]);

  const legend = ctrl?.legend.value;
  const loading = ctrl?.loading.value ?? true;
  const error = ctrl?.error.value ?? null;
  const integrity = ctrl?.integrity.value ?? null;
  const rp = ctrl?.replayInfo.value;

  const flowNote = describeFlow(panel, sym, ctrl?.flowInfo.value ?? null);

  const needsIndiaLogin = sym?.provider === 'india' && status?.state === 'login';
  const unknownSymbol = sym === null;

  const toggleInd = (uid: string) => updatePanel(panel.id, { indicators: panel.indicators.map((i) => (i.uid === uid ? { ...i, visible: !i.visible } : i)) });
  const removeInd = (uid: string) => updatePanel(panel.id, { indicators: panel.indicators.filter((i) => i.uid !== uid) });

  const screenshot = () => {
    if (!ctrl) return;
    ctrl.screenshot().toBlob((b) => {
      if (!b) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(b);
      a.download = `${sym?.ticker ?? 'chart'}-${panel.interval}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    });
  };

  const addAlert = (atPrice?: number | null) => {
    if (!sym) return;
    const level = atPrice ?? ctrl?.candles().at(-1)?.c;
    alertDraft.value = { symbolId: sym.id, level };
    dialog.value = 'alert';
  };

  const openCtxAt = (clientX: number, clientY: number) => {
    const box = hostRef.current?.getBoundingClientRect();
    const x = box ? clientX - box.left : 0;
    const y = box ? clientY - box.top : 0;
    const price = ctrl?.priceAtY(y) ?? ctrl?.candles().at(-1)?.c ?? null;
    const time = ctrl?.timeAtX(x) ?? null;
    const rect = { left: clientX, right: clientX, top: clientY, bottom: clientY, width: 0, height: 0, x: clientX, y: clientY, toJSON: () => ({}) } as DOMRect;
    setActive(panel.id);
    setCtxMenu({ rect, price, time });
  };

  const cancelLongPress = () => {
    if (lpTimer.current) {
      clearTimeout(lpTimer.current);
      lpTimer.current = null;
    }
    lpStart.current = null;
  };

  const hitAlertAtY = (localY: number, isTouch: boolean) => {
    if (!ctrl || !sym || !cs.showAlertLines || activeTool.value !== 'cursor') return null;
    const tol = isTouch ? 16 : 9;
    let best: { id: string; level: number; dir: 'up' | 'down' | 'any' } | null = null;
    let bestDist = Infinity;
    for (const a of alerts) {
      if (a.symbolId !== sym.id || a.status !== 'active' || a.cond.type !== 'price') continue;
      const y = ctrl.priceToY(a.cond.level);
      if (y === null) continue;
      const dist = Math.abs(y - localY);
      if (dist <= tol && dist < bestDist) {
        bestDist = dist;
        best = { id: a.id, level: a.cond.level, dir: a.cond.dir };
      }
    }
    return best;
  };

  const startAlertDrag = (e: PointerEvent) => {
    if (e.button !== 0 || !hostRef.current || !ctrl || !sym) return false;
    const box = hostRef.current.getBoundingClientRect();
    const hit = hitAlertAtY(e.clientY - box.top, e.pointerType === 'touch');
    if (!hit) return false;
    e.stopPropagation();
    e.preventDefault();
    cancelLongPress();
    alertDragging.current = true;
    const prec = cs.precision === 'default' ? sym.precision : cs.precision;
    let latest = hit.level;

    const onMove = (ev: PointerEvent) => {
      ev.preventDefault();
      if (!hostRef.current) return;
      const y = ev.clientY - hostRef.current.getBoundingClientRect().top;
      const p = ctrl.priceAtY(y);
      if (p !== null && p > 0) {
        latest = Number(p.toFixed(prec));
        ctrl.updatePriceLine(hit.id, latest);
      }
    };

    const finish = (commit: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      alertDragging.current = false;
      if (commit && latest !== hit.level) {
        engine.update(hit.id, { cond: { type: 'price', level: latest, dir: hit.dir } });
        toast('Alert moved', `${sym.ticker} → ${formatPrice(latest, prec)}`);
      } else if (!commit) {
        ctrl.updatePriceLine(hit.id, hit.level);
      }
    };

    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    return true;
  };

  const mgr = managers.get(panel.id);
  const drawingCount = mgr?.getDrawings().length ?? 0;
  const priceText = ctxMenu?.price !== null && ctxMenu?.price !== undefined ? formatPrice(ctxMenu.price, cs.precision === 'default' ? (sym?.precision ?? 2) : cs.precision) : '';

  const ivLabel = (iv: Interval) => iv.replace('m', 'm').replace('1w', '1W').replace('1d', '1D');

  return (
    <section class={`panel${active ? ' active' : ''}`} onPointerDown={() => !active && setActive(panel.id)} data-panel={panel.id}>
      <div class="panel-head">
        <button class="ibtn mobile-back" onClick={() => goWatchlist()} aria-label="Back to watchlist" title="Back to watchlist">
          <ArrowLeft size={16} />
        </button>
        <button class="symbtn" onClick={() => openSearch({ kind: 'panel', panelId: panel.id })} title="Change symbol (Ctrl/⌘ K)">
          <span>{sym?.ticker ?? panel.symbolId.split(':')[1]}</span>
          <span class="ex">{sym?.exchange ?? panel.symbolId.split(':')[0]}</span>
        </button>
        <span class="sep" />
        <div class="interval-row">
          {QUICK.map((iv) => (
            <button key={iv} class={`pill${panel.interval === iv ? ' on' : ''}`} data-lo={iv === '1m' || iv === '4h' || iv === '1w' ? '1' : undefined} onClick={() => setPanelInterval(panel.id, iv)}>
              {ivLabel(iv)}
            </button>
          ))}
          <button class={`pill${!QUICK.includes(panel.interval) ? ' on' : ''}`} onClick={ivMenu.toggle} aria-label="More intervals">
            {!QUICK.includes(panel.interval) ? ivLabel(panel.interval) : ''}
            <ChevronDown size={14} />
          </button>
          <Popover rect={ivMenu.rect} onClose={ivMenu.close}>
            {INTERVALS.map((iv) => (
              <MenuItem key={iv} on={panel.interval === iv} onClick={() => (setPanelInterval(panel.id, iv), ivMenu.close())}>
                {ivLabel(iv)}
              </MenuItem>
            ))}
          </Popover>
        </div>
        <span class="sep" />
        <button class="pill" onClick={typeMenu.toggle} title="Chart type">
          <BarChart3 size={16} />
          <span class="hide-sm">{TYPE_LABEL[panel.chartType]}</span>
          <ChevronDown size={14} />
        </button>
        <Popover rect={typeMenu.rect} onClose={typeMenu.close}>
          {CHART_TYPES.map((t) => (
            <MenuItem key={t} on={panel.chartType === t} onClick={() => (updatePanel(panel.id, { chartType: t }), typeMenu.close())}>
              {TYPE_LABEL[t]}
            </MenuItem>
          ))}
        </Popover>
        <button class="pill" onClick={() => (setActive(panel.id), (dialog.value = 'indicators'))} title="Indicators">
          <span style="font-weight:700;font-size:14px;line-height:1">ƒx</span>
          <span class="hide-sm">Indicators</span>
        </button>
        <button class="pill" onClick={() => (rp?.active ? ctrl?.stopReplay() : ctrl?.beginReplayPick())} title="Bar replay">
          <Rewind size={16} />
          <span class="hide-sm">Replay</span>
        </button>
        <button class="pill" onClick={() => addAlert()} title="Create alert">
          <Bell size={16} />
          <span class="hide-sm">Alert</span>
        </button>
        {sym?.provider === 'india' && sym.exchange !== 'GIFT' ? (
          <button
            class={`pill${sideTab.value === 'oi' ? ' on' : ''}`}
            onClick={() => openSideTab('oi')}
            title="Open Interest (OI & OI Change)">
            <Activity size={16} />
            <span class="hide-sm">OI</span>
          </button>
        ) : null}
        <span class="spacer" />
        {cs.showSessionBadge ? <FeedBadge status={status} onClick={needsIndiaLogin || sym?.provider === 'india' ? () => (dialog.value = 'connect') : undefined} /> : null}
        <button class="ibtn" onClick={moreMenu.toggle} aria-label="Chart settings">
          <Settings2 size={17} />
        </button>
        <Popover rect={moreMenu.rect} onClose={moreMenu.close} align="right">
          <div class="menu-title">Price scale</div>
          {(['normal', 'log', 'percent'] as ScaleMode[]).map((m) => (
            <MenuItem key={m} on={panel.scale === m} onClick={() => (updatePanel(panel.id, { scale: m }), moreMenu.close())}>
              {m === 'normal' ? 'Regular' : m === 'log' ? 'Logarithmic' : 'Percentage'}
            </MenuItem>
          ))}
          <div class="menu-title">View</div>
          <MenuItem on={panel.showVolume} onClick={() => updatePanel(panel.id, { showVolume: !panel.showVolume })}>
            Volume
          </MenuItem>
          <MenuItem on={panel.volumeProfile} onClick={() => updatePanel(panel.id, { volumeProfile: !panel.volumeProfile })}>
            Volume profile (visible range)
          </MenuItem>
          {sym?.hasDepth ? (
            <MenuItem on={panel.heatmap} onClick={() => updatePanel(panel.id, { heatmap: !panel.heatmap })}>
              Depth heatmap
            </MenuItem>
          ) : null}
          {panel.chartType === 'footprint' ? (
            <>
              <div class="menu-title">Footprint rows</div>
              {FP_MULTS.map((m) => (
                <MenuItem key={m} on={panel.fpMult === m} onClick={() => updatePanel(panel.id, { fpMult: m })}>
                  {m === 1 ? 'Auto' : m < 1 ? 'Finer (½)' : `Coarser (×${m})`}
                </MenuItem>
              ))}
            </>
          ) : null}
          <MenuItem onClick={() => (ctrl?.fit(), moreMenu.close())}>Fit all data</MenuItem>
          <MenuItem onClick={() => (ctrl?.scrollToLatest(), moreMenu.close())} k="Alt+R">
            Jump to latest
          </MenuItem>
          <MenuItem icon={<Camera size={15} />} onClick={() => (screenshot(), moreMenu.close())}>
            Save screenshot
          </MenuItem>
          <MenuItem icon={<SlidersHorizontal size={15} />} onClick={() => (moreMenu.close(), setActive(panel.id), (dialog.value = 'chartSettings'))}>
            Chart settings…
          </MenuItem>
        </Popover>
      </div>

      <div
        class="panel-body"
        style={alertHover ? 'cursor:ns-resize' : undefined}
        onContextMenu={(e) => {
          e.preventDefault();
          cancelLongPress();
          openCtxAt(e.clientX, e.clientY);
        }}
        onPointerDownCapture={(e) => {
          void startAlertDrag(e);
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 || alertDragging.current) return;
          cancelLongPress();
          const cx = e.clientX;
          const cy = e.clientY;
          lpStart.current = { x: cx, y: cy };
          lpTimer.current = setTimeout(() => {
            lpTimer.current = null;
            lpStart.current = null;
            openCtxAt(cx, cy);
          }, 480);
        }}
        onPointerMove={(e) => {
          if (!alertDragging.current && hostRef.current) {
            const box = hostRef.current.getBoundingClientRect();
            const x = e.clientX - box.left;
            const y = e.clientY - box.top;
            const hover = !!hitAlertAtY(y, false);
            if (hover !== alertHover) setAlertHover(hover);
            const inNavZone = y >= box.height - 130 && Math.abs(x - box.width / 2) <= 220;
            if (inNavZone !== navHover) setNavHover(inNavZone);
          }
          if (!lpStart.current) return;
          if (Math.hypot(e.clientX - lpStart.current.x, e.clientY - lpStart.current.y) > 8) cancelLongPress();
        }}
        onPointerLeave={() => {
          if (alertHover) setAlertHover(false);
          if (navHover) setNavHover(false);
        }}
        onPointerUp={cancelLongPress}
        onPointerCancel={cancelLongPress}
      >
        <div class="chart-host" ref={hostRef} />
        <div class="pb-brand" aria-hidden="true">
          <PbLogo size={16} />
          <span>{BRAND.name}</span>
        </div>
        {cs.watermark ? <div class="watermark">{sym?.ticker ?? panel.symbolId.split(':')[1]}</div> : null}
        {ctrl ? (
          <div
            class={`chart-nav${navHover ? ' show' : ''}`}
            onPointerDownCapture={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.stopPropagation()}
          >
            <button class="ibtn" aria-label="Zoom out" title="Zoom out" onClick={() => ctrl.zoom(1.33)}>
              <Minus size={15} />
            </button>
            <button class="ibtn" aria-label="Zoom in" title="Zoom in" onClick={() => ctrl.zoom(0.75)}>
              <Plus size={15} />
            </button>
            <button class="ibtn" aria-label="Scroll left" title="Scroll left" onClick={() => ctrl.panBars(-0.25)}>
              <ChevronLeft size={15} />
            </button>
            <button class="ibtn" aria-label="Scroll right" title="Scroll right" onClick={() => ctrl.panBars(0.25)}>
              <ChevronRight size={15} />
            </button>
            <button class="ibtn" aria-label="Reset chart view" title="Reset chart view" onClick={() => ctrl.resetView()}>
              <RotateCcw size={14} />
            </button>
          </div>
        ) : null}
        {ctrl ? <DrawingLayer ctrl={ctrl} panelId={panel.id} symbolId={panel.symbolId} /> : null}

        <Popover rect={ctxMenu?.rect ?? null} onClose={() => setCtxMenu(null)}>
          <MenuItem
            icon={<Bell size={15} />}
            onClick={() => {
              const p = ctxMenu?.price ?? null;
              setCtxMenu(null);
              addAlert(p);
            }}
          >
            {priceText ? `Add alert at ${priceText}` : 'Add alert'}
          </MenuItem>
          <MenuItem
            icon={<Minus size={15} />}
            onClick={() => {
              const p = ctxMenu?.price;
              const t = ctxMenu?.time ?? undefined;
              setCtxMenu(null);
              if (p !== null && p !== undefined) {
                managers.get(panel.id)?.addHorizontalLine(p, t);
              }
            }}
          >
            {priceText ? `Add horizontal line at ${priceText}` : 'Add horizontal line'}
          </MenuItem>
          {drawingCount > 0 ? (
            <MenuItem
              icon={<Trash2 size={15} />}
              onClick={() => {
                setCtxMenu(null);
                managers.get(panel.id)?.clear();
              }}
            >
              Remove drawings ({drawingCount})
            </MenuItem>
          ) : null}
          {panel.indicators.length > 0 ? (
            <MenuItem
              icon={<Trash2 size={15} />}
              onClick={() => {
                setCtxMenu(null);
                updatePanel(panel.id, { indicators: [] });
              }}
            >
              Remove indicators ({panel.indicators.length})
            </MenuItem>
          ) : null}
          <MenuItem
            icon={<SlidersHorizontal size={15} />}
            onClick={() => {
              setCtxMenu(null);
              setActive(panel.id);
              dialog.value = 'chartSettings';
            }}
          >
            Settings…
          </MenuItem>
        </Popover>

        <div class="legend">
          <div class="row">
            {cs.showTitle ? <span class="nm">{sym?.name ?? panel.symbolId}</span> : null}
            {cs.showOhlc ? (
              <>
                <span class="kv ohl">
                  O<b class={`num ${legend?.up ? 'up' : 'down'}`}>{legend?.o}</b>
                </span>
                <span class="kv ohl">
                  H<b class={`num ${legend?.up ? 'up' : 'down'}`}>{legend?.h}</b>
                </span>
                <span class="kv ohl">
                  L<b class={`num ${legend?.up ? 'up' : 'down'}`}>{legend?.l}</b>
                </span>
                <span class="kv">
                  C<b class={`num ${legend?.up ? 'up' : 'down'}`}>{legend?.c}</b>
                </span>
              </>
            ) : null}
            {cs.showChange ? (
              <span class={`num ${legend?.up ? 'up' : 'down'}`}>
                {legend?.chg} {legend?.chgPct}
              </span>
            ) : null}
            {cs.showVolLegend ? (
              <span class="kv">
                Vol<b class="num">{legend?.v}</b>
              </span>
            ) : null}
          </div>
          {legend?.indicators.map((ind) => (
            <div key={ind.uid} class={`row ind${ind.visible ? '' : ' off'}`} onDblClick={() => openIndicatorSettings(panel.id, ind.uid)}>
              {cs.showIndTitles ? <span>{ind.name}</span> : null}
              {cs.showIndValues
                ? ind.values.map((v) => (
                    <span key={v.title} class="num" style={{ color: v.color }}>
                      {v.value}
                    </span>
                  ))
                : null}
              <button class="x" onClick={() => openIndicatorSettings(panel.id, ind.uid)} aria-label="Indicator settings" title="Settings">
                <Settings size={12} />
              </button>
              <button class="x" onClick={() => toggleInd(ind.uid)} aria-label="Toggle visibility" title={ind.visible ? 'Hide' : 'Show'}>
                {ind.visible ? <Eye size={12} /> : <EyeOff size={12} />}
              </button>
              <button class="x" onClick={() => removeInd(ind.uid)} aria-label="Remove indicator" title="Remove">
                <X size={12} />
              </button>
            </div>
          ))}
          {panel.indicators
            .filter((i) => !i.visible && !legend?.indicators.some((l) => l.uid === i.uid))
            .map((i) => (
              <div key={i.uid} class="row ind off" onDblClick={() => openIndicatorSettings(panel.id, i.uid)}>
                <span>{getIndicatorDef(i.defId)?.shortName ?? getCustomInfo(i.defId)?.name ?? i.defId}</span>
                <button class="x" onClick={() => openIndicatorSettings(panel.id, i.uid)} aria-label="Indicator settings" title="Settings">
                  <Settings size={12} />
                </button>
                <button class="x" onClick={() => toggleInd(i.uid)} aria-label="Show" title="Show">
                  <EyeOff size={12} />
                </button>
                <button class="x" onClick={() => removeInd(i.uid)} aria-label="Remove" title="Remove">
                  <X size={12} />
                </button>
              </div>
            ))}
        </div>

        {integrity ? <div class="warn-banner">⚠ {integrity}</div> : null}
        {status?.state === 'simulated' ? <div class="sim-tag">SIMULATED DATA — NOT REAL PRICES</div> : null}
        {flowNote ? <div class={`flow-tag${flowNote.warn ? ' warn' : ''}`}>{flowNote.text}</div> : null}

        {rp?.picking ? (
          <div class="replay">
            <span style="padding:0 8px">Click a bar to start replay</span>
            <button class="btn" onClick={() => ctrl?.startReplayFromRecent()}>
              From recent
            </button>
            <button class="ibtn" onClick={() => ctrl?.cancelReplayPick()} aria-label="Cancel">
              <X size={16} />
            </button>
          </div>
        ) : null}
        {rp?.active && ctrl ? (
          <div class="replay">
            <button class="ibtn" onClick={() => ctrl.replay.back()} aria-label="Step back" title="Step back">
              <SkipForward size={16} style="transform:scaleX(-1)" />
            </button>
            <button class="ibtn on" onClick={() => ctrl.replay.toggle()} aria-label={rp.playing ? 'Pause' : 'Play'}>
              {rp.playing ? <Pause size={16} /> : <Play size={16} />}
            </button>
            <button class="ibtn" onClick={() => ctrl.replay.stepBar()} aria-label="Next bar" title="Next bar">
              <StepForward size={16} />
            </button>
            <button class="ibtn" onClick={() => ctrl.replay.stepSub()} aria-label="Next tick" title="Next sub-step">
              <Crosshair size={15} />
            </button>
            <select class="select" value={rp.speed} onChange={(e) => ctrl.replay.setSpeed(Number((e.currentTarget as HTMLSelectElement).value))} aria-label="Replay speed">
              {REPLAY_SPEEDS.map((s) => (
                <option key={s} value={s}>
                  {s}×
                </option>
              ))}
            </select>
            <span class="muted num" style="padding:0 8px">
              {rp.index + 1}/{rp.total}
            </span>
            <button class="ibtn" onClick={() => ctrl.stopReplay()} aria-label="Exit replay" title="Exit replay">
              <Square size={14} />
            </button>
          </div>
        ) : null}

        {unknownSymbol ? (
          <div class="overlay-msg">
            <div class="card">
              <h3>Symbol not found</h3>
              <p>"{panel.symbolId}" isn't available. Pick another symbol.</p>
              <button class="btn primary" onClick={() => openSearch({ kind: 'panel', panelId: panel.id })}>
                Search symbols
              </button>
            </div>
          </div>
        ) : needsIndiaLogin ? (
          <div class="overlay-msg">
            <div class="card">
              <Lock size={22} />
              <h3>Connect a broker for live Indian data</h3>
              <p>Live NSE/BSE prices come through your own broker account — Upstox, Kotak Neo, Groww or Angel One. Fill in your details once and this device remembers them. Crypto and the simulated demo work without it.</p>
              <button class="btn primary" onClick={() => (dialog.value = 'connect')}>
                Connect a broker
              </button>
            </div>
          </div>
        ) : error ? (
          <div class="overlay-msg">
            <div class="card">
              <h3>Couldn't load data</h3>
              <p>{error}</p>
              <button class="btn primary" onClick={() => void ctrl?.retry()}>
                Retry
              </button>
            </div>
          </div>
        ) : loading ? (
          <div class="overlay-msg" style="background:transparent;backdrop-filter:none;pointer-events:none">
            <div class="spinner" />
          </div>
        ) : null}

        {single ? null : (
          <button class="ibtn max" aria-label="Maximize chart" title="Show only this chart" onClick={() => mutate((w) => ({ ...w, layout: '1', panels: [w.panels.find((p) => p.id === panel.id) ?? w.panels[0]], active: panel.id }))}>
            <Maximize size={14} />
          </button>
        )}
      </div>
    </section>
  );
}
