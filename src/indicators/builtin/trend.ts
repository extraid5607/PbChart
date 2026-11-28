// Trend / overlay indicators (drawn on the price pane).

import { localDayIndexer, ta } from '../ta';
import type { IndicatorDef, MarkerShape, Plot } from '../types';
import { COLOR, defineIndicator, floatInput, intInput, linePlot, num, rgba, selectInput, sourceInput, src } from './util';

type S = Float64Array;

function movingAverage(
  id: string,
  name: string,
  shortName: string,
  description: string,
  defLen: number,
  color: string,
  fn: (x: S, len: number) => S,
): IndicatorDef {
  return defineIndicator({
    id,
    name,
    shortName,
    group: 'Trend',
    overlay: true,
    description,
    inputs: [intInput('length', 'Length', defLen, 1, 1000), sourceInput('close')],
    run(c, v) {
      const len = num(v, 'length');
      return { plots: [linePlot('ma', `${shortName} ${len}`, fn(src(c, v), len), color)] };
    },
  });
}

const sma = movingAverage('sma', 'Simple Moving Average', 'SMA', 'Arithmetic mean of the last N values.', 20, COLOR.blue, ta.sma);
const ema = movingAverage('ema', 'Exponential Moving Average', 'EMA', 'Exponentially weighted average (alpha = 2/(N+1)), seeded with an SMA.', 20, COLOR.amber, ta.ema);
const wma = movingAverage('wma', 'Weighted Moving Average', 'WMA', 'Linearly weighted average: the newest bar counts N times, the oldest once.', 20, COLOR.purple, ta.wma);
const hma = movingAverage('hma', 'Hull Moving Average', 'HMA', 'Low-lag smoothing: WMA(2*WMA(N/2) - WMA(N), sqrt(N)).', 21, COLOR.teal, ta.hma);

const vwma = defineIndicator({
  id: 'vwma',
  name: 'Volume Weighted Moving Average',
  shortName: 'VWMA',
  group: 'Trend',
  overlay: true,
  description: 'Moving average where each bar is weighted by its volume.',
  inputs: [intInput('length', 'Length', 20, 1, 1000), sourceInput('close')],
  run(c, v) {
    const len = num(v, 'length');
    return { plots: [linePlot('ma', `VWMA ${len}`, ta.vwma(src(c, v), c.v, len), COLOR.pink)] };
  },
});

const vwap = defineIndicator({
  id: 'vwap',
  name: 'VWAP (session)',
  shortName: 'VWAP',
  group: 'Trend',
  overlay: true,
  description: 'Volume-weighted average price of (H+L+C)/3, restarting at the first bar of each local day of the symbol.',
  inputs: [],
  run(c) {
    return { plots: [linePlot('vwap', 'VWAP', ta.vwap(c.t, c.h, c.l, c.c, c.v, c.tz), COLOR.amber)] };
  },
});

const bbands = defineIndicator({
  id: 'bbands',
  name: 'Bollinger Bands',
  shortName: 'BB',
  group: 'Trend',
  overlay: true,
  description: 'SMA basis with bands at +/- N population standard deviations.',
  inputs: [intInput('length', 'Length', 20, 1, 500), floatInput('mult', 'StdDev multiplier', 2, 0.1, 10), sourceInput('close')],
  run(c, v) {
    const b = ta.bb(src(c, v), num(v, 'length'), num(v, 'mult'));
    return {
      plots: [
        linePlot('basis', 'Basis', b.basis, COLOR.amber, 1),
        linePlot('upper', 'Upper', b.upper, COLOR.blue, 1),
        linePlot('lower', 'Lower', b.lower, COLOR.blue, 1),
      ],
      fills: [{ a: 'upper', b: 'lower', up: rgba(COLOR.blue, 0.08) }],
    };
  },
});

const keltner = defineIndicator({
  id: 'keltner',
  name: 'Keltner Channels',
  shortName: 'KC',
  group: 'Trend',
  overlay: true,
  description: 'EMA basis with bands at +/- N x ATR.',
  inputs: [
    intInput('length', 'EMA length', 20, 1, 500),
    intInput('atrLength', 'ATR length', 10, 1, 500),
    floatInput('mult', 'ATR multiplier', 2, 0.1, 20),
    sourceInput('close'),
  ],
  run(c, v) {
    const basis = ta.ema(src(c, v), num(v, 'length'));
    const a = ta.atr(c.h, c.l, c.c, num(v, 'atrLength'));
    const m = num(v, 'mult');
    const upper = new Float64Array(c.length);
    const lower = new Float64Array(c.length);
    for (let i = 0; i < c.length; i++) {
      upper[i] = basis[i] + m * a[i];
      lower[i] = basis[i] - m * a[i];
    }
    return {
      plots: [
        linePlot('basis', 'Basis', basis, COLOR.amber, 1),
        linePlot('upper', 'Upper', upper, COLOR.purple, 1),
        linePlot('lower', 'Lower', lower, COLOR.purple, 1),
      ],
      fills: [{ a: 'upper', b: 'lower', up: rgba(COLOR.purple, 0.08) }],
    };
  },
});

