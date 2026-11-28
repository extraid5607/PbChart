// "Smart Money Concepts" style overlay indicators: market structure (BOS/CHoCH), fair value gaps, order blocks, equal
// highs/lows and premium/discount zones. Original implementations of publicly described ideas — interpretations, not signals.
// All of them are CAUSAL (no repainting): a shape is created at the bar where it becomes known and only ever changes by
// getting its right edge (t2) filled in when price mitigates it.

import type { BoxShape, CandleArrays, IndicatorDef, IndicatorResult, InputDef, InputValues, LabelShape, LineShape, Shape } from '../indicators/types';
import { atr } from './helpers';
import { analyzeStructure, type StructureBreak } from './smcEngine';

const BULL = '#26a69a';
const BEAR = '#ef5350';
const bullFill = 'rgba(38,166,154,0.16)';
const bearFill = 'rgba(239,83,80,0.16)';
const NEUTRAL = '#9aa4b2';

const num = (v: InputValues[string] | undefined, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const flag = (v: InputValues[string] | undefined, d: boolean): boolean => (typeof v === 'boolean' ? v : d);

const swingInput: InputDef = { key: 'swingLen', label: 'Swing length', type: 'int', default: 5, min: 2, max: 30 };
const closeInput: InputDef = { key: 'useClose', label: 'Break needs a close', type: 'bool', default: true };

const empty = (shapes: Shape[]): IndicatorResult => ({ plots: [], shapes });

// ---------------------------------------------------------------------------------------------------------- structure
function structure(c: CandleArrays, inp: InputValues): IndicatorResult {
  const swingLen = num(inp.swingLen, 5);
  const showSwings = flag(inp.showSwings, true);
  const r = analyzeStructure(c, { swingLen, useClose: flag(inp.useClose, true) });
  const shapes: Shape[] = [];
  if (showSwings) {
    for (const p of r.pivots) {
      if (!p.label) continue;
      const bull = p.label === 'HH' || p.label === 'HL';
      shapes.push({ kind: 'label', t: c.t[p.idx], p: p.price, text: p.label, color: bull ? BULL : BEAR, position: p.kind === 'high' ? 'above' : 'below', size: 9 } satisfies LabelShape);
    }
  }
  for (const b of r.breaks) pushBreak(shapes, c, b);
  return empty(shapes);
}

function pushBreak(shapes: Shape[], c: CandleArrays, b: StructureBreak): void {
  const col = b.dir === 1 ? BULL : BEAR;
  const t1 = c.t[b.pivot.idx];
  const t2 = c.t[b.breakIdx];
  shapes.push({ kind: 'line', t1, p1: b.pivot.price, t2, p2: b.pivot.price, color: col, width: 1, style: b.type === 'BOS' ? 'dashed' : 'solid' } satisfies LineShape);
  // label centred on the line (nearest bar to the midpoint of the two times)
  const mid = Math.round((b.pivot.idx + b.breakIdx) / 2);
  shapes.push({ kind: 'label', t: c.t[mid], p: b.pivot.price, text: b.type, color: col, position: b.dir === 1 ? 'above' : 'below', size: 10 } satisfies LabelShape);
}

// ---------------------------------------------------------------------------------------------------------- FVG
function fvg(c: CandleArrays, inp: InputValues): IndicatorResult {
  const minPct = num(inp.minSize, 20);
  const showMit = flag(inp.showMitigated, false);
  const maxBoxes = Math.max(1, Math.floor(num(inp.maxBoxes, 20)));
  const a = atr(c, 14);
  const boxes: BoxShape[] = [];
  for (let i = 2; i < c.length; i++) {
    const bull = c.l[i] > c.h[i - 2];
    const bear = c.h[i] < c.l[i - 2];
    if (!bull && !bear) continue;
    const size = bull ? c.l[i] - c.h[i - 2] : c.l[i - 2] - c.h[i];
    const ref = a[i];
    if (!Number.isNaN(ref) && minPct > 0 && size < (minPct / 100) * ref) continue;
    if (Number.isNaN(ref) && minPct > 0) continue; // cannot size the gap yet
    const lo = bull ? c.h[i - 2] : c.h[i];
    const hi = bull ? c.l[i] : c.l[i - 2];
    let t2: number | null = null;
    for (let k = i + 1; k < c.length; k++) {
      // fully traded through: below the bottom for a bullish gap, above the top for a bearish one
      if (bull ? c.l[k] <= lo : c.h[k] >= hi) {
        t2 = c.t[k];
        break;
      }
    }
    if (t2 !== null && !showMit) continue;
    boxes.push({ kind: 'box', t1: c.t[i - 1], t2, p1: lo, p2: hi, fill: bull ? bullFill : bearFill, border: bull ? BULL : BEAR, text: 'FVG', textColor: bull ? BULL : BEAR });
  }
  return empty(boxes.slice(-maxBoxes));
}

// ---------------------------------------------------------------------------------------------------------- order blocks
function orderBlocks(c: CandleArrays, inp: InputValues): IndicatorResult {
  const showMit = flag(inp.showMitigated, false);
  const maxBoxes = Math.max(1, Math.floor(num(inp.maxBoxes, 10)));
  const r = analyzeStructure(c, { swingLen: num(inp.swingLen, 5), useClose: flag(inp.useClose, true) });
  const seen = new Set<string>();
  const boxes: BoxShape[] = [];
  for (const b of r.breaks) {
    const from = b.pivot.idx + 1;
    const to = b.breakIdx - 1;
    if (to < from) continue;
    // m = the extreme (lowest low for a bullish break, highest high for a bearish one) that launched the move
    let m = from;
    for (let k = from; k <= to; k++) if (b.dir === 1 ? c.l[k] < c.l[m] : c.h[k] > c.h[m]) m = k;
    // OB = the last opposite-coloured candle at or before that extreme
    let ob = -1;
    for (let k = m; k >= from; k--) {
      if (b.dir === 1 ? c.c[k] < c.o[k] : c.c[k] > c.o[k]) {
        ob = k;
        break;
      }
    }
    if (ob < 0) ob = m;
    const key = `${b.dir}:${ob}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const lo = c.l[ob];
    const hi = c.h[ob];
    let t2: number | null = null;
    for (let k = b.breakIdx + 1; k < c.length; k++) {
      // mitigated when a bar CLOSES through the far side of the block
      if (b.dir === 1 ? c.c[k] < lo : c.c[k] > hi) {
        t2 = c.t[k];
        break;
      }
    }
    if (t2 !== null && !showMit) continue;
    boxes.push({ kind: 'box', t1: c.t[ob], t2, p1: lo, p2: hi, fill: b.dir === 1 ? bullFill : bearFill, border: b.dir === 1 ? BULL : BEAR, text: 'OB', textColor: b.dir === 1 ? BULL : BEAR });
  }
  return empty(boxes.slice(-maxBoxes));
}

// ---------------------------------------------------------------------------------------------------------- EQH / EQL
function equalHL(c: CandleArrays, inp: InputValues): IndicatorResult {
  const tol = num(inp.tolerance, 0.1);
  const a = atr(c, 14);
  const r = analyzeStructure(c, { swingLen: num(inp.swingLen, 5), useClose: true });
  const shapes: Shape[] = [];
  let ph: (typeof r.pivots)[number] | null = null;
  let pl: (typeof r.pivots)[number] | null = null;
  for (const p of r.pivots) {
    const prev = p.kind === 'high' ? ph : pl;
    const ref = a[p.idx];
    if (prev && !Number.isNaN(ref) && Math.abs(p.price - prev.price) <= tol * ref) {
      const eq = p.kind === 'high';
      const col = eq ? BEAR : BULL;
      shapes.push({ kind: 'line', t1: c.t[prev.idx], p1: prev.price, t2: c.t[p.idx], p2: p.price, color: col, width: 1, style: 'dotted' } satisfies LineShape);
      shapes.push({ kind: 'label', t: c.t[Math.round((prev.idx + p.idx) / 2)], p: eq ? Math.max(prev.price, p.price) : Math.min(prev.price, p.price), text: eq ? 'EQH' : 'EQL', color: col, position: eq ? 'above' : 'below', size: 10 } satisfies LabelShape);
    }
    if (p.kind === 'high') ph = p;
    else pl = p;
  }
  return empty(shapes);
}

// ---------------------------------------------------------------------------------------------------------- premium / discount
function premiumDiscount(c: CandleArrays, inp: InputValues): IndicatorResult {
  const maxRanges = Math.max(1, Math.floor(num(inp.maxRanges, 1)));
  const r = analyzeStructure(c, { swingLen: num(inp.swingLen, 10), useClose: true });
  // a new range starts whenever the latest swing high or swing low changes (at its confirmation bar)
  const events = [...r.pivots].sort((x, y) => x.confirmedAt - y.confirmedAt || x.idx - y.idx);
  type Range = { hi: number; lo: number; hiIdx: number; loIdx: number; from: number; to: number | null };
  const ranges: Range[] = [];
  let hi: (typeof events)[number] | null = null;
  let lo: (typeof events)[number] | null = null;
  for (const p of events) {
    if (p.kind === 'high') hi = p;
    else lo = p;
    if (!hi || !lo || !(hi.price > lo.price)) continue;
    const open = ranges[ranges.length - 1];
    if (open && open.to === null) open.to = c.t[p.confirmedAt];
    ranges.push({ hi: hi.price, lo: lo.price, hiIdx: hi.idx, loIdx: lo.idx, from: Math.min(hi.idx, lo.idx), to: null });
  }
  const shapes: Shape[] = [];
  for (const g of ranges.slice(-maxRanges)) {
    const mid = (g.hi + g.lo) / 2;
    const t1 = c.t[g.from];
    shapes.push({ kind: 'box', t1, t2: g.to, p1: mid, p2: g.hi, fill: 'rgba(239,83,80,0.10)', text: 'Premium', textColor: BEAR } satisfies BoxShape);
    shapes.push({ kind: 'box', t1, t2: g.to, p1: g.lo, p2: mid, fill: 'rgba(38,166,154,0.10)', text: 'Discount', textColor: BULL } satisfies BoxShape);
    shapes.push({ kind: 'line', t1, p1: mid, t2: g.to, p2: mid, color: NEUTRAL, width: 1, style: 'dashed' } satisfies LineShape);
  }
  return empty(shapes);
}

export const SMC_INDICATORS: IndicatorDef[] = [
  {
    id: 'smc_structure',
    name: 'Market Structure (BOS / CHoCH)',
    shortName: 'Structure',
    group: 'Smart Money',
    overlay: true,
    description: 'Swing highs/lows (HH, HL, LH, LL) and breaks of structure: BOS continues the trend, CHoCH is the first break against it. Pivots are confirmed after the swing length — nothing repaints.',
    inputs: [swingInput, closeInput, { key: 'showSwings', label: 'Show HH/HL/LH/LL', type: 'bool', default: true }],
    compute: structure,
  },
  {
    id: 'smc_fvg',
    name: 'Fair Value Gaps',
    shortName: 'FVG',
    group: 'Smart Money',
    overlay: true,
    description: 'Three-candle imbalances (the middle candle left a gap). Boxes extend right until price trades fully through them.',
    inputs: [
      { key: 'minSize', label: 'Min size (% of ATR14)', type: 'float', default: 20, min: 0, max: 500, step: 5 },
      { key: 'showMitigated', label: 'Keep mitigated gaps', type: 'bool', default: false },
      { key: 'maxBoxes', label: 'Max boxes', type: 'int', default: 20, min: 1, max: 200 },
    ],
    compute: fvg,
  },
  {
    id: 'smc_ob',
    name: 'Order Blocks',
    shortName: 'OB',
    group: 'Smart Money',
    overlay: true,
    description: 'The last opposite candle before an impulsive move that breaks structure. Removed when a candle closes through the far side.',
    inputs: [swingInput, closeInput, { key: 'showMitigated', label: 'Keep mitigated blocks', type: 'bool', default: false }, { key: 'maxBoxes', label: 'Max boxes', type: 'int', default: 10, min: 1, max: 100 }],
    compute: orderBlocks,
  },
  {
    id: 'smc_eqhl',
    name: 'Equal Highs / Lows',
    shortName: 'EQH/EQL',
    group: 'Smart Money',
    overlay: true,
    description: 'Two consecutive swing highs (or lows) at almost the same price — resting liquidity. Tolerance is a multiple of ATR14.',
    inputs: [swingInput, { key: 'tolerance', label: 'Tolerance (× ATR14)', type: 'float', default: 0.1, min: 0.01, max: 1, step: 0.01 }],
    compute: equalHL,
  },
  {
    id: 'smc_premium_discount',
    name: 'Premium / Discount',
    shortName: 'P/D',
    group: 'Smart Money',
    overlay: true,
    description: 'Splits the range between the latest confirmed swing high and low at its midpoint: upper half premium, lower half discount.',
    inputs: [{ key: 'swingLen', label: 'Swing length', type: 'int', default: 10, min: 2, max: 50 }, { key: 'maxRanges', label: 'Ranges shown', type: 'int', default: 1, min: 1, max: 50 }],
    compute: premiumDiscount,
  },
];
