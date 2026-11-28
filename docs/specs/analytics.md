# Spec B — Analytics (`src/analytics/*`)

Read `00-common.md` first. You own: `src/analytics/volumeProfile.ts`, `footprint.ts`, `tickRule.ts`, `smc.ts`, `heatmap.ts`, `index.ts`, and their `*.test.ts`. You may NOT edit `src/analytics/types.ts` (contract, lead-owned — read it; your outputs must match it exactly) or `src/indicators/types.ts`.
Depends on: contracts only (`src/types.ts`, `src/analytics/types.ts`, `src/indicators/types.ts`). Do NOT import `src/indicators/ta.ts` (being written concurrently) — write the few small helpers you need (ATR, pivots) locally in `src/analytics/helpers.ts`.

## 1. `volumeProfile.ts`
```ts
export interface VPOptions { rows: number /*e.g. 24..200*/; valueAreaPct?: number /*default 0.7*/; }
export function computeVolumeProfile(candles: Candle[], opts: VPOptions): VolumeProfile | null; // null if no volume/range
```
- Price range = min low … max high of the candles. `rows` equal-height rows. Each candle's volume is distributed over the rows its [low, high] range overlaps, proportional to overlap (uniform distribution; a zero-range candle puts all volume in its row). buyVol/sellVol: split each candle's volume by its body direction (close>=open → buy) — document this as an approximation.
- POC = row with max volume (ties → the one closest to the middle of the range). Value area: standard algorithm — start at POC, repeatedly add the larger of the next two rows above/below (compare pairs per the classic method) until >= valueAreaPct of total; `vah`/`val` = outer edges of that area.
- Tests: conservation (sum of row volumes == total volume within 1e-9), a hand-computed 3-candle example, POC/VA on a symmetric distribution, degenerate inputs.

## 2. `tickRule.ts` — approximate trade classification for markets with no trade feed (Indian equities)
```ts
export class TickRuleClassifier {
  /** feed one quote update; returns a Trade when new volume was traded since the previous call */
  push(ltp: number, cumVolume: number, tsMs: number, bid?: number, ask?: number): Trade | null;
  reset(): void;
}
```
- Volume delta = cumVolume - prevCumVolume. If delta <= 0 → null (if cumVolume < prev by a lot → treat as a new session: reset and set baseline, return null). First call only sets baseline.
- Side: if bid/ask given → price >= ask → buy, <= bid → sell, else tick rule. Tick rule: ltp > prevLtp → buy; < → sell; equal → same side as the last classified trade (default buy initially). Returned Trade always has `approx: true`, `t: tsMs`, `p: ltp`, `q: delta`.
- Tests: uptick/downtick/zero-tick, session reset, quote-based classification, delta accounting sums to total volume.

## 3. `footprint.ts`
```ts
export interface FootprintOptions {
  rowSize: number;          // price height of one footprint row (e.g. tickSize * N)
  intervalSec: number;      // bar length; trades are bucketed by floor(t_sec/intervalSec)*intervalSec (UTC alignment) UNLESS `barTime` is supplied
  barTime?: (tSec: number) => number; // custom bar-open resolver (Indian sessions align to 09:15 IST) — if given, use it
  imbalanceRatio?: number;  // default 3
  maxBars?: number;         // keep the most recent N bars (default 300) — memory bound
}
export class FootprintAggregator {
  constructor(opts: FootprintOptions);
  addTrade(tr: Trade): void;                  // O(1) amortised
  addTrades(trs: Trade[]): void;              // must be sorted by time not required; bucketing handles any order
  /** call when a candle from the chart store is known/updated so o/h/l/c of FootprintBar are exact (otherwise derived from trades) */
  setCandle(c: Candle): void;
  getBar(t: number): FootprintBar | undefined;
  getBars(fromT?: number, toT?: number): FootprintBar[];   // ascending, with cumDelta, imbalances, poc computed
  clear(): void;
  setRowSize(rowSize: number): void;          // rebuild buckets from retained raw per-price data (keep raw data per bar as Map<idx,{bid,ask}> internally so this is lossless only when the new rowSize is a multiple of the old one; otherwise clear)
}
```
- Price → `idx = Math.round(price / rowSize)` computed with an epsilon guard so 100.1/0.05 does not flip buckets from float noise (e.g. use `Math.floor(price / rowSize + 0.5 + 1e-9)`); `FootprintLevel.price = idx * rowSize` rounded to the precision implied by rowSize.
- Side `buy` → add to `ask`; `sell` → add to `bid`. `approx` if any trade has `approx`.
- Imbalance (diagonal, standard order-flow definition): buy imbalance at price p when `ask[p] >= ratio * bid[p - 1 row]` (and ask[p] > 0); sell imbalance at p when `bid[p] >= ratio * ask[p + 1 row]` (and bid[p] > 0). Report prices. Also export `stackedImbalances(bar, minRun=3)` returning runs of consecutive buy/sell imbalances.
- `cumDelta`: running sum of `delta` across retained bars in ascending order (document the reset behaviour: starts at the oldest retained bar).
- Tests: a hand-built trade list with known per-level ask/bid, delta, POC, imbalance detection (including the float-bucket case), out-of-order trades, maxBars eviction, setRowSize.