const donchian = defineIndicator({
  id: 'donchian',
  name: 'Donchian Channels',
  shortName: 'DC',
  group: 'Trend',
  overlay: true,
  description: 'Highest high / lowest low of the last N bars (current bar included) and their midpoint.',
  inputs: [intInput('length', 'Length', 20, 1, 500)],
  run(c, v) {
    const len = num(v, 'length');
    const upper = ta.highest(c.h, len);
    const lower = ta.lowest(c.l, len);
    const basis = new Float64Array(c.length);
    for (let i = 0; i < c.length; i++) basis[i] = (upper[i] + lower[i]) / 2;
    return {
      plots: [
        linePlot('upper', 'Upper', upper, COLOR.blue, 1),
        linePlot('lower', 'Lower', lower, COLOR.blue, 1),
        linePlot('basis', 'Basis', basis, COLOR.amber, 1, { lineStyle: 'dashed' }),
      ],
      fills: [{ a: 'upper', b: 'lower', up: rgba(COLOR.blue, 0.06) }],
    };
  },
});

/** shift a series forward by `d` bars (out[i] = x[i-d]); NaN for the first d bars. Causal. */
function shiftForward(x: S, d: number): S {
  if (d <= 0) return x;
  const out = new Float64Array(x.length).fill(NaN);
  for (let i = d; i < x.length; i++) out[i] = x[i - d];
  return out;
}

const ichimoku = defineIndicator({
  id: 'ichimoku',
  name: 'Ichimoku Cloud',
  shortName: 'Ichimoku',
  group: 'Trend',
  overlay: true,
  description:
    'Tenkan, Kijun and Senkou A/B. By default the cloud is NOT displaced forward (arrays cannot extend past the last bar); ' +
    'set Displacement (e.g. 26) to draw it shifted forward inside the loaded history. The Chikou span is omitted: it needs future bars.',
  inputs: [
    intInput('tenkan', 'Tenkan length', 9, 1, 200),
    intInput('kijun', 'Kijun length', 26, 1, 200),
    intInput('senkouB', 'Senkou B length', 52, 1, 400),
    intInput('displacement', 'Displacement (0 = not displaced)', 0, 0, 100),
  ],
  run(c, v) {
    const mid = (len: number): S => {
      const hh = ta.highest(c.h, len);
      const ll = ta.lowest(c.l, len);
      const out = new Float64Array(c.length);
      for (let i = 0; i < c.length; i++) out[i] = (hh[i] + ll[i]) / 2;
      return out;
    };
    const tenkan = mid(num(v, 'tenkan'));
    const kijun = mid(num(v, 'kijun'));
    const rawA = new Float64Array(c.length);
    for (let i = 0; i < c.length; i++) rawA[i] = (tenkan[i] + kijun[i]) / 2;
    const rawB = mid(num(v, 'senkouB'));
    const d = num(v, 'displacement');
    const suffix = d === 0 ? ' (not displaced)' : '';
    return {
      plots: [
        linePlot('tenkan', 'Tenkan', tenkan, COLOR.blue, 1),
        linePlot('kijun', 'Kijun', kijun, COLOR.amber, 1),
        linePlot('senkouA', `Senkou A${suffix}`, shiftForward(rawA, d), COLOR.green, 1),
        linePlot('senkouB', `Senkou B${suffix}`, shiftForward(rawB, d), COLOR.red, 1),
      ],
      fills: [{ a: 'senkouA', b: 'senkouB', up: rgba(COLOR.green, 0.14), down: rgba(COLOR.red, 0.14) }],
    };
  },
});

const supertrend = defineIndicator({
  id: 'supertrend',
  name: 'SuperTrend',
  shortName: 'ST',
  group: 'Trend',
  overlay: true,
  description: 'ATR-based trailing stop that flips when price closes through it (green = up-trend, red = down-trend).',
  inputs: [intInput('length', 'ATR length', 10, 1, 200), floatInput('mult', 'ATR multiplier', 3, 0.1, 20)],
  run(c, v) {
    const st = ta.supertrend(c.h, c.l, c.c, num(v, 'length'), num(v, 'mult'));
    const up = new Float64Array(c.length).fill(NaN);
    const down = new Float64Array(c.length).fill(NaN);
    for (let i = 0; i < c.length; i++) {
      if (st.dir[i] === 1) up[i] = st.line[i];
      else if (st.dir[i] === -1) down[i] = st.line[i];
    }
    return {
      plots: [linePlot('up', 'Up trend', up, COLOR.green, 2), linePlot('down', 'Down trend', down, COLOR.red, 2)],
    };
  },
});

