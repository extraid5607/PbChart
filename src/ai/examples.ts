// Hand-written example indicator scripts. They are (1) loaded into the editor from the AI Studio, (2) used as the few-shot examples
// in the LLM system prompt, and (3) run through the real script runner in examples.test.ts, so they can never drift out of date.
// They only use the documented API: indicator({...}), candles, inputs, ta.

export interface ExampleScript {
  id: string;
  title: string;
  /** one line for the picker */
  description: string;
  /** what a student could type to get something like this from the AI */
  prompt: string;
  code: string;
}

const RSI_COLOUR = `indicator({
  name: 'RSI (green above 50)',
  overlay: false,
  inputs: [
    { key: 'len', label: 'Length', type: 'int', default: 14, min: 2, max: 200 },
    { key: 'src', label: 'Source', type: 'source', default: 'close' },
  ],
  compute({ candles, inputs, ta }) {
    const rsi = ta.rsi(ta.source(candles, inputs.src), inputs.len);
    // one colour per bar: null where there is no value yet
    const colors = Array.from(rsi, (v) => (Number.isNaN(v) ? null : v >= 50 ? '#22c55e' : '#ef4444'));
    return {
      plots: [{ id: 'rsi', title: 'RSI', data: rsi, color: '#a855f7', colors, style: 'line', width: 2 }],
      hlines: [
        { value: 70, color: '#888888', style: 'dashed' },
        { value: 50, color: '#888888', style: 'dotted' },
        { value: 30, color: '#888888', style: 'dashed' },
      ],
    };
  },
});`;

const EMA_RIBBON = `indicator({
  name: 'EMA ribbon + crossovers',
  overlay: true,
  inputs: [
    { key: 'start', label: 'First length', type: 'int', default: 8, min: 2, max: 100 },
    { key: 'step', label: 'Step', type: 'int', default: 4, min: 1, max: 50 },
    { key: 'marks', label: 'Mark fast/slow crossovers', type: 'bool', default: true },
  ],
  compute({ candles, inputs, ta }) {
    const palette = ['#22d3ee', '#38bdf8', '#60a5fa', '#818cf8', '#a78bfa', '#c084fc'];
    const plots = palette.map((color, k) => {
      const len = inputs.start + k * inputs.step;
      return { id: 'e' + k, title: 'EMA ' + len, data: ta.ema(candles.c, len), color, style: 'line', width: 1 };
    });
    const shapes = [];
    if (inputs.marks) {
      const fast = plots[0].data;
      const slow = plots[plots.length - 1].data;
      const up = ta.crossover(fast, slow);
      const down = ta.crossunder(fast, slow);
      for (let i = 0; i < candles.length && shapes.length < 1000; i++) {
        if (up[i]) shapes.push({ kind: 'marker', t: candles.t[i], shape: 'arrowUp', position: 'belowBar', color: '#22c55e' });
        else if (down[i]) shapes.push({ kind: 'marker', t: candles.t[i], shape: 'arrowDown', position: 'aboveBar', color: '#ef4444' });
      }
    }
    return { plots, shapes };
  },
});`;

const BB_SQUEEZE = `indicator({
  name: 'Bollinger squeeze',
  overlay: true,
  inputs: [
    { key: 'len', label: 'Length', type: 'int', default: 20, min: 2, max: 200 },
    { key: 'mult', label: 'Multiplier', type: 'float', default: 2, min: 0.5, max: 5, step: 0.1 },
    { key: 'look', label: 'Squeeze = narrowest of last N bars', type: 'int', default: 100, min: 10, max: 500 },
  ],
  compute({ candles, inputs, ta }) {
    const b = ta.bb(candles.c, inputs.len, inputs.mult);
    const width = ta.div(ta.sub(b.upper, b.lower), b.basis); // band width relative to price
    const narrowest = ta.lowest(width, inputs.look);
    const shapes = [];
    for (let i = 1; i < candles.length && shapes.length < 1000; i++) {
      // first bar of each squeeze only: the width has just touched its N-bar low
      const now = width[i] <= narrowest[i];
      const before = width[i - 1] <= narrowest[i - 1];
      if (now && !before) shapes.push({ kind: 'marker', t: candles.t[i], shape: 'circle', position: 'aboveBar', color: '#f59e0b', text: 'SQZ' });
    }
    return {
      plots: [
        { id: 'upper', title: 'Upper', data: b.upper, color: '#60a5fa', style: 'line', width: 1 },
        { id: 'basis', title: 'Basis', data: b.basis, color: '#94a3b8', style: 'line', width: 1, lineStyle: 'dashed' },
        { id: 'lower', title: 'Lower', data: b.lower, color: '#60a5fa', style: 'line', width: 1 },
      ],
      fills: [{ a: 'upper', b: 'lower', up: 'rgba(96,165,250,0.08)' }],
      shapes,
    };
  },
});`;

