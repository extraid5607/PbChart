# Spec A — Indicators (`src/indicators/*`)

Read `00-common.md` first. You own: `src/indicators/ta.ts`, `src/indicators/registry.ts`, `src/indicators/builtin/*.ts`, `src/indicators/*.test.ts`. You may NOT edit `src/indicators/types.ts` (contract, lead-owned).
Depends on: nothing.

## Deliverables
1. `src/indicators/ta.ts` — exactly the `ta` contract in `00-common.md` (every function, same names, same semantics). Export each function by name AND a default-less namespace-friendly object: `export const ta = { sma, ema, ... }` (the AI sandbox injects `ta`). Edge cases: len < 1 or src shorter than len → all NaN, never throw; NaN handling: windowed functions (sma, stdev, highest…) output NaN only while a NaN is inside the window. Recursive functions (ema, rma): a NaN input yields NaN at that bar, and the recursion RE-SEEDS (SMA of the next `len` consecutive valid values) — never carry a stale value across a gap.
2. `src/indicators/registry.ts`:
   ```ts
   export const BUILTIN_INDICATORS: IndicatorDef[];
   export function getBuiltin(id: string): IndicatorDef | undefined;
   export function defaultInputs(def: IndicatorDef): InputValues;
   export function toCandleArrays(candles: {t:number;o:number;h:number;l:number;c:number;v:number}[], intervalSec: number, tz: string): CandleArrays;
   export function computeIndicator(def: IndicatorDef, c: CandleArrays, inputs?: Partial<InputValues>): IndicatorResult; // merges defaults, validates (clamps int/float to min/max, unknown select → default), wraps compute in try/catch → returns {plots:[]} on error (never throws)
   ```
3. Built-in indicators in `src/indicators/builtin/` (one file per group is fine). Each is an `IndicatorDef` per `src/indicators/types.ts`. Ids are lower-snake: 
   - Trend (overlay): `sma`, `ema`, `wma`, `hma`, `vwma`, `vwap`, `bbands` (with fill), `keltner` (with fill), `donchian` (with fill), `ichimoku` (tenkan, kijun, senkou A/B shifted forward 26 bars as plots — see note), `supertrend` (up/down coloured line), `psar` (Parabolic SAR, circles), `ma_cross` (fast/slow EMA with crossover markers as `MarkerShape`s)
   - Momentum (own pane): `rsi` (30/50/70 hlines), `macd` (hist colours by sign and slope), `stoch`, `stochrsi`, `cci`, `williams_r`, `roc`, `mfi`, `adx` (with ±DI), `awesome` (AO), `aroon`
   - Volatility (own pane): `atr`, `bb_width`, `stdev`
   - Volume (own pane): `volume` (histogram coloured by candle direction + volume MA), `obv`, `cmf`
   Pick sensible defaults and colours (works on dark AND light backgrounds: mid-saturation colours such as `#2962ff`-like blues, `#f59e0b` ambers, `#22c55e` / `#ef4444` greens/reds, `#a855f7`). 30 indicators is the target; correctness of each beats count — drop the weakest rather than ship unverified.
   Ichimoku note: shifting forward plots beyond the last bar is impossible with `Float64Array` of length n. Emit senkou A/B aligned to the bar they were COMPUTED on (no forward shift) and set title "Senkou A/B (not displaced)"; the displaced cloud is a known limitation — document it in your report.
4. Tests (`*.test.ts`, vitest) — required:
   - Hand-computed expected values for sma, ema, rma, wma, stdev, highest/lowest, crossover/crossunder, change, barssince, valuewhen.
   - RSI against the classic Wilder/StockCharts worked example (14-period, the 15-close sample dataset published in the StockCharts "RSI" ChartSchool page; if you cannot recall exact published numbers, derive expected values with an independent straightforward reference implementation written in the test file, and say so in the report).
   - MACD, Bollinger, ATR, stochastic, ADX, supertrend, VWAP (two sessions in `Asia/Kolkata`, resets at local midnight) checked against independent naive reference implementations inside the test file on a deterministic pseudo-random OHLCV series (seeded LCG, 500 bars) — tolerance 1e-9.
   - **Causality test for EVERY function in `ta` and EVERY built-in indicator**: compute on the first k bars and on all n bars; values at i < k must be identical (NaN-aware equality) for k in {50, 120, 333}. This guards against repainting. (Pivot functions: value appears at the confirmation bar, so this still holds.)
   - Every built-in: runs on lengths {0, 1, 5, 500} without throwing; plot arrays have length === c.length; fills/refs reference existing plot ids; default inputs within min/max.
   - Performance sanity: every built-in on 20 000 bars completes < 60 ms on average (print the slowest).
5. Quality bar: a reviewer comparing your RSI/MACD/BB/ATR/ADX/Stoch/Supertrend/VWAP numbers to TradingView's on the same candles should find them equal to display precision (TradingView conventions: RSI/ATR/ADX use RMA seeded with SMA; stdev is population; EMA seeded with SMA; supertrend uses ATR(rma) and the standard band-carry rules). Follow those conventions and note any you changed.