/**
 * Parabolic SAR (Wilder). Initial trend from the first two valid bars (close up => long, SAR = previous low, EP = high).
 * Each bar: SAR += AF*(EP-SAR); a trend flip happens when price pierces the SAR (SAR then jumps to the old EP, AF resets);
 * otherwise EP/AF are extended on a new extreme; finally SAR may not enter the previous two bars' range.
 * UNVERIFIED: order of the penetration check vs the two-bar clamp and the init bar follow the commonly published
 * TradingView behaviour as recalled from memory; after the first reversal the state no longer depends on the init.
 * dir: 1 = long (SAR below price), -1 = short.
 */
export function parabolicSar(h: S, l: S, c: S, start: number, inc: number, maxAf: number): { sar: S; dir: S } {
  const n = c.length;
  const sar = new Float64Array(n).fill(NaN);
  const dir = new Float64Array(n).fill(NaN);
  const ok = (i: number) => i >= 0 && Number.isFinite(h[i]) && Number.isFinite(l[i]) && Number.isFinite(c[i]);
  let init = false;
  let up = false;
  let s = 0;
  let ep = 0;
  let af = start;
  for (let i = 0; i < n; i++) {
    if (!ok(i)) {
      init = false;
      continue;
    }
    let first = false;
    if (!init) {
      if (!ok(i - 1)) continue; // need two consecutive valid bars
      up = c[i] > c[i - 1];
      s = up ? l[i - 1] : h[i - 1];
      ep = up ? h[i] : l[i];
      af = start;
      init = true;
      first = true;
    }
    s = s + af * (ep - s);
    let flipped = false;
    if (up) {
      if (s > l[i]) {
        flipped = true;
        up = false;
        s = Math.max(h[i], ep);
        ep = l[i];
        af = start;
      }
    } else if (s < h[i]) {
      flipped = true;
      up = true;
      s = Math.min(l[i], ep);
      ep = h[i];
      af = start;
    }
    if (!first && !flipped) {
      if (up) {
        if (h[i] > ep) {
          ep = h[i];
          af = Math.min(af + inc, maxAf);
        }
      } else if (l[i] < ep) {
        ep = l[i];
        af = Math.min(af + inc, maxAf);
      }
    }
    if (up) {
      s = Math.min(s, l[i - 1]);
      if (ok(i - 2)) s = Math.min(s, l[i - 2]);
    } else {
      s = Math.max(s, h[i - 1]);
      if (ok(i - 2)) s = Math.max(s, h[i - 2]);
    }
    sar[i] = s;
    dir[i] = up ? 1 : -1;
  }
  return { sar, dir };
}

const psar = defineIndicator({
  id: 'psar',
  name: 'Parabolic SAR',
  shortName: 'PSAR',
  group: 'Trend',
  overlay: true,
  description: 'Wilder stop-and-reverse dots: green below price in an up-trend, red above in a down-trend.',
  inputs: [
    floatInput('start', 'Start AF', 0.02, 0.001, 1, 0.001),
    floatInput('increment', 'Increment', 0.02, 0.001, 1, 0.001),
    floatInput('max', 'Max AF', 0.2, 0.01, 1, 0.01),
  ],
  run(c, v) {
    const start = num(v, 'start');
    const maxAf = Math.max(num(v, 'max'), start); // AF can never start above its cap
    const r = parabolicSar(c.h, c.l, c.c, start, num(v, 'increment'), maxAf);
    const colors: (string | null)[] = new Array(c.length);
    for (let i = 0; i < c.length; i++) colors[i] = r.dir[i] === 1 ? COLOR.green : r.dir[i] === -1 ? COLOR.red : null;
    return { plots: [{ id: 'sar', title: 'SAR', data: r.sar, color: COLOR.blue, style: 'circles', width: 2, colors }] };
  },
});

const maCross = defineIndicator({
  id: 'ma_cross',
  name: 'MA Cross',
  shortName: 'MA Cross',
  group: 'Trend',
  overlay: true,
  description: 'Fast and slow moving averages with arrows where the fast one crosses above (green) or below (red) the slow one.',
  inputs: [
    intInput('fast', 'Fast length', 9, 1, 500),
    intInput('slow', 'Slow length', 21, 1, 1000),
    selectInput('maType', 'MA type', 'EMA', ['EMA', 'SMA']),
    sourceInput('close'),
  ],
  run(c, v) {
    const x = src(c, v);
    const fn = v.maType === 'SMA' ? ta.sma : ta.ema;
    const fast = fn(x, num(v, 'fast'));
    const slow = fn(x, num(v, 'slow'));
    const upX = ta.crossover(fast, slow);
    const dnX = ta.crossunder(fast, slow);
    const shapes: MarkerShape[] = [];
    for (let i = 0; i < c.length; i++) {
      if (upX[i]) shapes.push({ kind: 'marker', t: c.t[i], shape: 'arrowUp', position: 'belowBar', color: COLOR.green });
      else if (dnX[i]) shapes.push({ kind: 'marker', t: c.t[i], shape: 'arrowDown', position: 'aboveBar', color: COLOR.red });
    }
    const plots: Plot[] = [
      linePlot('fast', `Fast ${num(v, 'fast')}`, fast, COLOR.blue),
      linePlot('slow', `Slow ${num(v, 'slow')}`, slow, COLOR.amber),
    ];
    return { plots, shapes };
  },
});

