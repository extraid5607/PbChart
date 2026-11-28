// Left drawing toolbar (desktop) & mobile "Draw" sheet:
// Grouped TradingView-style category flyouts + complete Chart Management Utilities.

import { useState } from 'preact/hooks';
import {
  Activity,
  Brush,
  Compass,
  Eye,
  EyeOff,
  Link2,
  ListOrdered,
  Lock,
  Magnet,
  MousePointer2,
  Pin,
  Redo2,
  Ruler,
  Shapes,
  Trash2,
  TrendingUp,
  Type,
  Undo2,
  Unlock,
  ZoomIn,
  ZoomOut,
} from 'lucide-preact';
import type { JSX } from 'preact';
import { TOOL_DEFS, TOOL_IDS, type ToolCategory, type ToolId } from '../drawings/model';
import { activePanel, patchWorkspace, updatePanel, workspace, type Magnet as MagnetMode } from '../state/workspace';
import { activeController } from './store';
import { activeManager, activeTool, drawingHint, drawingsTick, stayInTool } from './drawingsHook';
import { MenuItem, Popover, usePopover } from './ui';

interface CategorySpec {
  id: ToolCategory;
  label: string;
  icon: JSX.Element;
  defaultTool: Exclude<ToolId, 'cursor'>;
}

const CATEGORIES: CategorySpec[] = [
  { id: 'lines', label: 'Trend Line Tools', icon: <TrendingUp size={18} />, defaultTool: 'trendline' },
  { id: 'fibgann', label: 'Fibonacci & Gann', icon: <ListOrdered size={18} />, defaultTool: 'fib' },
  { id: 'patterns', label: 'Patterns & Cycles', icon: <Activity size={18} />, defaultTool: 'xabcd' },
  { id: 'forecast', label: 'Forecasting & Volume', icon: <Compass size={18} />, defaultTool: 'long' },
  { id: 'shapes', label: 'Shapes, Brushes & Arrows', icon: <Shapes size={18} />, defaultTool: 'rect' },
  { id: 'annotations', label: 'Annotations, Notes & Icons', icon: <Type size={18} />, defaultTool: 'text' },
];

function toolsByCategory(cat: ToolCategory): Array<{ sub: string; items: Exclude<ToolId, 'cursor'>[] }> {
  const groups = new Map<string, Exclude<ToolId, 'cursor'>[]>();
  for (const id of TOOL_IDS) {
    const d = TOOL_DEFS[id];
    if (d.cat !== cat) continue;
    let arr = groups.get(d.sub);
    if (!arr) {
      arr = [];
      groups.set(d.sub, arr);
    }
    arr.push(id);
  }
  return [...groups.entries()].map(([sub, items]) => ({ sub, items }));
}

