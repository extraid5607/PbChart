// Registry of built-in indicators plus the safe entry point used by the chart (`computeIndicator`).

import { SMC_INDICATORS } from '../analytics/smc';
import { MOMENTUM_INDICATORS } from './builtin/momentum';
import { TREND_INDICATORS } from './builtin/trend';
import { VOLATILITY_INDICATORS } from './builtin/volatility';
import { VOLUME_INDICATORS } from './builtin/volume';
import { inputDefaults, sanitizeInputs } from './inputs';
import type { CandleArrays, IndicatorDef, IndicatorResult, InputValues, Plot } from './types';

export const BUILTIN_INDICATORS: IndicatorDef[] = [
  ...TREND_INDICATORS,
  ...MOMENTUM_INDICATORS,
  ...VOLATILITY_INDICATORS,
  ...VOLUME_INDICATORS,
];

/** Everything the indicator picker offers: the 30 plot-based built-ins plus the shape-based Smart Money overlays. */
export const ALL_INDICATORS: IndicatorDef[] = [...BUILTIN_INDICATORS, ...SMC_INDICATORS];

const BY_ID = new Map<string, IndicatorDef>(ALL_INDICATORS.map((d) => [d.id, d]));

/** Built-in indicators only (alerts and anything that must compute synchronously use this one). */
export function getBuiltin(id: string): IndicatorDef | undefined {
  return BY_ID.get(id);
}

// ---------------------------------------------------------------- custom (AI / user script) indicators
// Scripts run asynchronously in a sandbox, so they are plugged in from outside (src/ai/runtime.ts) and are NOT part of
// ALL_INDICATORS: the registry only knows how to ask the plug-in. Ids look like `custom:<scriptId>`.

export const CUSTOM_PREFIX = 'custom:';
export interface CustomInfo {
  /** the user's saved name of the script, if it exists */
  name?: string;
  state: 'missing' | 'loading' | 'ok' | 'error';
  error?: string;
  line?: number;
}
type CustomResolver = (id: string) => IndicatorDef | undefined;
type CustomSubscribe = (cb: () => void) => () => void;
type CustomInfoFn = (id: string) => CustomInfo;
let customResolver: CustomResolver | null = null;
let customSubscribe: CustomSubscribe | null = null;
let customInfo: CustomInfoFn | null = null;

export function setCustomIndicatorResolver(resolve: CustomResolver, subscribe: CustomSubscribe, info?: CustomInfoFn): void {
  customResolver = resolve;
  customSubscribe = subscribe;
  customInfo = info ?? null;
}

/** name + load/error state of a custom indicator (for legends and placeholders while it has no definition) */
export function getCustomInfo(id: string): CustomInfo | undefined {
  return isCustomId(id) ? customInfo?.(id) : undefined;
}

export function isCustomId(id: string): boolean {
  return id.startsWith(CUSTOM_PREFIX);
}

/** Built-in OR custom indicator. A custom one may be undefined for a moment while its script is being loaded in the sandbox. */
export function getIndicatorDef(id: string): IndicatorDef | undefined {
  if (isCustomId(id)) return customResolver?.(id);
  return BY_ID.get(id);
}

/** be told when a custom indicator became available, changed, or produced a new result */
export function onCustomIndicatorsChange(cb: () => void): () => void {
  return customSubscribe ? customSubscribe(cb) : () => undefined;
}

/** Default input values of an indicator definition. */
export function defaultInputs(def: IndicatorDef): InputValues {
  return inputDefaults(def.inputs);
}

/** Convert provider candles (oldest -> newest) into the column-oriented arrays indicators work on. */
export function toCandleArrays(
  candles: { t: number; o: number; h: number; l: number; c: number; v: number }[],
  intervalSec: number,
  tz: string,
): CandleArrays {
  const n = candles.length;
  const t = new Float64Array(n);
  const o = new Float64Array(n);
  const h = new Float64Array(n);
  const l = new Float64Array(n);
  const c = new Float64Array(n);
  const v = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const k = candles[i];
    t[i] = k.t;
    o[i] = k.o;
    h[i] = k.h;
    l[i] = k.l;
    c[i] = k.c;
    v[i] = k.v;
  }
  return { t, o, h, l, c, v, length: n, intervalSec, tz };
}

/**
 * Defensive clean-up of whatever `compute` returned (built-ins are already correct; this protects the chart from
 * custom / AI-written definitions): plots whose data is not a Float64Array of exactly `n` values are dropped (a
 * misaligned series would paint wrong prices), ±Infinity becomes NaN, per-bar colour arrays of the wrong length are
 * ignored, fills must reference existing plot ids, hlines must be finite.
 */
function sanitizeResult(r: IndicatorResult | null | undefined, n: number): IndicatorResult {
  if (!r || !Array.isArray(r.plots)) return { plots: [] };
  const plots: Plot[] = [];
  const ids = new Set<string>();
  for (const p of r.plots) {
    if (!p || !(p.data instanceof Float64Array) || p.data.length !== n || ids.has(p.id)) continue;
    const d = p.data;
    for (let i = 0; i < n; i++) if (d[i] === Infinity || d[i] === -Infinity) d[i] = NaN;
    ids.add(p.id);
    plots.push(p.colors && p.colors.length !== n ? { ...p, colors: undefined } : p);
  }
  const out: IndicatorResult = { plots };
  if (Array.isArray(r.hlines)) out.hlines = r.hlines.filter((h) => h && Number.isFinite(h.value));
  if (Array.isArray(r.fills)) out.fills = r.fills.filter((f) => f && ids.has(f.a) && ids.has(f.b));
  if (Array.isArray(r.shapes)) out.shapes = r.shapes;
  if (Array.isArray(r.barColors) && r.barColors.length === n) out.barColors = r.barColors;
  return out;
}

/**
 * Compute an indicator safely: merges `inputs` over the defaults, validates them (int/float clamped to min/max,
 * unknown select/source value -> default, wrong types -> default), runs `def.compute` and cleans up the result.
 * NEVER throws: any error yields `{ plots: [] }`.
 */
export function computeIndicator(def: IndicatorDef, c: CandleArrays, inputs?: Partial<InputValues>): IndicatorResult {
  try {
    const values = sanitizeInputs(def.inputs, inputs as Record<string, unknown> | undefined);
    return sanitizeResult(def.compute(c, values), c.length);
  } catch {
    return { plots: [] };
  }
}