const dema = defineIndicator({
  id: 'dema',
  name: 'Double EMA (DEMA)',
  shortName: 'DEMA',
  group: 'Trend',
  overlay: true,
  description: 'Double Exponential Moving Average (2*EMA - EMA(EMA)) for reduced lag.',
  inputs: [intInput('length', 'Length', 20, 1, 500), sourceInput('close')],
  run(c, v) {
    const len = num(v, 'length');
    const e1 = ta.ema(src(c, v), len);
    const e2 = ta.ema(e1, len);
    const out = new Float64Array(c.length);
    for (let i = 0; i < c.length; i++) {
      out[i] = Number.isFinite(e1[i]) && Number.isFinite(e2[i]) ? 2 * e1[i] - e2[i] : NaN;
    }
    return { plots: [linePlot('dema', `DEMA ${len}`, out, COLOR.blue)] };
  },
});

const tema = defineIndicator({
  id: 'tema',
  name: 'Triple EMA (TEMA)',
  shortName: 'TEMA',
  group: 'Trend',
  overlay: true,
  description: 'Triple Exponential Moving Average (3*EMA1 - 3*EMA2 + EMA3) tracking price closely.',
  inputs: [intInput('length', 'Length', 20, 1, 500), sourceInput('close')],
  run(c, v) {
    const len = num(v, 'length');
    const e1 = ta.ema(src(c, v), len);
    const e2 = ta.ema(e1, len);
    const e3 = ta.ema(e2, len);
    const out = new Float64Array(c.length);
    for (let i = 0; i < c.length; i++) {
      out[i] = Number.isFinite(e1[i]) && Number.isFinite(e2[i]) && Number.isFinite(e3[i])
        ? 3 * e1[i] - 3 * e2[i] + e3[i]
        : NaN;
    }
    return { plots: [linePlot('tema', `TEMA ${len}`, out, COLOR.teal)] };
  },
});

const linregChannel = defineIndicator({
  id: 'linreg_channel',
  name: 'Linear Regression Channel',
  shortName: 'LinReg Ch',
  group: 'Trend',
  overlay: true,
  description: 'Rolling least-squares regression midline with upper and lower standard deviation bands.',
  inputs: [
    intInput('length', 'Length', 50, 2, 500),
    floatInput('mult', 'Deviation Multiplier', 2.0, 0.1, 10, 0.1),
    sourceInput('close'),
  ],
  run(c, v) {
    const len = num(v, 'length');
    const mult = num(v, 'mult');
    const s = src(c, v);
    const w = ta.wma(s, len);
    const m = ta.sma(s, len);
    const dev = ta.stdev(s, len);
    const mid = new Float64Array(c.length);
    const upper = new Float64Array(c.length);
    const lower = new Float64Array(c.length);
    for (let i = 0; i < c.length; i++) {
      if (Number.isFinite(w[i]) && Number.isFinite(m[i]) && Number.isFinite(dev[i])) {
        const reg = 3 * w[i] - 2 * m[i];
        mid[i] = reg;
        upper[i] = reg + mult * dev[i];
        lower[i] = reg - mult * dev[i];
      } else {
        mid[i] = NaN;
        upper[i] = NaN;
        lower[i] = NaN;
      }
    }
    return {
      plots: [
        linePlot('upper', 'Upper', upper, COLOR.sky, 1),
        linePlot('mid', 'Basis', mid, COLOR.amber, 1, { lineStyle: 'dashed' }),
        linePlot('lower', 'Lower', lower, COLOR.sky, 1),
      ],
      fills: [{ a: 'upper', b: 'lower', up: rgba('#38bdf8', 0.08) }],
    };
  },
});

function shiftSeries(srcArr: Float64Array, offset: number): Float64Array {
  const n = srcArr.length;
  const out = new Float64Array(n);
  out.fill(NaN);
  const k = Math.max(0, Math.floor(offset));
  for (let i = k; i < n; i++) out[i] = srcArr[i - k];
  return out;
}

