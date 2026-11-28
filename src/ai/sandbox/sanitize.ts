// Validation of what an indicator script registers (definition) and returns (result). The output is REBUILT field by field from
// an allow-list, so nothing but plain numbers, short strings and Float64Arrays ever reaches the chart. Runs inside the worker
// (to give the script author a precise error) and AGAIN on the main thread (the worker is not trusted).
// No imports besides types: this file is bundled into the worker.

import type { BoxShape, Fill, HLine, IndicatorResult, InputDef, InputType, LabelShape, LineShape, MarkerShape, Plot, PlotStyle, Shape } from '../../indicators/types';

export const LIMITS = { plots: 20, shapes: 2000, hlines: 20, inputs: 20, str: 100 } as const;

export class ScriptError extends Error {
  constructor(
    message: string,
    readonly line?: number,
  ) {
    super(message);
    this.name = 'ScriptError';
  }
}

const COLOR_RE = /^(#[0-9a-fA-F]{3,8}|rgba?\([0-9.,%\s/-]{5,60}\))$/;
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,30}$/;
const PLOT_STYLES: readonly PlotStyle[] = ['line', 'histogram', 'area', 'step', 'circles', 'cross'];
const LINE_STYLES = ['solid', 'dashed', 'dotted'] as const;
const INPUT_TYPES: readonly InputType[] = ['int', 'float', 'bool', 'select', 'color', 'source'];

type Rec = Record<string, unknown>;
const isObj = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

function text(v: unknown, fallback = '', max: number = LIMITS.str): string {
  const s = typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : fallback;
  return s.length > max ? s.slice(0, max) : s;
}

function color(v: unknown, where: string): string {
  if (typeof v === 'string' && COLOR_RE.test(v.trim())) return v.trim();
  throw new ScriptError(`${where} must be a colour like '#22c55e' or 'rgba(34,197,94,0.5)' (got ${typeof v === 'string' ? `'${text(v, '', 30)}'` : typeof v})`);
}

function optColor(v: unknown, where: string): string | undefined {
  return v === undefined || v === null ? undefined : color(v, where);
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : NaN;
}

