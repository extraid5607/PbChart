// Connects a DrawingManager to a chart panel: persistence per symbol, active-tool sync, the floating style bar
// for the selected drawing, the inline text editor, and "alert on this line".

import { signal } from '@preact/signals';
import { useEffect, useRef, useState } from 'preact/hooks';
import { Bell, Copy, Lock, Trash2, Unlock, Pencil } from 'lucide-preact';
import { formatCrosshairTime, formatPrice, resolveTz } from '../chart/format';
import type { ChartController } from '../chart/controller';
import { DrawingManager } from '../drawings/manager';
import { CHART_ICONS, PALETTE, TOOL_DEFS, validateDrawings, type Drawing, type LineStyleName, type ToolId } from '../drawings/model';
import { INTERVAL_SECONDS } from '../types';
import { workspace } from '../state/workspace';
import { engine, askNotificationPermission } from './alertsRuntime';
import { toast } from './store';

export const activeTool = signal<ToolId>('cursor');
export const stayInTool = signal(false);
export const drawingHint = signal<string | null>(null);
export const managers = new Map<string, DrawingManager>();
/** bumps whenever any manager's undo/redo/selection state changes, so toolbar buttons re-render */
export const drawingsTick = signal(0);

const KEY = (symbolId: string) => `zt.draw.v1.${symbolId}`;