const alligator = defineIndicator({
  id: 'alligator',
  name: 'Williams Alligator',
  shortName: 'Alligator',
  group: 'Trend',
  overlay: true,
  description: 'Three causal forward-shifted smoothed averages (Jaw, Teeth, Lips) showing sleep vs trend phases.',
  inputs: [
    intInput('jaw', 'Jaw Length', 13, 1, 200),
    intInput('jawOffset', 'Jaw Offset', 8, 0, 50),
    intInput('teeth', 'Teeth Length', 8, 1, 200),
    intInput('teethOffset', 'Teeth Offset', 5, 0, 50),
    intInput('lips', 'Lips Length', 5, 1, 200),
    intInput('lipsOffset', 'Lips Offset', 3, 0, 50),
  ],
  run(c, v) {
    const hl2 = new Float64Array(c.length);
    for (let i = 0; i < c.length; i++) {
      hl2[i] = Number.isFinite(c.h[i]) && Number.isFinite(c.l[i]) ? (c.h[i] + c.l[i]) / 2 : NaN;
    }
    const jaw = shiftSeries(ta.rma(hl2, num(v, 'jaw')), num(v, 'jawOffset'));
    const teeth = shiftSeries(ta.rma(hl2, num(v, 'teeth')), num(v, 'teethOffset'));
    const lips = shiftSeries(ta.rma(hl2, num(v, 'lips')), num(v, 'lipsOffset'));
    return {
      plots: [
        linePlot('jaw', 'Jaw', jaw, COLOR.blue),
        linePlot('teeth', 'Teeth', teeth, COLOR.red),
        linePlot('lips', 'Lips', lips, COLOR.green),
      ],
    };
  },
});

const gmma = defineIndicator({
  id: 'gmma',
  name: 'Guppy Multiple Moving Average',
  shortName: 'GMMA',
  group: 'Trend',
  overlay: true,
  description: 'Short-term trader EMAs (3-15) and long-term investor EMAs (30-60) to reveal trend alignment.',
  inputs: [sourceInput('close')],
  run(c, v) {
    const s = src(c, v);
    const shortPeriods = [3, 5, 8, 10, 12, 15];
    const longPeriods = [30, 35, 40, 45, 50, 60];
    const plots: Plot[] = [
      ...shortPeriods.map((p, idx) => linePlot(`s${p}`, `Short ${p}`, ta.ema(s, p), idx === 0 ? COLOR.sky : rgba('#38bdf8', 0.65), 1)),
      ...longPeriods.map((p, idx) => linePlot(`l${p}`, `Long ${p}`, ta.ema(s, p), idx === longPeriods.length - 1 ? COLOR.orange : rgba('#f97316', 0.65), 1)),
    ];
    return { plots };
  },
});

const emaRibbon = defineIndicator({
  id: 'ema_ribbon',
  name: 'EMA Ribbon',
  shortName: 'EMA Ribbon',
  group: 'Trend',
  overlay: true,
  description: 'Five stacked exponential moving averages (default 8/13/21/34/55) visualizing intraday trend expansion.',
  inputs: [
    intInput('p1', 'EMA 1', 8, 1, 500),
    intInput('p2', 'EMA 2', 13, 1, 500),
    intInput('p3', 'EMA 3', 21, 1, 500),
    intInput('p4', 'EMA 4', 34, 1, 500),
    intInput('p5', 'EMA 5', 55, 1, 500),
    sourceInput('close'),
  ],
  run(c, v) {
    const s = src(c, v);
    const specs: Array<[string, string, number]> = [
      ['e1', COLOR.teal, num(v, 'p1')],
      ['e2', COLOR.green, num(v, 'p2')],
      ['e3', COLOR.amber, num(v, 'p3')],
      ['e4', COLOR.orange, num(v, 'p4')],
      ['e5', COLOR.red, num(v, 'p5')],
    ];
    return {
      plots: specs.map(([id, color, len]) => linePlot(id, `EMA ${len}`, ta.ema(s, len), color, 1)),
    };
  },
});

const chandeKroll = defineIndicator({
  id: 'chande_kroll',
  name: 'Chande Kroll Stop',
  shortName: 'CK Stop',
  group: 'Trend',
  overlay: true,
  description: 'ATR-based trailing long and short stop-loss bands over recent highs and lows.',
  inputs: [
    intInput('p', 'ATR Period (P)', 10, 1, 200),
    floatInput('x', 'ATR Multiplier (x)', 1.0, 0.1, 10, 0.1),
    intInput('q', 'Stop Period (Q)', 9, 1, 200),
  ],
  run(c, v) {
    const p = num(v, 'p');
    const x = num(v, 'x');
    const q = num(v, 'q');
    const atrArr = ta.atr(c.h, c.l, c.c, p);
    const hiP = ta.highest(c.h, p);
    const loP = ta.lowest(c.l, p);
    const firstHi = new Float64Array(c.length);
    const firstLo = new Float64Array(c.length);
    for (let i = 0; i < c.length; i++) {
      firstHi[i] = Number.isFinite(hiP[i]) && Number.isFinite(atrArr[i]) ? hiP[i] - x * atrArr[i] : NaN;
      firstLo[i] = Number.isFinite(loP[i]) && Number.isFinite(atrArr[i]) ? loP[i] + x * atrArr[i] : NaN;
    }
    const stopShort = ta.highest(firstHi, q);
    const stopLong = ta.lowest(firstLo, q);
    return {
      plots: [
        linePlot('stop_short', 'Short Stop', stopShort, COLOR.red),
        linePlot('stop_long', 'Long Stop', stopLong, COLOR.green),
      ],
    };
  },
});