const SUPERTREND_FLIPS = `indicator({
  name: 'Supertrend flips',
  overlay: true,
  inputs: [
    { key: 'len', label: 'ATR length', type: 'int', default: 10, min: 1, max: 100 },
    { key: 'mult', label: 'Multiplier', type: 'float', default: 3, min: 0.5, max: 10, step: 0.1 },
  ],
  compute({ candles, inputs, ta }) {
    const st = ta.supertrend(candles.h, candles.l, candles.c, inputs.len, inputs.mult);
    const colors = Array.from(st.dir, (d) => (d === 1 ? '#22c55e' : d === -1 ? '#ef4444' : null));
    const shapes = [];
    for (let i = 1; i < candles.length && shapes.length < 1000; i++) {
      if (st.dir[i] === 1 && st.dir[i - 1] === -1) shapes.push({ kind: 'marker', t: candles.t[i], shape: 'arrowUp', position: 'belowBar', color: '#22c55e', text: 'Buy' });
      if (st.dir[i] === -1 && st.dir[i - 1] === 1) shapes.push({ kind: 'marker', t: candles.t[i], shape: 'arrowDown', position: 'aboveBar', color: '#ef4444', text: 'Sell' });
    }
    return { plots: [{ id: 'st', title: 'Supertrend', data: st.line, color: '#22c55e', colors, style: 'line', width: 2 }], shapes };
  },
});`;

const VOLUME_SPIKES = `indicator({
  name: 'Volume spike labels',
  overlay: true,
  inputs: [
    { key: 'len', label: 'Average length', type: 'int', default: 20, min: 2, max: 200 },
    { key: 'mult', label: 'Spike = N x average', type: 'float', default: 2.5, min: 1.2, max: 10, step: 0.1 },
  ],
  compute({ candles, inputs, ta }) {
    const avg = ta.sma(candles.v, inputs.len);
    const shapes = [];
    // newest bars first, so the cap keeps the most recent spikes
    for (let i = candles.length - 1; i >= 0 && shapes.length < 300; i--) {
      if (candles.v[i] > inputs.mult * avg[i]) {
        shapes.push({ kind: 'label', t: candles.t[i], p: candles.h[i], text: (candles.v[i] / avg[i]).toFixed(1) + 'x', color: '#f8fafc', bg: '#7c3aed', position: 'above', size: 10 });
      }
    }
    return { plots: [], shapes };
  },
});`;

const PREV_DAY_LEVELS = `indicator({
  name: 'Previous day high / low',
  overlay: true,
  inputs: [{ key: 'days', label: 'Days to draw', type: 'int', default: 20, min: 1, max: 200 }],
  compute({ candles, inputs }) {
    // group bars into days in the chart's time zone
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: candles.tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    const days = [];
    let key = '';
    for (let i = 0; i < candles.length; i++) {
      const k = fmt.format(new Date(candles.t[i] * 1000));
      if (k !== key) {
        key = k;
        days.push({ start: candles.t[i], end: candles.t[i], hi: candles.h[i], lo: candles.l[i] });
      }
      const d = days[days.length - 1];
      d.end = candles.t[i];
      d.hi = Math.max(d.hi, candles.h[i]);
      d.lo = Math.min(d.lo, candles.l[i]);
    }
    const shapes = [];
    for (let k = Math.max(1, days.length - inputs.days); k < days.length; k++) {
      const prev = days[k - 1];
      const cur = days[k];
      const t2 = k === days.length - 1 ? null : cur.end; // today's line runs to the right edge
      shapes.push({ kind: 'line', t1: cur.start, p1: prev.hi, t2, p2: prev.hi, color: '#22c55e', width: 1, style: 'dashed' });
      shapes.push({ kind: 'line', t1: cur.start, p1: prev.lo, t2, p2: prev.lo, color: '#ef4444', width: 1, style: 'dashed' });
    }
    return { plots: [], shapes };
  },
});`;

export const EXAMPLES: ExampleScript[] = [
  { id: 'rsi-colour', title: 'RSI that turns green above 50', description: 'Per-bar line colours + level lines', prompt: 'RSI that is green above 50 and red below, with 30/50/70 lines', code: RSI_COLOUR },
  { id: 'ema-ribbon', title: 'EMA ribbon with crossover arrows', description: 'Six EMAs and fast/slow crossover markers', prompt: 'A ribbon of 6 EMAs and arrows where the fastest crosses the slowest', code: EMA_RIBBON },
  { id: 'bb-squeeze', title: 'Bollinger squeeze markers', description: 'Bands, a fill, and a marker when the bands are the narrowest in N bars', prompt: 'Bollinger Bands that mark a squeeze when the band width is the lowest of the last 100 bars', code: BB_SQUEEZE },
  { id: 'supertrend-flips', title: 'Supertrend flip arrows', description: 'Coloured Supertrend line with Buy/Sell arrows when the trend flips', prompt: 'Supertrend coloured green/red with Buy and Sell arrows on each flip', code: SUPERTREND_FLIPS },
  { id: 'volume-spikes', title: 'Volume spike labels', description: 'Labels like "3.2x" above bars with unusually high volume', prompt: 'Put a label above any candle whose volume is more than 2.5 times its 20-bar average', code: VOLUME_SPIKES },
  { id: 'prev-day', title: 'Previous day high/low lines', description: 'Dashed lines at yesterday\'s high and low, drawn across today', prompt: 'Draw yesterday\'s high and low as dashed lines across each trading day', code: PREV_DAY_LEVELS },
];

export function getExample(id: string): ExampleScript | undefined {
  return EXAMPLES.find((e) => e.id === id);
}