export function DrawingToolbar({ vertical = true }: { vertical?: boolean }) {
  void drawingsTick.value;
  const tool = activeTool.value;
  const ws = workspace.value;
  const panel = activePanel.value;
  const m = activeManager();
  const ctrl = activeController();

  const [lastByCat, setLastByCat] = useState<Record<ToolCategory, Exclude<ToolId, 'cursor'>>>({
    lines: 'trendline',
    fibgann: 'fib',
    patterns: 'xabcd',
    forecast: 'long',
    shapes: 'rect',
    annotations: 'text',
  });
  const [flyCat, setFlyCat] = useState<{ cat: ToolCategory; rect: DOMRect } | null>(null);
  const magnetMenu = usePopover();
  const hideMenu = usePopover();
  const removeMenu = usePopover();

  const pickTool = (id: Exclude<ToolId, 'cursor'>) => {
    const cat = TOOL_DEFS[id].cat;
    setLastByCat((prev) => ({ ...prev, [cat]: id }));
    activeTool.value = id;
    setFlyCat(null);
  };

  const openCategory = (cat: ToolCategory, e: Event) => {
    const el = e.currentTarget as HTMLElement;
    if (flyCat?.cat === cat) {
      setFlyCat(null);
      return;
    }
    setFlyCat({ cat, rect: el.getBoundingClientRect() });
  };

  const hiddenDrawings = m?.hiddenAll ?? false;
  const hiddenInds = panel.indicators.length > 0 && panel.indicators.every((i) => !i.visible);
  const hiddenAll = hiddenDrawings && (panel.indicators.length === 0 || hiddenInds) && ws.hidePositions;
  const lockedAll = m?.allLocked ?? false;
  const drawCount = m?.getDrawings().length ?? 0;

  const setMagnet = (mag: MagnetMode) => {
    patchWorkspace({ magnet: mag });
    magnetMenu.close();
  };

  const toggleIndicatorsVis = () => {
    const anyVisible = panel.indicators.some((i) => i.visible);
    updatePanel(panel.id, { indicators: panel.indicators.map((i) => ({ ...i, visible: !anyVisible })) });
  };

  const toggleHideAll = () => {
    const nextHide = !hiddenAll;
    if (m && m.hiddenAll !== nextHide) m.toggleAllHidden();
    if (panel.indicators.length > 0) {
      updatePanel(panel.id, { indicators: panel.indicators.map((i) => ({ ...i, visible: !nextHide })) });
    }
    patchWorkspace({ hidePositions: nextHide });
    drawingsTick.value++;
  };

  return (
    <div class={vertical ? 'toolbar' : 'toolbar-h'} role="toolbar" aria-label="Drawing tools">
      {/* Cursor */}
      <button class={`ibtn${tool === 'cursor' ? ' on' : ''}`} title="Cursor / select (Esc)" aria-label="Cursor" aria-pressed={tool === 'cursor'} onClick={() => (activeTool.value = 'cursor')}>
        <MousePointer2 size={18} />
      </button>
      <div class="divider" />

      {/* 6 Category Flyout Slots */}
      {CATEGORIES.map((c) => {
        const activeInCat = tool !== 'cursor' && TOOL_DEFS[tool]?.cat === c.id;
        const activeId = activeInCat ? tool : lastByCat[c.id];
        return (
          <button
            key={c.id}
            class={`ibtn tool-cat${activeInCat ? ' on' : ''}`}
            title={`${c.label} · ${TOOL_DEFS[activeId].label}`}
            aria-label={c.label}
            aria-expanded={flyCat?.cat === c.id}
            onClick={(e) => openCategory(c.id, e)}
          >
            {c.icon}
            <span class="caret" />
          </button>
        );
      })}

      {/* Quick Measure */}
      <button class={`ibtn${tool === 'measure' ? ' on' : ''}`} title="Measure (Date & Price Range)" aria-label="Measure" onClick={() => pickTool('measure')}>
        <Ruler size={17} />
      </button>

      {/* Quick Brush */}
      <button class={`ibtn${tool === 'brush' ? ' on' : ''}`} title="Brush" aria-label="Brush" onClick={() => pickTool('brush')}>
        <Brush size={16} />
      </button>

      <div class="divider" />

      {/* Zoom In / Zoom Out */}
      <button class="ibtn" title="Zoom in" aria-label="Zoom in" onClick={() => ctrl?.zoom(0.75)}>
        <ZoomIn size={17} />
      </button>
      <button class="ibtn" title="Zoom out" aria-label="Zoom out" onClick={() => ctrl?.zoom(1.33)}>
        <ZoomOut size={17} />
      </button>

      {/* Magnet (Weak / Strong / Snap to indicators) */}
      <button class={`ibtn tool-cat${ws.magnet !== 'off' || ws.snapIndicators ? ' on' : ''}`} title={`Magnet: ${ws.magnet}${ws.snapIndicators ? ' + indicators' : ''}`} aria-label="Magnet options" onClick={magnetMenu.toggle}>
        <Magnet size={17} />
        {ws.magnet === 'strong' ? <span class="mini">S</span> : null}
        <span class="caret" />
      </button>
      <Popover rect={magnetMenu.rect} onClose={magnetMenu.close}>
        <div class="menu-title">Magnet</div>
        <MenuItem on={ws.magnet === 'off'} onClick={() => setMagnet('off')}>
          Off
        </MenuItem>
        <MenuItem on={ws.magnet === 'weak'} onClick={() => setMagnet('weak')}>
          Weak magnet
        </MenuItem>
        <MenuItem on={ws.magnet === 'strong'} onClick={() => setMagnet('strong')}>
          Strong magnet
        </MenuItem>
        <div class="menu-title">Extra</div>
        <MenuItem on={ws.snapIndicators} onClick={() => patchWorkspace({ snapIndicators: !ws.snapIndicators })}>
          Snap to indicators
        </MenuItem>
      </Popover>

      {/* Stay in drawing mode */}
      <button class={`ibtn${stayInTool.value ? ' on' : ''}`} title="Stay in drawing mode" aria-label="Stay in drawing mode" onClick={() => (stayInTool.value = !stayInTool.value)}>
        <Pin size={16} />
      </button>

      {/* Lock all drawings */}
      <button class={`ibtn${lockedAll ? ' on' : ''}`} title={lockedAll ? 'Unlock all drawings' : 'Lock all drawings'} aria-label="Lock all drawings" disabled={drawCount === 0} onClick={() => m?.toggleAllLocked()}>
        {lockedAll ? <Lock size={16} /> : <Unlock size={16} />}
      </button>

      {/* Hide options */}
      <button class={`ibtn tool-cat${hiddenDrawings || hiddenInds || ws.hidePositions ? ' on' : ''}`} title="Hide options" aria-label="Hide options" onClick={hideMenu.toggle}>
        {hiddenDrawings ? <EyeOff size={16} /> : <Eye size={16} />}
        <span class="caret" />
      </button>
      <Popover rect={hideMenu.rect} onClose={hideMenu.close}>
        <div class="menu-title">Visibility</div>
        <MenuItem on={hiddenDrawings} onClick={() => (m?.toggleAllHidden(), drawingsTick.value++, hideMenu.close())}>
          Hide drawings
        </MenuItem>
        <MenuItem on={hiddenInds} onClick={() => (toggleIndicatorsVis(), hideMenu.close())}>
          Hide indicators
        </MenuItem>
        <MenuItem on={ws.hidePositions} onClick={() => (patchWorkspace({ hidePositions: !ws.hidePositions }), hideMenu.close())}>
          Hide positions & orders
        </MenuItem>
        <MenuItem on={hiddenAll} onClick={() => (toggleHideAll(), hideMenu.close())}>
          Hide all
        </MenuItem>
      </Popover>

      {/* Sync drawings across charts */}
      <button class={`ibtn${ws.syncDrawings ? ' on' : ''}`} title={ws.syncDrawings ? 'Sync drawings across charts: On' : 'Sync drawings across charts: Off'} aria-label="Sync drawings" onClick={() => patchWorkspace({ syncDrawings: !ws.syncDrawings })}>
        <Link2 size={16} />
      </button>

      {/* Undo / Redo */}
      <button class="ibtn" title="Undo (Ctrl/⌘ Z)" aria-label="Undo" disabled={!m?.canUndo} onClick={() => m?.undo()}>
        <Undo2 size={16} />
      </button>
      <button class="ibtn" title="Redo (Ctrl/⌘ ⇧ Z)" aria-label="Redo" disabled={!m?.canRedo} onClick={() => m?.redo()}>
        <Redo2 size={16} />
      </button>

      {/* Remove options */}
      <button class="ibtn tool-cat" title="Remove drawings / indicators" aria-label="Remove options" disabled={drawCount === 0 && panel.indicators.length === 0} onClick={removeMenu.toggle}>
        <Trash2 size={16} />
        <span class="caret" />
      </button>
      <Popover rect={removeMenu.rect} onClose={removeMenu.close}>
        <div class="menu-title">Remove</div>
        <MenuItem
          on={false}
          onClick={() => {
            removeMenu.close();
            if (m && m.getDrawings().length > 0) m.clear();
          }}
        >
          Remove {drawCount} drawings
        </MenuItem>
        <MenuItem
          on={false}
          onClick={() => {
            removeMenu.close();
            updatePanel(panel.id, { indicators: [] });
          }}
        >
          Remove {panel.indicators.length} indicators
        </MenuItem>
        <MenuItem
          on={false}
          onClick={() => {
            removeMenu.close();
            if (m && m.getDrawings().length > 0) m.clear();
            updatePanel(panel.id, { indicators: [] });
          }}
        >
          Remove drawings & indicators
        </MenuItem>
      </Popover>

      {/* Category Flyout Popover */}
      <Popover rect={flyCat?.rect ?? null} onClose={() => setFlyCat(null)} width={260}>
        {flyCat
          ? toolsByCategory(flyCat.cat).map((grp) => (
              <div key={grp.sub}>
                <div class="menu-title">{grp.sub}</div>
                {grp.items.map((id) => (
                  <MenuItem key={id} on={tool === id} k={TOOL_DEFS[id].points > 1 && !TOOL_DEFS[id].freehand && !TOOL_DEFS[id].poly ? `${TOOL_DEFS[id].points}p` : undefined} onClick={() => pickTool(id)}>
                    {TOOL_DEFS[id].label}
                  </MenuItem>
                ))}
              </div>
            ))
          : null}
      </Popover>
    </div>
  );
}

/** thin hint strip shown while a drawing tool is active */
export function DrawingHint() {
  const h = drawingHint.value;
  const tool = activeTool.value;
  if (tool === 'cursor' || !h) return null;
  return <div class="draw-hint">{h}</div>;
}