function computeDailyHLC(t: Float64Array, h: Float64Array, l: Float64Array, c: Float64Array, tz: string) {
  const n = t.length;
  const prevH = new Float64Array(n).fill(NaN);
  const prevL = new Float64Array(n).fill(NaN);
  const prevC = new Float64Array(n).fill(NaN);
  if (n === 0) return { prevH, prevL, prevC };

  const dayOf = localDayIndexer(tz);
  let curDay = NaN;
  let dayH = -Infinity;
  let dayL = Infinity;
  let dayC = NaN;
  let lastH = NaN;
  let lastL = NaN;
  let lastC = NaN;

  for (let i = 0; i < n; i++) {
    const d = dayOf(t[i]);
    if (d !== curDay) {
      if (!Number.isNaN(curDay) && Number.isFinite(dayH) && Number.isFinite(dayL) && Number.isFinite(dayC)) {
        lastH = dayH;
        lastL = dayL;
        lastC = dayC;
      }
      curDay = d;
      dayH = -Infinity;
      dayL = Infinity;
      dayC = NaN;
    }
    prevH[i] = lastH;
    prevL[i] = lastL;
    prevC[i] = lastC;
    if (Number.isFinite(h[i]) && Number.isFinite(l[i]) && Number.isFinite(c[i])) {
      if (h[i] > dayH) dayH = h[i];
      if (l[i] < dayL) dayL = l[i];
      dayC = c[i];
    }
  }
  return { prevH, prevL, prevC };
}

const pivotStandard = defineIndicator({
  id: 'pivot_standard',
  name: 'Pivot Points Standard',
  shortName: 'Pivots',
  group: 'Trend',
  overlay: true,
  description: 'Classic daily floor pivot (P) and support/resistance levels (S1-S3, R1-R3) from prior session.',
  inputs: [],
  run(c) {
    const { prevH, prevL, prevC } = computeDailyHLC(c.t, c.h, c.l, c.c, c.tz);
    const n = c.length;
    const p = new Float64Array(n).fill(NaN);
    const r1 = new Float64Array(n).fill(NaN);
    const s1 = new Float64Array(n).fill(NaN);
    const r2 = new Float64Array(n).fill(NaN);
    const s2 = new Float64Array(n).fill(NaN);
    const r3 = new Float64Array(n).fill(NaN);
    const s3 = new Float64Array(n).fill(NaN);
    for (let i = 0; i < n; i++) {
      const H = prevH[i];
      const L = prevL[i];
      const C = prevC[i];
      if (!Number.isFinite(H)) continue;
      const pv = (H + L + C) / 3;
      const rng = H - L;
      p[i] = pv;
      r1[i] = 2 * pv - L;
      s1[i] = 2 * pv - H;
      r2[i] = pv + rng;
      s2[i] = pv - rng;
      r3[i] = H + 2 * (pv - L);
      s3[i] = L - 2 * (H - pv);
    }
    const step = 'step' as Plot['style'];
    return {
      plots: [
        linePlot('p', 'P', p, COLOR.amber, 1, { style: step }),
        linePlot('r1', 'R1', r1, COLOR.red, 1, { style: step }),
        linePlot('s1', 'S1', s1, COLOR.green, 1, { style: step }),
        linePlot('r2', 'R2', r2, rgba('#ef5350', 0.7), 1, { style: step }),
        linePlot('s2', 'S2', s2, rgba('#26a69a', 0.7), 1, { style: step }),
        linePlot('r3', 'R3', r3, rgba('#ef5350', 0.45), 1, { style: step }),
        linePlot('s3', 'S3', s3, rgba('#26a69a', 0.45), 1, { style: step }),
      ],
    };
  },
});

