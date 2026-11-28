# Spec F — Order-flow renderers (`src/render/*`)

Read `00-common.md` first. You own `src/render/**` (+ tests, + `scripts/test-render.mjs`). Do not edit contracts (`src/analytics/types.ts`, `src/chart/timeMapper.ts`, `src/types.ts`).
Depends on: `src/analytics/types.ts` (the data you draw — read it carefully), `src/chart/timeMapper.ts` (`TimeMapper`), `lightweight-charts@5.3.0` — read `node_modules/lightweight-charts/dist/typings.d.ts` for the REAL v5 API (custom series: `ICustomSeriesPaneView`, `ICustomSeriesPaneRenderer`, `PaneRendererCustomData`, `CustomSeriesPricePlotValues`; primitives: `ISeriesPrimitive`, `IPrimitivePaneView/Renderer`; `chart.addCustomSeries`, `series.attachPrimitive`; canvas helpers from `fancy-canvas`: `target.useBitmapCoordinateSpace`). Do not guess from v4 memory. The producers (`src/analytics/*`, agent B) are being written concurrently: you only consume the TYPES; build your own synthetic data generators for tests under `src/render/testData.ts`.

## 1. `footprintSeries.ts` — footprint (bid×ask cells) as an LWC custom series
```ts
export interface FootprintItem extends CustomData<Time> { bar: FootprintBar }   // time = bar.t (UNIX s, UTCTimestamp)
export interface FootprintOptions extends CustomSeriesOptions { rowSize: number; colors: {...}; showDelta: boolean; showImbalances: boolean; fontSize: number; ... }
export class FootprintSeries implements ICustomSeriesPaneView<Time, FootprintItem, FootprintOptions> { ... }
export function defaultFootprintOptions(): FootprintOptions
```
Usage by the lead: `const s = chart.addCustomSeries(new FootprintSeries(), opts); s.setData(items); s.update(item)`.
- `priceValueBuilder` returns `[low, high, close]` of the bar so autoscale works; `isWhitespace` for items without levels.
- Level of detail by pixel width of the bar (`barSpacing` × DPR) so it is ALWAYS legible and fast:
  - < 8 px: a thin candle (o/h/l/c) coloured by delta sign
  - 8–28 px: candle body + wick with a small delta-coloured fill gradient, no text
  - 28–70 px: per-row coloured cells (intensity = volume / max level volume in the bar), no numbers, POC row outlined
  - ≥ 70 px: full cells showing `bid  ×  ask` numbers (compact formatting 1.2k / 3.4M), text only if row height ≥ 9 px (otherwise cells only), POC row outlined, imbalance cells highlighted (buy imbalance = bright green border/text on the ask side, sell = red on the bid side), stacked imbalances accentuated; below the bar a two-line summary: Δ (delta, coloured) and total volume; the bar's high/low wicks drawn behind the cells.
- Colours: theme-neutral defaults that work on dark and light backgrounds; configurable through options (the lead passes theme colours). Text must keep ≥ 4.5:1 contrast against its cell fill (choose black/white text automatically).
- Performance: only draw bars inside the visible range, only rows inside the pane, reuse arrays, cache number-format strings per frame; target < 4 ms for 80 visible bars × 40 rows on a mid laptop (measure in the browser test and report).
- Approximate data (`bar.approx`): draw a small "≈" tag in the bar summary (the lead explains it in the UI).

## 2. `volumeProfilePrimitive.ts` — fixed/visible-range volume profile
```ts
export interface VolumeProfileStyle { side: 'left'|'right'; widthPct: number /*of pane, default 22*/; upColor: string; downColor: string; valueAreaOpacity: number; showPoc: boolean; showVa: boolean; showSplit: boolean /*buy/sell halves vs single colour*/; }
export class VolumeProfilePrimitive implements ISeriesPrimitive<Time> {
  setProfile(vp: VolumeProfile | null): void;  setStyle(s: Partial<VolumeProfileStyle>): void;
}
```
Horizontal histogram anchored to the pane's right (or left) edge, each row's bar length proportional to its volume (max row = widthPct of the pane), rows inside the value area drawn at full opacity and outside at reduced, POC row emphasised with a line across the pane (dashed, labelled "POC price" on the price axis view), VAH/VAL thin lines + axis labels. Must use `series.priceToCoordinate` for rows each frame (so it follows pan/zoom with zero lag) and skip off-screen rows.

## 3. `heatmapPrimitive.ts` — order-book liquidity heatmap behind the candles
```ts
export class HeatmapPrimitive implements ISeriesPrimitive<Time> {
  constructor(mapper: TimeMapper);
  setGrid(g: HeatmapGrid | null): void;  setOptions(o: Partial<{opacity:number; gamma:number; palette:'ice'|'fire'|'mono'; minQtyPct:number}>): void;
}
```
Renders `HeatmapGrid` (read its doc comments: column time `t0 + c*colMs` in UNIX ms, row 0 = lowest price, `data[col*rows+row]`) positioned with `mapper.timeToLogical(ms/1000)` → `timeScale.logicalToCoordinate`, and prices via `series.priceToCoordinate(pLow + row*rowSize)`. Efficient: rasterise the grid ONCE per `setGrid` into an offscreen canvas at grid resolution (cols × rows; ImageData; colour = palette(f(qty/maxQty)^gamma), alpha ramps from 0 for tiny quantities so empty book is transparent), then `drawImage` it scaled to the screen rectangle with image smoothing off — pan/zoom only change the destination rectangle. Draw with `zOrder: 'bottom'` so candles stay on top. Provide a tiny legend color-bar helper `paletteStops(palette)` for the UI.

## 4. Tests
- vitest (node): pure helpers you factor out — `formatQty`, auto text colour/contrast, LOD selection by bar width, level→row layout math, palette function (monotonic, endpoints), grid rasterisation to a plain `Uint8ClampedArray` (so it's testable without DOM).
- Real-browser (`scripts/test-render.mjs`, run it and paste output): esbuild-bundle a page that builds an LWC chart with synthetic candles and `FootprintSeries` data (60 bars, 30 levels each, with imbalances/POC), `VolumeProfilePrimitive`, `HeatmapPrimitive` on a second chart; use puppeteer-core headless Chrome, take screenshots at `deviceScaleFactor: 2` at THREE zoom levels (bar width ≈ 6, 40 and 120 px — change via `timeScale().applyOptions({barSpacing})`) into the scratchpad dir, then LOOK at the PNGs (Read tool) and fix visual defects (overlapping text, misaligned cells, unreadable contrast, clipped labels) before reporting. Also measure frames: call the renderer paths 200× and print avg ms. Exit non-zero if the page throws console errors.
