// Input validation shared by registry.computeIndicator() and every built-in's compute().
// Pure functions, no imports other than types.

import type { InputDef, InputValues } from './types';

/** Valid values of an input of type 'source' (matches ta.source names). */
export const SOURCE_OPTIONS: string[] = ['open', 'high', 'low', 'close', 'hl2', 'hlc3', 'ohlc4', 'volume'];

/** Default value of every declared input. */
export function inputDefaults(defs: InputDef[]): InputValues {
  const out: InputValues = {};
  for (const d of defs) out[d.key] = d.default;
  return out;
}

function toNumber(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '') return Number(v);
  return NaN;
}

function clamp(n: number, min: number | undefined, max: number | undefined): number {
  if (min !== undefined && n < min) n = min;
  if (max !== undefined && n > max) n = max;
  return n;
}

const COLOR_RE = /^(#[0-9a-f]{3,8}|(rgb|hsl)a?\([0-9.,%\s/-]+\)|[a-z]{3,20})$/i;

/**
 * Merge `raw` over the declared defaults and validate each value against its definition:
 *  - int/float: coerced to a finite number (else default), rounded for int, clamped to [min,max]
 *  - bool: true/false (also 'true'/'false'/1/0), else default
 *  - select/source: must be one of `options` (source falls back to SOURCE_OPTIONS), else default
 *  - color: a CSS colour string (hex, rgb[a], hsl[a] or a plain name), else default
 * Keys that are not declared are dropped. Never throws.
 */
export function sanitizeInputs(defs: InputDef[], raw?: Record<string, unknown> | null): InputValues {
  const out: InputValues = {};
  const src = raw ?? {};
  for (const d of defs) {
    const v = Object.prototype.hasOwnProperty.call(src, d.key) ? src[d.key] : undefined;
    switch (d.type) {
      case 'int':
      case 'float': {
        const defNum = typeof d.default === 'number' ? d.default : 0;
        let n = toNumber(v);
        if (!Number.isFinite(n)) n = defNum;
        if (d.type === 'int') n = Math.round(n);
        out[d.key] = clamp(n, d.min, d.max);
        break;
      }
      case 'bool': {
        if (v === true || v === 'true' || v === 1) out[d.key] = true;
        else if (v === false || v === 'false' || v === 0) out[d.key] = false;
        else out[d.key] = typeof d.default === 'boolean' ? d.default : false;
        break;
      }
      case 'select':
      case 'source': {
        const opts = d.options ?? (d.type === 'source' ? SOURCE_OPTIONS : []);
        const s = typeof v === 'number' ? String(v) : v;
        out[d.key] = typeof s === 'string' && opts.includes(s) ? s : d.default;
        break;
      }
      case 'color': {
        out[d.key] = typeof v === 'string' && COLOR_RE.test(v.trim()) ? v.trim() : d.default;
        break;
      }
      default:
        out[d.key] = d.default;
    }
  }
  return out;
}