const pivotCamarilla = defineIndicator({
  id: 'pivot_camarilla',
  name: 'Camarilla Pivot Points',
  shortName: 'Camarilla',
  group: 'Trend',
  overlay: true,
  description: 'Intraday Camarilla support and resistance levels (R1-R4, S1-S4) derived from prior session range.',
  inputs: [],
  run(c) {
    const { prevH, prevL, prevC } = computeDailyHLC(c.t, c.h, c.l, c.c, c.tz);
    const n = c.length;
    const r1 = new Float64Array(n).fill(NaN);
    const s1 = new Float64Array(n).fill(NaN);
    const r2 = new Float64Array(n).fill(NaN);
    const s2 = new Float64Array(n).fill(NaN);
    const r3 = new Float64Array(n).fill(NaN);
    const s3 = new Float64Array(n).fill(NaN);
    const r4 = new Float64Array(n).fill(NaN);
    const s4 = new Float64Array(n).fill(NaN);
    for (let i = 0; i < n; i++) {
      const H = prevH[i];
      const L = prevL[i];
      const C = prevC[i];
      if (!Number.isFinite(H)) continue;
      const k = (H - L) * 1.1;
      r1[i] = C + k / 12;
      s1[i] = C - k / 12;
      r2[i] = C + k / 6;
      s2[i] = C - k / 6;
      r3[i] = C + k / 4;
      s3[i] = C - k / 4;
      r4[i] = C + k / 2;
      s4[i] = C - k / 2;
    }
    const step = 'step' as Plot['style'];
    return {
      plots: [
        linePlot('r4', 'R4', r4, COLOR.red, 1, { style: step }),
        linePlot('r3', 'R3', r3, COLOR.orange, 1, { style: step }),
        linePlot('r2', 'R2', r2, rgba('#fb923c', 0.65), 1, { style: step }),
        linePlot('r1', 'R1', r1, rgba('#fb923c', 0.4), 1, { style: step }),
        linePlot('s1', 'S1', s1, rgba('#38bdf8', 0.4), 1, { style: step }),
        linePlot('s2', 'S2', s2, rgba('#38bdf8', 0.65), 1, { style: step }),
        linePlot('s3', 'S3', s3, COLOR.teal, 1, { style: step }),
        linePlot('s4', 'S4', s4, COLOR.green, 1, { style: step }),
      ],
    };
  },
});

const cpr = defineIndicator({
  id: 'cpr',
  name: 'Central Pivot Range (CPR)',
  shortName: 'CPR',
  group: 'Trend',
  overlay: true,
  description: 'Top Central (TC), Pivot (P), and Bottom Central (BC) daily levels; narrow CPR signals breakout potential.',
  inputs: [],
  run(c) {
    const { prevH, prevL, prevC } = computeDailyHLC(c.t, c.h, c.l, c.c, c.tz);
    const n = c.length;
    const tc = new Float64Array(n).fill(NaN);
    const pv = new Float64Array(n).fill(NaN);
    const bc = new Float64Array(n).fill(NaN);
    for (let i = 0; i < n; i++) {
      const H = prevH[i];
      const L = prevL[i];
      const C = prevC[i];
      if (!Number.isFinite(H)) continue;
      const p = (H + L + C) / 3;
      const b = (H + L) / 2;
      const t = 2 * p - b;
      tc[i] = Math.max(t, b);
      pv[i] = p;
      bc[i] = Math.min(t, b);
    }
    const step = 'step' as Plot['style'];
    return {
      plots: [
        linePlot('tc', 'TC', tc, COLOR.sky, 1, { style: step }),
        linePlot('pivot', 'Pivot', pv, COLOR.amber, 2, { style: step }),
        linePlot('bc', 'BC', bc, COLOR.purple, 1, { style: step }),
      ],
      fills: [{ a: 'tc', b: 'bc', up: rgba('#a855f7', 0.1) }],
    };
  },
});

const orb = defineIndicator({
  id: 'orb',
  name: 'Opening Range Breakout (ORB)',
  shortName: 'ORB',
  group: 'Trend',
  overlay: true,
  description: 'High, midpoint, and low of the opening N minutes of each trading session.',
  inputs: [intInput('minutes', 'Opening Minutes', 30, 1, 240)],
  run(c, v) {
    const windowSec = num(v, 'minutes') * 60;
    const n = c.length;
    const hi = new Float64Array(n).fill(NaN);
    const lo = new Float64Array(n).fill(NaN);
    const mid = new Float64Array(n).fill(NaN);

    const dayOf = localDayIndexer(c.tz);
    let curDay = NaN;
    let dayStartT = 0;
    let orbH = -Infinity;
    let orbL = Infinity;

    for (let i = 0; i < n; i++) {
      const d = dayOf(c.t[i]);
      if (d !== curDay) {
        curDay = d;
        dayStartT = c.t[i];
        orbH = -Infinity;
        orbL = Infinity;
      }
      if (Number.isFinite(c.h[i]) && Number.isFinite(c.l[i])) {
        if (orbH === -Infinity || c.t[i] - dayStartT < windowSec) {
          if (c.h[i] > orbH) orbH = c.h[i];
          if (c.l[i] < orbL) orbL = c.l[i];
        }
      }
      if (orbH !== -Infinity && orbL !== Infinity) {
        hi[i] = orbH;
        lo[i] = orbL;
        mid[i] = (orbH + orbL) / 2;
      }
    }
    const step = 'step' as Plot['style'];
    return {
      plots: [
        linePlot('orb_high', 'ORB High', hi, COLOR.green, 1, { style: step }),
        linePlot('orb_mid', 'ORB Mid', mid, COLOR.grey, 1, { style: step }),
        linePlot('orb_low', 'ORB Low', lo, COLOR.red, 1, { style: step }),
      ],
      fills: [{ a: 'orb_high', b: 'orb_low', up: rgba('#2962ff', 0.06) }],
    };
  },
});

