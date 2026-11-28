// Shared helpers for the built-in indicator definitions: colours, input builders, plot builders.

import { sanitizeInputs, SOURCE_OPTIONS } from '../inputs';
import { ta } from '../ta';
import type { CandleArrays, IndicatorDef, IndicatorResult, InputDef, InputValues, Plot } from '../types';

/** Mid-saturation palette that reads on both dark and light backgrounds. */
export const COLOR = {
  blue: '#2962ff',
  amber: '#f59e0b',
  green: '#22c55e',
  red: '#ef4444',
  purple: '#a855f7',
  teal: '#14b8a6',
  grey: '#787b86',
  sky: '#38bdf8',
  orange: '#fb923c',
  pink: '#ec4899',
} as const;

/** '#rrggbb' + alpha -> 'rgba(r,g,b,a)' (used for fills and faded histogram bars). */
export function rgba(hex: string, alpha: number): string {
  const h = hex.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

export function intInput(key: string, label: string, def: number, min: number, max: number, step = 1): InputDef {
  return { key, label, type: 'int', default: def, min, max, step };
}

export function floatInput(key: string, label: string, def: number, min: number, max: number, step = 0.1): InputDef {
  return { key, label, type: 'float', default: def, min, max, step };
}

export function sourceInput(def = 'close', key = 'source', label = 'Source'): InputDef {
  return { key, label, type: 'source', default: def, options: SOURCE_OPTIONS };
}

export function selectInput(key: string, label: string, def: string, options: string[]): InputDef {
  return { key, label, type: 'select', default: def, options };
}

type SourceName = Parameters<typeof ta.source>[1];

/** Read a numeric input (already sanitised by `defineIndicator`). */
export function num(v: InputValues, key: string): number {
  return v[key] as number;
}

/** Price series chosen by the `source` input. */
export function src(c: CandleArrays, v: InputValues, key = 'source'): Float64Array {
  return ta.source(c, v[key] as SourceName);
}

export function linePlot(
  id: string,
  title: string,
  data: Float64Array,
  color: string,
  width = 2,
  extra: Partial<Plot> = {},
): Plot {
  return { id, title, data, color, style: 'line', width, ...extra };
}

export interface IndicatorSpec extends Omit<IndicatorDef, 'compute'> {
  /** Compute with already-validated inputs. Must be causal and return arrays of length c.length. */
  run(c: CandleArrays, v: InputValues): IndicatorResult;
}

/**
 * Build an IndicatorDef whose compute() validates its inputs first, so calling `def.compute(c, {})` directly
 * (without going through registry.computeIndicator) is just as safe.
 */
export function defineIndicator(spec: IndicatorSpec): IndicatorDef {
  const { run, ...meta } = spec;
  return {
    ...meta,
    compute(c: CandleArrays, inputs: InputValues): IndicatorResult {
      return run(c, sanitizeInputs(meta.inputs, inputs));
    },
  };
}
