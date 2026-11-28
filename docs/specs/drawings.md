# Spec E — Drawing tools + overlay shapes renderer (`src/drawings/*`)

Read `00-common.md` first. You own `src/drawings/**` (+ tests, + a browser smoke script `scripts/test-drawings.mjs`). Do not edit `src/chart/timeMapper.ts` (lead-owned, finished, tested) — import it.
Depends on: `src/chart/timeMapper.ts` (`TimeMapper`), `src/indicators/types.ts` (`Shape` types for the shapes renderer), `lightweight-charts@5.3.0` (read `node_modules/lightweight-charts/dist/typings.d.ts` for the REAL v5 API: `ISeriesPrimitive`, `IPrimitivePaneView`, `IPrimitivePaneRenderer`, `PrimitiveHoveredItem`, `series.attachPrimitive`, `timeScale().logicalToCoordinate/coordinateToLogical`, `series.priceToCoordinate/coordinateToPrice`, `target.useBitmapCoordinateSpace` from `fancy-canvas`). Do not guess the API from v4 memory — v5 differs.

## Goals
TradingView-grade drawing UX: smooth (no lag at 60 fps with ~100 drawings), precise, forgiving, works with mouse AND touch. Drawings are anchored in (time, price) space so they stay put when the chart pans/zooms and extend correctly into the future (use `TimeMapper`: LWC itself cannot place points outside the loaded bars).