export function loadDrawings(symbolId: string): Drawing[] {
  try {
    const raw = localStorage.getItem(KEY(symbolId));
    return raw ? validateDrawings(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

export function saveDrawings(symbolId: string, ds: Drawing[]): void {
  try {
    if (ds.length === 0) localStorage.removeItem(KEY(symbolId));
    else localStorage.setItem(KEY(symbolId), JSON.stringify(ds));
  } catch {
    /* storage unavailable or full */
  }
}

export function activeManager(): DrawingManager | undefined {
  return managers.get(workspace.peek().active);
}

function syncLineAlerts(symbolId: string, ds: Drawing[]): void {
  for (const a of engine.list()) {
    if (a.symbolId !== symbolId || a.cond.type !== 'line') continue;
    const cond = a.cond;
    const d = ds.find((x) => x.id === cond.drawingId);
    if (!d) engine.remove(a.id);
    else if (d.points.length >= 2) {
      const [p1, p2] = d.points;
      if (cond.t1 !== p1.t || cond.p1 !== p1.p || cond.t2 !== p2.t || cond.p2 !== p2.p) engine.update(a.id, { cond: { ...cond, t1: p1.t, p1: p1.p, t2: p2.t, p2: p2.p } });
    }
  }
}

export function DrawingLayer({ ctrl, panelId, symbolId }: { ctrl: ChartController; panelId: string; symbolId: string }) {
  const [mgr, setMgr] = useState<DrawingManager | null>(null);
  const [sel, setSel] = useState<Drawing | null>(null);
  const [editing, setEditing] = useState<{ id: string; x: number; y: number; value: string } | null>(null);
  const ws = workspace.value;
  const active = ws.active === panelId;
  const tool = activeTool.value;
  const stay = stayInTool.value;
  const symRef = useRef(symbolId);
  symRef.current = symbolId;

  useEffect(() => {
    const m = new DrawingManager({
      ctrl,
      fmtPrice: (p) => formatPrice(p, ctrl.symbol?.precision ?? 2),
      fmtTime: (t) => formatCrosshairTime(t, resolveTz(workspace.peek().tz, ctrl.symbol ?? { tz: 'UTC' }, ctrl.currentInterval), INTERVAL_SECONDS[ctrl.currentInterval] < 86400),
    });
    managers.set(panelId, m);
    setMgr(m);
    const offs = [
      m.on('change', () => {
        const ds = m.getDrawings();
        saveDrawings(symRef.current, ds);
        syncLineAlerts(symRef.current, ds);
        if (workspace.peek().syncDrawings) {
          for (const [pid, other] of managers) {
            if (pid === panelId) continue;
            const p = workspace.peek().panels.find((x) => x.id === pid);
            if (p && p.symbolId === symRef.current) other.load(ds);
          }
        }
      }),
      m.on('select', () => {
        setSel(m.getSelected());
        drawingsTick.value++;
      }),
      m.on('history', () => {
        drawingsTick.value++;
        setSel(m.getSelected());
      }),
      m.on('tool', (t) => {
        if (workspace.peek().active === panelId) activeTool.value = t as ToolId;
      }),
      m.on('hint', (h) => {
        if (workspace.peek().active === panelId) drawingHint.value = (h as string | null) ?? null;
      }),
      m.on('request-text', (id) => {
        const a = m.anchorOf(id as string);
        const d = m.getDrawings().find((x) => x.id === id);
        if (a && d) setEditing({ id: d.id, x: a.x, y: a.y, value: d.text ?? '' });
      }),
    ];
    return () => {
      for (const o of offs) o();
      managers.delete(panelId);
      m.destroy();
      setMgr(null);
    };
  }, [ctrl, panelId]);

  // load this symbol's drawings
  useEffect(() => {
    if (!mgr) return;
    mgr.load(loadDrawings(symbolId));
    setSel(null);
    setEditing(null);
  }, [mgr, symbolId]);

  useEffect(() => {
    if (!mgr) return;
    mgr.setMagnet(ws.magnet);
  }, [mgr, ws.magnet]);
  useEffect(() => {
    mgr?.setStayInTool(stay);
  }, [mgr, stay]);
  useEffect(() => {
    mgr?.setHidePositions(ws.hidePositions);
  }, [mgr, ws.hidePositions]);
  useEffect(() => {
    if (!mgr) return;
    mgr.setKeyboardActive(active);
    const want: ToolId = active ? tool : 'cursor';
    if (mgr.getTool() !== want) mgr.setTool(want);
  }, [mgr, active, tool]);

  if (!mgr) return null;

  const commitText = (v: string) => {
    if (editing) mgr.updateText(editing.id, v.trim());
    setEditing(null);
  };

  const createAlert = (d: Drawing) => {
    void askNotificationPermission();
    if (d.tool === 'hline') {
      engine.add({ symbolId, cond: { type: 'price', level: d.points[0].p, dir: 'any' }, trigger: 'once', sound: true, note: 'Horizontal line' });
    } else {
      const [p1, p2] = d.points;
      engine.add({ symbolId, cond: { type: 'line', drawingId: d.id, t1: p1.t, p1: p1.p, t2: p2.t, p2: p2.p, dir: 'any' }, trigger: 'once', sound: true, note: 'Trendline' });
    }
    toast('Alert created', 'It runs only while this tab is open.');
  };

  const canAlert = sel && (sel.tool === 'hline' || sel.tool === 'hray' || sel.tool === 'trendline' || sel.tool === 'ray' || sel.tool === 'infoline' || sel.tool === 'extline');
  const swatch = sel?.style.color;

  return (
    <div class="draw-ui">
      {active && sel ? (
        <div class="draw-bar" role="toolbar" aria-label="Drawing style">
          <div class="swatches">
            {PALETTE.map((c) => (
              <button key={c} class={`swatch${swatch === c ? ' on' : ''}`} style={{ background: c }} aria-label={`Colour ${c}`} onClick={() => mgr.updateSelectedStyle({ color: c })} />
            ))}
          </div>
          <span class="sep" />
          <select class="select" aria-label="Line width" value={sel.style.width} onChange={(e) => mgr.updateSelectedStyle({ width: Number((e.currentTarget as HTMLSelectElement).value) })}>
            {[1, 2, 3, 4].map((w) => (
              <option key={w} value={w}>
                {w}px
              </option>
            ))}
          </select>
          <select class="select" aria-label="Line style" value={sel.style.lineStyle} onChange={(e) => mgr.updateSelectedStyle({ lineStyle: (e.currentTarget as HTMLSelectElement).value as LineStyleName })}>
            <option value="solid">Solid</option>
            <option value="dashed">Dashed</option>
            <option value="dotted">Dotted</option>
          </select>
          {sel.tool === 'trendline' || sel.tool === 'channel' ? (
            <button class={`ibtn${sel.style.extendRight ? ' on' : ''}`} title="Extend right" aria-label="Extend right" onClick={() => mgr.updateSelectedStyle({ extendRight: !sel.style.extendRight })}>
              <span style="font-size:11px;font-weight:700">→</span>
            </button>
          ) : null}
          {sel.tool === 'text' || TOOL_DEFS[sel.tool].isText ? (
            <button class="ibtn" title="Edit text" aria-label="Edit text" onClick={() => setEditing({ id: sel.id, ...(mgr.anchorOf(sel.id) ?? { x: 40, y: 40 }), value: sel.text ?? '' })}>
              <Pencil size={15} />
            </button>
          ) : null}
          {sel.tool === 'icon' ? (
            <div style="display:flex;align-items:center;gap:2px;max-width:220px;overflow-x:auto;scrollbar-width:none">
              {CHART_ICONS.map((ic) => (
                <button key={ic} class={`ibtn${sel.text === ic ? ' on' : ''}`} style="width:26px;height:26px;font-size:15px" onClick={() => mgr.updateText(sel.id, ic)}>
                  {ic}
                </button>
              ))}
            </div>
          ) : null}
          <span class="sep" />
          {canAlert ? (
            <button class="ibtn" title="Create alert on this line" aria-label="Create alert" onClick={() => createAlert(sel)}>
              <Bell size={15} />
            </button>
          ) : null}
          <button class={`ibtn${sel.locked ? ' on' : ''}`} title={sel.locked ? 'Unlock' : 'Lock'} aria-label="Lock" onClick={() => mgr.setLocked(sel.id, !sel.locked)}>
            {sel.locked ? <Lock size={15} /> : <Unlock size={15} />}
          </button>
          <button class="ibtn" title="Duplicate (Ctrl/⌘ D)" aria-label="Duplicate" onClick={() => mgr.duplicateSelected()}>
            <Copy size={15} />
          </button>
          <button class="ibtn" title="Delete (Del)" aria-label="Delete" onClick={() => mgr.deleteSelected()} disabled={sel.locked}>
            <Trash2 size={15} />
          </button>
        </div>
      ) : null}
      {editing ? (
        <input
          class="input text-edit"
          style={{ left: `${Math.max(4, editing.x)}px`, top: `${Math.max(4, editing.y - 16)}px` }}
          value={editing.value}
          maxLength={200}
          placeholder="Type a note…"
          autoFocus
          ref={(el) => el?.focus()}
          onInput={(e) => setEditing({ ...editing, value: (e.currentTarget as HTMLInputElement).value })}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') commitText((e.currentTarget as HTMLInputElement).value);
            if (e.key === 'Escape') setEditing(null);
          }}
          onBlur={(e) => commitText((e.currentTarget as HTMLInputElement).value)}
        />
      ) : null}
    </div>
  );
}