function finiteOrUndef(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function oneOf<T extends string>(v: unknown, list: readonly T[], fallback: T): T {
  return typeof v === 'string' && (list as readonly string[]).includes(v) ? (v as T) : fallback;
}

/** Coerce an array-like of numbers into a fresh Float64Array (Infinity and non-numbers become NaN). */
function series(v: unknown, n: number, where: string): Float64Array {
  const isArr = Array.isArray(v) || v instanceof Float64Array || v instanceof Float32Array;
  if (!isArr) throw new ScriptError(`${where} must be an array of numbers (a ta.* result or a Float64Array), got ${v === null ? 'null' : typeof v}`);
  const src = v as ArrayLike<unknown>;
  if (src.length !== n) throw new ScriptError(`${where} must have ${n} values (one per candle), got ${src.length}`);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = num(src[i]);
  return out;
}

// ------------------------------------------------------------------ definition passed to indicator({...})

export interface Definition {
  name: string;
  overlay: boolean;
  inputs: InputDef[];
}

export function sanitizeDefinition(raw: unknown): Definition {
  if (!isObj(raw)) throw new ScriptError('indicator() needs an object: indicator({ name, overlay, inputs, compute })');
  if (typeof raw.compute !== 'function') throw new ScriptError('indicator({ ... }) needs a compute({ candles, inputs, ta }) function');
  const name = text(raw.name, 'Custom indicator', 60).trim() || 'Custom indicator';
  const inputs: InputDef[] = [];
  if (raw.inputs !== undefined && raw.inputs !== null) {
    if (!Array.isArray(raw.inputs)) throw new ScriptError('inputs must be an array like [{ key: "len", label: "Length", type: "int", default: 14 }]');
    if (raw.inputs.length > LIMITS.inputs) throw new ScriptError(`at most ${LIMITS.inputs} inputs are allowed (got ${raw.inputs.length})`);
    const seen = new Set<string>();
    raw.inputs.forEach((r: unknown, i: number) => {
      if (!isObj(r)) throw new ScriptError(`inputs[${i}] must be an object`);
      const key = typeof r.key === 'string' ? r.key : '';
      if (!KEY_RE.test(key)) throw new ScriptError(`inputs[${i}].key must be a plain identifier like "len" (letters, digits, _)`);
      if (seen.has(key)) throw new ScriptError(`inputs: duplicate key "${key}"`);
      seen.add(key);
      const type = oneOf<InputType>(r.type, INPUT_TYPES, typeof r.default === 'boolean' ? 'bool' : typeof r.default === 'string' ? 'select' : 'float');
      const options = Array.isArray(r.options) ? r.options.filter((o): o is string => typeof o === 'string').slice(0, 30).map((o) => text(o, '', 40)) : undefined;
      let def: number | boolean | string;
      if (type === 'bool') def = r.default === true;
      else if (type === 'int' || type === 'float') def = Number.isFinite(r.default) ? (r.default as number) : 0;
      else if (type === 'color') def = typeof r.default === 'string' && COLOR_RE.test(r.default.trim()) ? r.default.trim() : '#2962ff';
      else def = typeof r.default === 'string' ? text(r.default, '', 40) : (options?.[0] ?? 'close');
      const d: InputDef = { key, label: text(r.label, key, 40) || key, type, default: def };
      const min = finiteOrUndef(r.min);
      const max = finiteOrUndef(r.max);
      const step = finiteOrUndef(r.step);
      if (min !== undefined) d.min = min;
      if (max !== undefined) d.max = max;
      if (step !== undefined && step > 0) d.step = step;
      if (type === 'select') {
        if (!options || options.length === 0) throw new ScriptError(`inputs[${i}] ("${key}") is a select and needs options: ["a","b"]`);
        d.options = options;
        if (!options.includes(String(def))) d.default = options[0];
      }
      inputs.push(d);
    });
  }
  return { name, overlay: raw.overlay === true, inputs };
}

// ------------------------------------------------------------------ result returned by compute()

function sanitizePlots(rawPlots: unknown, n: number): Plot[] {
  if (rawPlots === undefined) return [];
  if (!Array.isArray(rawPlots)) throw new ScriptError('plots must be an array: plots: [{ id, title, data, color, style }]');
  if (rawPlots.length > LIMITS.plots) throw new ScriptError(`at most ${LIMITS.plots} plots are allowed (got ${rawPlots.length})`);
  const ids = new Set<string>();
  return rawPlots.map((p: unknown, i: number): Plot => {
    if (!isObj(p)) throw new ScriptError(`plots[${i}] must be an object`);
    const id = text(p.id, `p${i}`, 40) || `p${i}`;
    if (ids.has(id)) throw new ScriptError(`plots[${i}].id "${id}" is used twice`);
    ids.add(id);
    const out: Plot = {
      id,
      title: text(p.title, id, 60) || id,
      data: series(p.data, n, `plots[${i}].data`),
      color: color(p.color === undefined ? '#2962ff' : p.color, `plots[${i}].color`),
      style: oneOf(p.style, PLOT_STYLES, 'line'),
    };
    const w = finiteOrUndef(p.width);
    if (w !== undefined) out.width = Math.min(4, Math.max(1, Math.round(w)));
    if (p.lineStyle !== undefined) out.lineStyle = oneOf(p.lineStyle, LINE_STYLES, 'solid');
    const base = finiteOrUndef(p.base);
    if (base !== undefined) out.base = base;
    if (p.hidden === true) out.hidden = true;
    if (p.colors !== undefined && p.colors !== null) {
      if (!Array.isArray(p.colors) || p.colors.length !== n) throw new ScriptError(`plots[${i}].colors must have ${n} entries (one per candle; null = default colour), got ${Array.isArray(p.colors) ? p.colors.length : typeof p.colors}`);
      out.colors = p.colors.map((c: unknown, k: number) => (c === null || c === undefined ? null : color(c, `plots[${i}].colors[${k}]`)));
    }
    return out;
  });
}

function sanitizeShapes(raw: unknown): Shape[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ScriptError('shapes must be an array of { kind: "box" | "line" | "label" | "marker", ... }');
  if (raw.length > LIMITS.shapes) throw new ScriptError(`at most ${LIMITS.shapes} shapes are allowed (got ${raw.length})`);
  const out: Shape[] = [];
  raw.forEach((s: unknown, i: number) => {
    if (!isObj(s)) throw new ScriptError(`shapes[${i}] must be an object`);
    switch (s.kind) {
      case 'box': {
        const t1 = num(s.t1), p1 = num(s.p1), p2 = num(s.p2);
        const t2 = s.t2 === null || s.t2 === undefined ? null : num(s.t2);
        if (!Number.isFinite(t1) || !Number.isFinite(p1) || !Number.isFinite(p2) || (t2 !== null && !Number.isFinite(t2))) return; // cannot be drawn: skip
        const b: BoxShape = { kind: 'box', t1, t2, p1, p2, fill: color(s.fill, `shapes[${i}].fill`) };
        const border = optColor(s.border, `shapes[${i}].border`);
        if (border) b.border = border;
        if (typeof s.text === 'string') b.text = text(s.text);
        const tc = optColor(s.textColor, `shapes[${i}].textColor`);
        if (tc) b.textColor = tc;
        out.push(b);
        return;
      }
      case 'line': {
        const t1 = num(s.t1), p1 = num(s.p1), p2 = num(s.p2);
        const t2 = s.t2 === null || s.t2 === undefined ? null : num(s.t2);
        if (!Number.isFinite(t1) || !Number.isFinite(p1) || !Number.isFinite(p2) || (t2 !== null && !Number.isFinite(t2))) return;
        const l: LineShape = { kind: 'line', t1, p1, t2, p2, color: color(s.color, `shapes[${i}].color`) };
        const w = finiteOrUndef(s.width);
        if (w !== undefined) l.width = Math.min(4, Math.max(1, Math.round(w)));
        if (s.style !== undefined) l.style = oneOf(s.style, LINE_STYLES, 'solid');
        out.push(l);
        return;
      }
      case 'label': {
        const t = num(s.t), p = num(s.p);
        if (!Number.isFinite(t) || !Number.isFinite(p)) return;
        const l: LabelShape = { kind: 'label', t, p, text: text(s.text) };
        const c = optColor(s.color, `shapes[${i}].color`);
        if (c) l.color = c;
        const bg = optColor(s.bg, `shapes[${i}].bg`);
        if (bg) l.bg = bg;
        if (s.position !== undefined) l.position = oneOf(s.position, ['above', 'below', 'center', 'right'] as const, 'above');
        const sz = finiteOrUndef(s.size);
        if (sz !== undefined) l.size = Math.min(24, Math.max(8, Math.round(sz)));
        out.push(l);
        return;
      }
      case 'marker': {
        const t = num(s.t);
        if (!Number.isFinite(t)) return;
        const m: MarkerShape = {
          kind: 'marker',
          t,
          shape: oneOf(s.shape, ['arrowUp', 'arrowDown', 'circle', 'square'] as const, 'circle'),
          position: oneOf(s.position, ['aboveBar', 'belowBar'] as const, 'aboveBar'),
          color: color(s.color, `shapes[${i}].color`),
        };
        if (typeof s.text === 'string') m.text = text(s.text, '', 20);
        out.push(m);
        return;
      }
      default:
        throw new ScriptError(`shapes[${i}].kind must be "box", "line", "label" or "marker" (got ${typeof s.kind === 'string' ? `"${text(s.kind, '', 20)}"` : typeof s.kind})`);
    }
  });
  return out;
}

/** Validate and rebuild whatever compute() returned. `n` = number of candles. Throws ScriptError with a short, fixable message. */
export function sanitizeResult(raw: unknown, n: number, overlay = false): IndicatorResult {
  if (!isObj(raw)) throw new ScriptError('compute() must return an object like { plots: [{ id, title, data, color, style }] }');
  const plots = sanitizePlots(raw.plots, n);
  const out: IndicatorResult = { plots };
  if (raw.hlines !== undefined && raw.hlines !== null) {
    if (!Array.isArray(raw.hlines)) throw new ScriptError('hlines must be an array like [{ value: 70, color: "#888", style: "dashed" }]');
    if (raw.hlines.length > LIMITS.hlines) throw new ScriptError(`at most ${LIMITS.hlines} hlines are allowed (got ${raw.hlines.length})`);
    out.hlines = raw.hlines.map((h: unknown, i: number): HLine => {
      if (!isObj(h) || !Number.isFinite(h.value)) throw new ScriptError(`hlines[${i}].value must be a finite number`);
      const l: HLine = { value: h.value as number };
      const c = optColor(h.color, `hlines[${i}].color`);
      if (c) l.color = c;
      if (h.style !== undefined) l.style = oneOf(h.style, LINE_STYLES, 'solid');
      if (typeof h.title === 'string') l.title = text(h.title, '', 40);
      return l;
    });
  }
  if (raw.fills !== undefined && raw.fills !== null) {
    if (!Array.isArray(raw.fills)) throw new ScriptError('fills must be an array like [{ a: "upper", b: "lower", up: "rgba(41,98,255,0.1)" }]');
    const ids = new Set(plots.map((p) => p.id));
    out.fills = raw.fills.slice(0, LIMITS.plots).map((f: unknown, i: number): Fill => {
      if (!isObj(f) || typeof f.a !== 'string' || typeof f.b !== 'string') throw new ScriptError(`fills[${i}] needs plot ids a and b`);
      if (!ids.has(f.a) || !ids.has(f.b)) throw new ScriptError(`fills[${i}] refers to a plot id that does not exist ("${text(f.a, '', 20)}", "${text(f.b, '', 20)}")`);
      const fill: Fill = { a: f.a, b: f.b, up: color(f.up, `fills[${i}].up`) };
      const down = optColor(f.down, `fills[${i}].down`);
      if (down) fill.down = down;
      return fill;
    });
  }
  const shapes = sanitizeShapes(raw.shapes);
  if (shapes.length) out.shapes = shapes;
  if (raw.barColors !== undefined && raw.barColors !== null) {
    if (!overlay) throw new ScriptError('barColors only works when overlay: true (it recolours the price candles)');
    if (!Array.isArray(raw.barColors) || raw.barColors.length !== n) throw new ScriptError(`barColors must have ${n} entries (one per candle; null = unchanged), got ${Array.isArray(raw.barColors) ? raw.barColors.length : typeof raw.barColors}`);
    out.barColors = raw.barColors.map((c: unknown, k: number) => (c === null || c === undefined ? null : color(c, `barColors[${k}]`)));
  }
  return out;
}

/** ArrayBuffers of a sanitized result, for a zero-copy postMessage transfer. */
export function transferables(r: IndicatorResult): ArrayBuffer[] {
  return r.plots.map((p) => p.data.buffer as ArrayBuffer);
}

/** Line number (1-based, relative to the user's source) from a V8 stack of code run through `new Function`. */
export function errorLine(e: unknown, headerLines = 2): number | undefined {
  const stack = isObj(e) && typeof e.stack === 'string' ? e.stack : '';
  const m = /<anonymous>:(\d+):\d+/.exec(stack) ?? /eval[^\n]*:(\d+):\d+\)/.exec(stack);
  if (!m) return undefined;
  const line = Number(m[1]) - headerLines;
  return line >= 1 ? line : undefined;
}