const sessionVp = defineIndicator({
  id: 'session_vp',
  name: 'Session Volume Profile (SVP)',
  shortName: 'Session VP',
  group: 'Trend',
  overlay: true,
  description: 'Causal intraday developing Point of Control (POC) and 70% Value Area High/Low per session.',
  inputs: [floatInput('vaPct', 'Value Area %', 70, 10, 95, 5)],
  run(c, v) {
    const vaRatio = num(v, 'vaPct') / 100;
    const n = c.length;
    const poc = new Float64Array(n).fill(NaN);
    const vah = new Float64Array(n).fill(NaN);
    const val = new Float64Array(n).fill(NaN);

    const dayOf = localDayIndexer(c.tz);
    let curDay = NaN;
    let step = 0;
    let keys: number[] = [];
    let vols: number[] = [];
    let totalVol = 0;
    let lastPoc = NaN;
    let lastVah = NaN;
    let lastVal = NaN;

    for (let i = 0; i < n; i++) {
      const d = dayOf(c.t[i]);
      if (d !== curDay) {
        curDay = d;
        step = 0;
        keys = [];
        vols = [];
        totalVol = 0;
        lastPoc = NaN;
        lastVah = NaN;
        lastVal = NaN;
      }
      const tp = Number.isFinite(c.h[i]) && Number.isFinite(c.l[i]) && Number.isFinite(c.c[i])
        ? (c.h[i] + c.l[i] + c.c[i]) / 3
        : NaN;
      const vol = Number.isFinite(c.v[i]) && c.v[i] > 0 ? c.v[i] : 0;

      if (Number.isFinite(tp)) {
        if (step === 0) step = Math.max(Math.abs(tp) * 0.0025, 1e-8);
        if (vol > 0) {
          const bin = Math.round(tp / step);
          let lo = 0;
          let hi = keys.length - 1;
          while (lo <= hi) {
            const mid = (lo + hi) >>> 1;
            const k = keys[mid];
            if (k < bin) lo = mid + 1;
            else if (k > bin) hi = mid - 1;
            else {
              lo = mid;
              hi = -2;
              break;
            }
          }
          if (hi === -2) {
            vols[lo] += vol;
          } else {
            keys.splice(lo, 0, bin);
            vols.splice(lo, 0, vol);
          }
          totalVol += vol;

          const len = keys.length;
          let bestIdx = 0;
          let bestVol = -1;
          for (let k = 0; k < len; k++) {
            if (vols[k] > bestVol) {
              bestVol = vols[k];
              bestIdx = k;
            }
          }
          let loIdx = bestIdx;
          let hiIdx = bestIdx;
          let vaVol = bestVol;
          const target = totalVol * vaRatio;
          while (vaVol < target && (loIdx > 0 || hiIdx < len - 1)) {
            const dn = loIdx > 0 ? vols[loIdx - 1] : -1;
            const up = hiIdx < len - 1 ? vols[hiIdx + 1] : -1;
            if (up >= dn && hiIdx < len - 1) {
              hiIdx++;
              vaVol += up;
            } else if (loIdx > 0) {
              loIdx--;
              vaVol += dn;
            } else {
              break;
            }
          }
          lastPoc = keys[bestIdx] * step;
          lastVah = keys[hiIdx] * step;
          lastVal = keys[loIdx] * step;
        } else if (!Number.isFinite(lastPoc)) {
          lastPoc = tp;
          lastVah = tp;
          lastVal = tp;
        }
        poc[i] = lastPoc;
        vah[i] = lastVah;
        val[i] = lastVal;
      }
    }

    return {
      plots: [
        linePlot('vah', 'VAH', vah, COLOR.sky, 1),
        linePlot('poc', 'POC', poc, COLOR.amber, 2),
        linePlot('val', 'VAL', val, COLOR.sky, 1),
      ],
      fills: [{ a: 'vah', b: 'val', up: rgba('#f59e0b', 0.08) }],
    };
  },
});

export const TREND_INDICATORS: IndicatorDef[] = [
  sma, ema, wma, hma, vwma, dema, tema, vwap, bbands, keltner, donchian, linregChannel,
  ichimoku, supertrend, psar, maCross, alligator, gmma, emaRibbon, chandeKroll,
  pivotStandard, pivotCamarilla, cpr, orb, sessionVp,
];