## 1. Model (`src/drawings/model.ts`)
```ts
export type ToolId = 'cursor'|'trendline'|'ray'|'hline'|'vline'|'rect'|'fib'|'long'|'short'|'text'|'measure'|'channel';
export interface Point { t: number /*UNIX s*/; p: number }
export interface DrawingStyle { color: string; width: number; lineStyle: 'solid'|'dashed'|'dotted'; fill?: string /*rgba*/; fillOpacity?: number; extendLeft?: boolean; extendRight?: boolean; fontSize?: number; levels?: number[] /*fib*/; showLabels?: boolean }
export interface Drawing { id: string; tool: ToolId; points: Point[]; style: DrawingStyle; text?: string; locked?: boolean; hidden?: boolean; createdAt: number }
export const TOOL_DEFS: Record<ToolId,{label:string; points:number /* points needed to complete, hline/vline=1, text=1 */; defaultStyle: DrawingStyle}>;
```
Tools: `trendline` (2 pts, optional extend), `ray` (2 pts, extends right), `hline` (1 pt, full width, price label on the axis), `vline` (1 pt), `rect` (2 pts, filled), `fib` (2 pts; levels 0, 0.236, 0.382, 0.5, 0.618, 0.786, 1 + extensions optional; filled bands; labels "0.618 (price)"), `long`/`short` (position tool: 3 points entry/stop/target → draw risk & reward boxes, labels with R:R ratio, % and price distance; points are derived: entry (t1,p), stop price, target price, width in time from 2nd time — keep `points = [entry, stop, target]` with stop/target sharing the entry's `t` for the left edge and a `t` for the right edge stored in points[2].t), `text` (1 pt + string, editable), `measure` (2 pts: shows Δprice, Δ%, bars count and time span in a pill; renders as translucent arrow box; blue if up, red if down), `channel` (parallel channel: 3 pts).
Pure geometry in `src/drawings/geometry.ts` (no DOM, fully unit-tested): `fibLevels(p1,p2,levels)`, `positionStats(entry,stop,target,side)` (risk, reward, R:R, % moves), `measureStats(p1,p2,intervalSec)`, `distToSegment(px,py,x1,y1,x2,y2)`, `extendLine(...)` to chart bounds, `pointInRect`, `snapToOHLC(...)`.

## 2. Manager (`src/drawings/manager.ts`)
```ts
export class DrawingManager {
  constructor(opts: { chart: IChartApi; series: ISeriesApi<any>; container: HTMLElement; mapper: TimeMapper;
                      getBars: () => {t:number;o:number;h:number;l:number;c:number}[];   // for magnet snapping
                      priceFormat: (p:number)=>string });
  setTool(tool: ToolId): void;               // 'cursor' = select/edit mode; after finishing a drawing it returns to 'cursor' unless `stayInTool` is true
  setStayInTool(v: boolean): void;
  setMagnet(mode: 'off'|'weak'|'strong'): void;   // weak: snap to nearest OHLC if within 12 px vertically; strong: always nearest OHLC of the bar
  getDrawings(): Drawing[];  load(ds: Drawing[]): void;  clear(): void;
  getSelected(): Drawing | null;  select(id: string|null): void;
  updateSelectedStyle(patch: Partial<DrawingStyle>): void;  updateSelectedText(text: string): void;
  deleteSelected(): void; duplicateSelected(): void; setLocked(id,v): void; setHidden(id,v): void; toggleAllHidden(): void;
  undo(): void; redo(): void;               // 100-step history of add/move/edit/delete
  on(evt: 'change'|'select'|'tool'|'request-text'|'hint', cb): () => void; // 'change' fires after any committed mutation (for persistence); 'hint' gives a short instruction string for the UI ("Click to place the first point")
  refresh(): void;                          // call when bars/mapper changed
  destroy(): void;
}
```
Interaction (this is where quality is judged):
- Creation: click-click for 2-point tools (preview follows the cursor between clicks), AND click-drag-release also works (if pointer moves > 6 px between down/up → treat as drag-create). 1-point tools place on click. 3-point tools click ×3. Esc cancels, Enter/double-click finishes where meaningful.
- Selection by clicking a drawing (hit-testing with a 6–8 px tolerance; rect/fib/position hit on edges AND interior); selected drawings show circular handles (hit radius 10 px, 14 px on touch). Drag a handle to edit, drag the body to move (time AND price), arrow keys nudge, Delete/Backspace deletes, Ctrl/Cmd+D duplicates, Ctrl/Cmd+Z / Shift+Z undo/redo, Esc deselects. Locked drawings select but don't move. Hover: cursor becomes `pointer`/`move`/`grab`, drawing highlights.
- **The chart must not pan while a drawing is being created/dragged**, and must keep panning normally when you drag empty space. Implement with capture-phase pointer listeners on `container` that decide per `pointerdown` whether the drawing layer claims the gesture (then `preventDefault`, `stopPropagation`, `setPointerCapture`, temporarily `chart.applyOptions({handleScroll:false, handleScale:false})` and restore the user's previous values on release) or lets it through to LWC. Touch: a single-finger drag on empty space still pans; a long-press (400 ms) on a drawing picks it up. Use Pointer Events only.
- Points are converted pointer→(time, price) with `mapper.xToTime` + `series.coordinateToPrice`, via magnet when enabled; time for x beyond the last bar extrapolates (that's the point of TimeMapper).
- Rendering: ONE `ISeriesPrimitive` attached to the main series draws every drawing on the pane canvas using bitmap coordinate space (crisp lines at any devicePixelRatio, 1 px lines on pixel centres), the in-progress preview, the selection handles and hover highlight. Add a price-axis label view for hline and for the selected drawing's key prices, and a time-axis label for vline. It repaints via `requestUpdate()` only (no own rAF loops, no per-frame allocation churn). Pan/zoom/scale changes must keep drawings glued with no lag (LWC calls `updateAllViews`/renderer each frame — compute screen coordinates inside the renderer/`updateAllViews`, not from cached pixels).
- Clipping: draw inside the pane only. Lines/rays extend to the pane edge. Off-screen drawings cost O(1) (skip quickly).
- Style: respect device pixel ratio; fonts via `ctx.font = '12px Inter, system-ui, sans-serif'`; label pills with 4 px radius and ≥ 4.5:1 contrast text; colours from the drawing's style (default palette: `#2962ff` blue, `#f59e0b`, `#22c55e`, `#ef4444`, `#a855f7`); fib bands use each level's own muted colour at 8% alpha.

## 3. Shapes renderer for indicators (`src/drawings/shapesPrimitive.ts`)
```ts
export class ShapesPrimitive implements ISeriesPrimitive<Time> {
  constructor(mapper: TimeMapper);
  setShapes(shapes: Shape[]): void;       // from IndicatorResult.shapes (types in src/indicators/types.ts); replaces all
  // attach with series.attachPrimitive(primitive)
}
```
Draws `box` (fill, border, optional centered text; `t2:null` → right pane edge), `line` (width/style; `t2:null` → right edge), `label` (pill; position above/below/center/right; auto-contrasting text if `color` omitted), `marker` (arrowUp/arrowDown/circle/square above/below the BAR — needs bar high/low: accept a `setBarLookup((t:number)=>{h:number,l:number}|undefined)` for marker placement). It must handle up to 2000 shapes at 60 fps: build a per-frame visible list by culling against the logical range (shapes sorted by t1 once in `setShapes`), draw with a single canvas pass, no per-shape object allocation.
Multiple primitives may coexist on one series (each indicator instance gets its own ShapesPrimitive).

## 4. Tests
- vitest (node, no DOM): all `geometry.ts` functions (hand-computed), model defaults, history undo/redo logic if you factor it into a pure `History` class, hit-test math, magnet snapping, serialization round-trip.
- Real-browser smoke (`scripts/test-drawings.mjs`, run it and paste output): bundle a tiny page with esbuild that creates an LWC chart with ~500 synthetic candles, a `DrawingManager`, drives it with synthetic pointer events through puppeteer (`page.mouse`): (1) create a trendline with click-click → `getDrawings()` has 1 with sensible points; (2) a click-drag create of a rect; (3) a drag on empty space pans the chart (visible logical range changes) while a drag starting on a drawing moves the drawing and does NOT pan; (4) a drawing placed beyond the last bar (future) survives `refresh()` and maps back to the same time; (5) undo/redo; (6) screenshot (`deviceScaleFactor: 2`) to the scratchpad dir with a fib + position tool + a trendline + a `ShapesPrimitive` box/label/marker so you can look at it yourself — view it (Read the png) and fix visual bugs before reporting; (7) time 200 forced repaints with 100 drawings and print ms/frame. Exit non-zero on failure.