## 4. `heatmap.ts` — depth heatmap accumulation (crypto order book)
```ts
export interface HeatmapOptions { colMs: number /*e.g. 500*/; maxCols: number /*e.g. 600*/; rows: number /*e.g. 160*/; }
export class DepthHeatmapBuffer {
  constructor(opts: HeatmapOptions);
  push(snap: DepthSnapshot): void;            // snapshots arrive ~10/s; the column for floor(t/colMs) keeps the MAX resting qty seen per price row in that column (so short-lived walls remain visible)
  setWindow(centerPrice: number, rowSize: number): void; // re-centre the price axis; existing columns are re-binned (or cleared if the move is > half the window)
  grid(): HeatmapGrid | null;                  // snapshot of current data per `HeatmapGrid`; maxQty over the visible window; cheap (reuse one Float32Array between calls where possible)
  clear(): void;
}
```
- Each snapshot level (bids and asks) adds its qty to the row containing its price; a level exactly on a row edge belongs to the upper row. Memory bounded: `maxCols * rows * 4` bytes. Tests: binning, column max-merge, ring eviction, recentre, grid layout `index = col*rows + row`.

## 5. `smc.ts` — "Smart Money Concepts" overlay indicators (original implementation)
Export `export const SMC_INDICATORS: IndicatorDef[]` (group `'Smart Money'`, overlay `true`, per `src/indicators/types.ts`). Use `Shape`s (boxes/lines/labels/markers; times in UNIX seconds from `c.t`; `t2: null` = extends right). Indicators (ids): 
- `smc_structure` — swing structure with confirmed pivots (input `swingLen`, default 5): classifies HH/HL/LH/LL, emits **BOS** (break of structure in trend direction) and **CHoCH** (first break against the trend) as a dashed `LineShape` from the broken pivot to the breaking bar plus a `LabelShape` "BOS"/"CHoCH". A break is a bar CLOSE beyond the pivot level (input `useClose`, default true; false = wick). Everything is emitted at the bar where it is confirmed — no repainting.
- `smc_fvg` — Fair Value Gaps (3-candle imbalance: bullish when `low[i] > high[i-2]`, bearish when `high[i] < low[i-2]`), min size as % of ATR(14) (input), boxes extend right until mitigated (price trades fully through → set `t2` to the mitigation bar), inputs: `showMitigated` (default false), `maxBoxes` (default 20).
- `smc_ob` — Order Blocks: last opposite candle before an impulsive move that creates a BOS (use the same structure engine); box from the OB candle's high/low, extends right until mitigated (close through the far side). `maxBoxes`, `showMitigated`.
- `smc_eqhl` — Equal Highs/Equal Lows: two confirmed swing pivots within `tolerance` × ATR(14) of each other → dotted line + "EQH"/"EQL" label.
- `smc_premium_discount` — range from the last confirmed swing high/low: premium (upper half), discount (lower half), equilibrium line; boxes extend right.
- Share one structure engine in `smc.ts` (or `smcEngine.ts`) — all indicators must be causal. Provide a test helper that verifies: for a seeded random OHLCV series, for k in {200, 400}, every shape present in the k-bar result also appears in the full result with the same kind/t/p fields — EXCEPT that a box's/line's `t2` may change from `null` to a number (mitigation) — and no shape in the full result has a confirmation after... (i.e. nothing in the prefix result disappears or moves). 
- Test on a hand-built series where you know the expected BOS/CHoCH/FVG/OB (small, ~30 bars, drawn up on paper in the test comments).
- These are interpretations of public concepts; name them plainly (no branding) and put a short `description` on each def.

## 6. `index.ts` — re-export everything public from this directory.
