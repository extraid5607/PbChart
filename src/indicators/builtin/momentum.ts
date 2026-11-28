// Momentum oscillators (own pane).

import { ta } from '../ta';
import type { HLine, IndicatorDef } from '../types';
import { COLOR, defineIndicator, intInput, linePlot, num, rgba, sourceInput, src } from './util';

type S = Float64Array;

const hl = (value: number, color: string = COLOR.grey, style: HLine['style'] = 'dashed', title?: string): HLine => ({
  value,
  color,
  style,
  title,
});

const rsi = defineIndicator({
  id: 'rsi',
  name: 'Relative Strength Index',
  shortName: 'RSI',
  group: 'Momentum',
  overlay: false,
  description: "Wilder's RSI: 100 - 100/(1+RS) with RMA-smoothed average gains and losses. Overbought 70 / oversold 30.",
  inputs: [intInput('length', 'Length', 14, 1, 500), sourceInput('close')],
  run(c, v) {
    const len = num(v, 'length');
    return {
      plots: [linePlot('rsi', `RSI ${len}`, ta.rsi(src(c, v), len), COLOR.purple)],
      hlines: [hl(70, COLOR.red), hl(50, COLOR.grey, 'dotted'), hl(30, COLOR.green)],
    };
  },
});

const macd = defineIndicator({
  id: 'macd',
  name: 'MACD',
  shortName: 'MACD',
  group: 'Momentum',
  overlay: false,
  description: 'EMA(fast) - EMA(slow) with its signal EMA; histogram is coloured by sign and by whether it is growing.',
  inputs: [
    intInput('fast', 'Fast length', 12, 1, 500),
    intInput('slow', 'Slow length', 26, 1, 1000),
    intInput('signal', 'Signal length', 9, 1, 500),
    sourceInput('close'),
  ],
  run(c, v) {
    const m = ta.macd(src(c, v), num(v, 'fast'), num(v, 'slow'), num(v, 'signal'));
    const strongUp = COLOR.green;
    const weakUp = rgba(COLOR.green, 0.45);
    const strongDown = COLOR.red;
    const weakDown = rgba(COLOR.red, 0.45);
    const colors: (string | null)[] = new Array(c.length);
    for (let i = 0; i < c.length; i++) {
      const hv = m.hist[i];
      if (hv !== hv) {
        colors[i] = null;
        continue;
      }
      const prev = i > 0 ? m.hist[i - 1] : NaN;
      const growing = !(hv < prev); // no/NaN previous bar counts as growing
      colors[i] = hv >= 0 ? (growing ? strongUp : weakUp) : growing ? weakDown : strongDown;
    }
    return {
      plots: [
        { id: 'hist', title: 'Histogram', data: m.hist, color: COLOR.green, style: 'histogram', colors },
        linePlot('macd', 'MACD', m.macd, COLOR.blue),
        linePlot('signal', 'Signal', m.signal, COLOR.amber),
      ],
      hlines: [hl(0, COLOR.grey, 'dotted')],
    };
  },
});

const stoch = defineIndicator({
  id: 'stoch',
  name: 'Stochastic',
  shortName: 'Stoch',
  group: 'Momentum',
  overlay: false,
  description: 'Position of the close inside the last N bars range (0-100); %K optionally smoothed, %D = SMA of %K.',
  inputs: [
    intInput('kLength', '%K length', 14, 1, 500),
    intInput('kSmooth', '%K smoothing', 1, 1, 100),
    intInput('dLength', '%D smoothing', 3, 1, 100),
  ],
  run(c, v) {
    const s = ta.stoch(c.h, c.l, c.c, num(v, 'kLength'), num(v, 'kSmooth'), num(v, 'dLength'));
    return {
      plots: [linePlot('k', '%K', s.k, COLOR.blue), linePlot('d', '%D', s.d, COLOR.amber)],
      hlines: [hl(80, COLOR.red), hl(50, COLOR.grey, 'dotted'), hl(20, COLOR.green)],
    };
  },
});

const stochrsi = defineIndicator({
  id: 'stochrsi',
  name: 'Stochastic RSI',
  shortName: 'StochRSI',
  group: 'Momentum',
  overlay: false,
  description: 'Stochastic oscillator applied to the RSI instead of price (0-100).',
  inputs: [
    intInput('rsiLength', 'RSI length', 14, 1, 500),
    intInput('stochLength', 'Stochastic length', 14, 1, 500),
    intInput('kSmooth', '%K smoothing', 3, 1, 100),
    intInput('dSmooth', '%D smoothing', 3, 1, 100),
    sourceInput('close'),
  ],
  run(c, v) {
    const r = ta.rsi(src(c, v), num(v, 'rsiLength'));
    const s = ta.stoch(r, r, r, num(v, 'stochLength'), num(v, 'kSmooth'), num(v, 'dSmooth'));
    return {
      plots: [linePlot('k', '%K', s.k, COLOR.blue), linePlot('d', '%D', s.d, COLOR.amber)],
      hlines: [hl(80, COLOR.red), hl(50, COLOR.grey, 'dotted'), hl(20, COLOR.green)],
    };
  },
});

const cci = defineIndicator({
  id: 'cci',
  name: 'Commodity Channel Index',
  shortName: 'CCI',
  group: 'Momentum',
  overlay: false,
  description: '(price - SMA) / (0.015 x mean absolute deviation). Readings beyond +/-100 are considered strong.',
  inputs: [intInput('length', 'Length', 20, 1, 500), sourceInput('hlc3')],
  run(c, v) {
    const len = num(v, 'length');
    return {
      plots: [linePlot('cci', `CCI ${len}`, ta.cci(src(c, v), len), COLOR.teal)],
      hlines: [hl(100, COLOR.red), hl(0, COLOR.grey, 'dotted'), hl(-100, COLOR.green)],
    };
  },
});

const williamsR = defineIndicator({
  id: 'williams_r',
  name: 'Williams %R',
  shortName: '%R',
  group: 'Momentum',
  overlay: false,
  description: 'Close relative to the highest high of the last N bars, scaled -100 (lowest) to 0 (highest).',
  inputs: [intInput('length', 'Length', 14, 1, 500)],
  run(c, v) {
    const len = num(v, 'length');
    const hh = ta.highest(c.h, len);
    const ll = ta.lowest(c.l, len);
    const out = new Float64Array(c.length).fill(NaN);
    for (let i = 0; i < c.length; i++) {
      const range = hh[i] - ll[i];
      if (range > 0) out[i] = (100 * (c.c[i] - hh[i])) / range;
    }
    return {
      plots: [linePlot('wr', `%R ${len}`, out, COLOR.sky)],
      hlines: [hl(-20, COLOR.red), hl(-50, COLOR.grey, 'dotted'), hl(-80, COLOR.green)],
    };
  },
});

const roc = defineIndicator({
  id: 'roc',
  name: 'Rate of Change',
  shortName: 'ROC',
  group: 'Momentum',
  overlay: false,
  description: 'Percentage change of the price over the last N bars.',
  inputs: [intInput('length', 'Length', 9, 1, 500), sourceInput('close')],
  run(c, v) {
    const len = num(v, 'length');
    const x = src(c, v);
    const out = new Float64Array(c.length).fill(NaN);
    for (let i = len; i < c.length; i++) {
      const p = x[i - len];
      if (p !== 0) out[i] = (100 * (x[i] - p)) / p; // NaN inputs propagate; a zero base is undefined
    }
    return { plots: [linePlot('roc', `ROC ${len}`, out, COLOR.blue)], hlines: [hl(0, COLOR.grey, 'dotted')] };
  },
});

const mfi = defineIndicator({
  id: 'mfi',
  name: 'Money Flow Index',
  shortName: 'MFI',
  group: 'Momentum',
  overlay: false,
  description: 'Volume-weighted RSI on (H+L+C)/3. Overbought 80 / oversold 20. Needs volume data.',
  inputs: [intInput('length', 'Length', 14, 1, 500)],
  run(c, v) {
    const len = num(v, 'length');
    return {
      plots: [linePlot('mfi', `MFI ${len}`, ta.mfi(c.h, c.l, c.c, c.v, len), COLOR.teal)],
      hlines: [hl(80, COLOR.red), hl(50, COLOR.grey, 'dotted'), hl(20, COLOR.green)],
    };
  },
});

const adx = defineIndicator({
  id: 'adx',
  name: 'Average Directional Index',
  shortName: 'ADX',
  group: 'Momentum',
  overlay: false,
  description: 'Trend strength (ADX) with the +DI / -DI directional lines. ADX above ~25 suggests a trending market.',
  inputs: [intInput('length', 'Length', 14, 1, 200)],
  run(c, v) {
    const a = ta.adx(c.h, c.l, c.c, num(v, 'length'));
    return {
      plots: [
        linePlot('adx', 'ADX', a.adx, COLOR.blue, 2),
        linePlot('plusDI', '+DI', a.plusDI, COLOR.green, 1),
        linePlot('minusDI', '-DI', a.minusDI, COLOR.red, 1),
      ],
      hlines: [hl(25, COLOR.grey, 'dotted')],
    };
  },
});

const awesome = defineIndicator({
  id: 'awesome',
  name: 'Awesome Oscillator',
  shortName: 'AO',
  group: 'Momentum',
  overlay: false,
  description: 'SMA(5) - SMA(34) of the bar midpoint (H+L)/2; green bars while rising, red while falling.',
  inputs: [intInput('fast', 'Fast length', 5, 1, 200), intInput('slow', 'Slow length', 34, 1, 500)],
  run(c, v) {
    const mid = ta.source(c, 'hl2');
    const f = ta.sma(mid, num(v, 'fast'));
    const s = ta.sma(mid, num(v, 'slow'));
    const ao = new Float64Array(c.length);
    const colors: (string | null)[] = new Array(c.length);
    for (let i = 0; i < c.length; i++) {
      ao[i] = f[i] - s[i];
      if (ao[i] !== ao[i]) colors[i] = null;
      else colors[i] = !(ao[i] < (i > 0 ? ao[i - 1] : NaN)) ? COLOR.green : COLOR.red;
    }
    return {
      plots: [{ id: 'ao', title: 'AO', data: ao, color: COLOR.green, style: 'histogram', colors }],
      hlines: [hl(0, COLOR.grey, 'dotted')],
    };
  },
});

/**
 * Aroon Up/Down over a window of len+1 bars: 100*(len - barsSinceExtreme)/len. When the extreme price occurs more
 * than once in the window the MOST RECENT occurrence counts (as in TA-Lib).
 * UNVERIFIED: TradingView's tie-break for repeated extremes was not checked.
 */
export function aroon(h: S, l: S, len: number): { up: S; down: S } {
  const n = h.length;
  const up = new Float64Array(n).fill(NaN);
  const down = new Float64Array(n).fill(NaN);
  for (let i = len; i < n; i++) {
    let hi = -Infinity;
    let lo = Infinity;
    let hiIdx = -1;
    let loIdx = -1;
    let bad = false;
    for (let j = i - len; j <= i; j++) {
      const a = h[j];
      const b = l[j];
      if (a !== a || b !== b) {
        bad = true;
        break;
      }
      if (a >= hi) {
        hi = a;
        hiIdx = j;
      }
      if (b <= lo) {
        lo = b;
        loIdx = j;
      }
    }
    if (bad) continue;
    up[i] = (100 * (len - (i - hiIdx))) / len;
    down[i] = (100 * (len - (i - loIdx))) / len;
  }
  return { up, down };
}

const aroonDef = defineIndicator({
  id: 'aroon',
  name: 'Aroon',
  shortName: 'Aroon',
  group: 'Momentum',
  overlay: false,
  description: 'How recently the highest high (Up) and lowest low (Down) of the last N+1 bars occurred, 0-100.',
  inputs: [intInput('length', 'Length', 14, 1, 500)],
  run(c, v) {
    const a = aroon(c.h, c.l, num(v, 'length'));
    return {
      plots: [linePlot('up', 'Aroon Up', a.up, COLOR.green), linePlot('down', 'Aroon Down', a.down, COLOR.red)],
      hlines: [hl(70, COLOR.grey, 'dotted'), hl(30, COLOR.grey, 'dotted')],
    };
  },
});

const uoDef = defineIndicator({
  id: 'uo',
  name: 'Ultimate Oscillator',
  shortName: 'UO',
  group: 'Momentum',
  overlay: false,
  description: 'Weighted average of Buying Pressure to True Range across short, medium, and long horizons (0-100).',
  inputs: [
    intInput('fast', 'Fast Period', 7, 1, 100),
    intInput('mid', 'Mid Period', 14, 1, 200),
    intInput('slow', 'Slow Period', 28, 1, 500),
  ],
  run(c, v) {
    const f = num(v, 'fast');
    const m = num(v, 'mid');
    const s = num(v, 'slow');
    const n = c.length;
    const bp = new Float64Array(n).fill(NaN);
    const tr = new Float64Array(n).fill(NaN);
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(c.h[i]) || !Number.isFinite(c.l[i]) || !Number.isFinite(c.c[i])) continue;
      const pc = i > 0 && Number.isFinite(c.c[i - 1]) ? c.c[i - 1] : c.c[i];
      const tl = Math.min(c.l[i], pc);
      const th = Math.max(c.h[i], pc);
      bp[i] = c.c[i] - tl;
      tr[i] = th - tl;
    }
    const bpF = ta.sum(bp, f);
    const trF = ta.sum(tr, f);
    const bpM = ta.sum(bp, m);
    const trM = ta.sum(tr, m);
    const bpS = ta.sum(bp, s);
    const trS = ta.sum(tr, s);
    const out = new Float64Array(n).fill(NaN);
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(trF[i]) || !Number.isFinite(trM[i]) || !Number.isFinite(trS[i])) continue;
      const a1 = trF[i] === 0 ? 0.5 : bpF[i] / trF[i];
      const a2 = trM[i] === 0 ? 0.5 : bpM[i] / trM[i];
      const a3 = trS[i] === 0 ? 0.5 : bpS[i] / trS[i];
      out[i] = (100 * (4 * a1 + 2 * a2 + a3)) / 7;
    }
    return {
      plots: [linePlot('uo', 'UO', out, COLOR.blue)],
      hlines: [hl(70, COLOR.red), hl(50, COLOR.grey, 'dotted'), hl(30, COLOR.green)],
    };
  },
});

const demarkerDef = defineIndicator({
  id: 'demarker',
  name: 'DeMarker',
  shortName: 'DeM',
  group: 'Momentum',
  overlay: false,
  description: 'Compares recent high expansions and low contractions over N periods to spot exhaustion (0-1).',
  inputs: [intInput('length', 'Length', 14, 1, 500)],
  run(c, v) {
    const len = num(v, 'length');
    const n = c.length;
    const dMax = new Float64Array(n).fill(NaN);
    const dMin = new Float64Array(n).fill(NaN);
    for (let i = 1; i < n; i++) {
      if (!Number.isFinite(c.h[i]) || !Number.isFinite(c.h[i - 1]) || !Number.isFinite(c.l[i]) || !Number.isFinite(c.l[i - 1])) {
        continue;
      }
      dMax[i] = c.h[i] > c.h[i - 1] ? c.h[i] - c.h[i - 1] : 0;
      dMin[i] = c.l[i] < c.l[i - 1] ? c.l[i - 1] - c.l[i] : 0;
    }
    const sMax = ta.sma(dMax, len);
    const sMin = ta.sma(dMin, len);
    const out = new Float64Array(n).fill(NaN);
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(sMax[i]) || !Number.isFinite(sMin[i])) continue;
      const denom = sMax[i] + sMin[i];
      out[i] = denom === 0 ? 0.5 : sMax[i] / denom;
    }
    return {
      plots: [linePlot('dem', `DeM ${len}`, out, COLOR.teal)],
      hlines: [hl(0.7, COLOR.red), hl(0.5, COLOR.grey, 'dotted'), hl(0.3, COLOR.green)],
    };
  },
});

const dpoDef = defineIndicator({
  id: 'dpo',
  name: 'Detrended Price Oscillator',
  shortName: 'DPO',
  group: 'Momentum',
  overlay: false,
  description: 'Removes longer trend via causal lagged SMA (len/2 + 1 bars back) to isolate short-term price cycles.',
  inputs: [intInput('length', 'Length', 20, 2, 500), sourceInput('close')],
  run(c, v) {
    const len = num(v, 'length');
    const s = src(c, v);
    const ma = ta.sma(s, len);
    const shift = Math.floor(len / 2) + 1;
    const out = new Float64Array(c.length).fill(NaN);
    for (let i = shift; i < c.length; i++) {
      if (Number.isFinite(s[i]) && Number.isFinite(ma[i - shift])) {
        out[i] = s[i] - ma[i - shift];
      }
    }
    return {
      plots: [linePlot('dpo', `DPO ${len}`, out, COLOR.amber)],
      hlines: [hl(0, COLOR.grey, 'dotted')],
    };
  },
});

const connorsRsiDef = defineIndicator({
  id: 'connors_rsi',
  name: 'Connors RSI',
  shortName: 'CRSI',
  group: 'Momentum',
  overlay: false,
  description: 'Composite short-term mean-reversion oscillator averaging Price RSI, Streak RSI, and Return PercentRank.',
  inputs: [
    intInput('rsiLen', 'RSI Length', 3, 1, 100),
    intInput('streakLen', 'Streak Length', 2, 1, 100),
    intInput('rocLen', 'PercentRank Lookback', 100, 2, 500),
    sourceInput('close'),
  ],
  run(c, v) {
    const rsiLen = num(v, 'rsiLen');
    const streakLen = num(v, 'streakLen');
    const rocLen = num(v, 'rocLen');
    const s = src(c, v);
    const n = c.length;
    const rsiP = ta.rsi(s, rsiLen);

    const streak = new Float64Array(n).fill(NaN);
    const roc1 = new Float64Array(n).fill(NaN);
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(s[i])) continue;
      if (i === 0 || !Number.isFinite(s[i - 1])) {
        streak[i] = 0;
        continue;
      }
      const prevSt = Number.isFinite(streak[i - 1]) ? streak[i - 1] : 0;
      if (s[i] > s[i - 1]) streak[i] = prevSt > 0 ? prevSt + 1 : 1;
      else if (s[i] < s[i - 1]) streak[i] = prevSt < 0 ? prevSt - 1 : -1;
      else streak[i] = 0;

      if (s[i - 1] !== 0) roc1[i] = (s[i] - s[i - 1]) / Math.abs(s[i - 1]);
    }
    const rsiS = ta.rsi(streak, streakLen);

    const out = new Float64Array(n).fill(NaN);
    for (let i = rocLen; i < n; i++) {
      const cur = roc1[i];
      if (!Number.isFinite(cur) || !Number.isFinite(rsiP[i]) || !Number.isFinite(rsiS[i])) continue;
      let below = 0;
      let valid = 0;
      for (let j = i - rocLen; j < i; j++) {
        if (Number.isFinite(roc1[j])) {
          valid++;
          if (roc1[j] < cur) below++;
        }
      }
      if (valid === rocLen) {
        const pctRank = (below / rocLen) * 100;
        out[i] = (rsiP[i] + rsiS[i] + pctRank) / 3;
      }
    }
    return {
      plots: [linePlot('crsi', 'CRSI', out, COLOR.purple)],
      hlines: [hl(90, COLOR.red), hl(50, COLOR.grey, 'dotted'), hl(10, COLOR.green)],
    };
  },
});

const squeezeDef = defineIndicator({
  id: 'squeeze',
  name: 'TTM Squeeze Momentum',
  shortName: 'Squeeze',
  group: 'Momentum',
  overlay: false,
  description: 'Detects low-volatility BB-inside-KC squeezes (red dots) alongside smoothed momentum histogram.',
  inputs: [
    intInput('bbLen', 'BB Length', 20, 2, 200),
    intInput('kcLen', 'KC Length', 20, 2, 200),
  ],
  run(c, v) {
    const bbLen = num(v, 'bbLen');
    const kcLen = num(v, 'kcLen');
    const n = c.length;
    const basis = ta.sma(c.c, bbLen);
    const dev = ta.stdev(c.c, bbLen);
    const maKC = ta.sma(c.c, kcLen);
    const rangeKC = ta.sma(ta.tr(c.h, c.l, c.c), kcLen);
    const hh = ta.highest(c.h, kcLen);
    const ll = ta.lowest(c.l, kcLen);

    const delta = new Float64Array(n).fill(NaN);
    for (let i = 0; i < n; i++) {
      if (Number.isFinite(c.c[i]) && Number.isFinite(hh[i]) && Number.isFinite(ll[i]) && Number.isFinite(maKC[i])) {
        delta[i] = c.c[i] - ((hh[i] + ll[i]) / 2 + maKC[i]) / 2;
      }
    }
    const wD = ta.wma(delta, kcLen);
    const mD = ta.sma(delta, kcLen);
    const mom = new Float64Array(n).fill(NaN);
    const momColors: string[] = new Array(n).fill('#26a69a');
    const sqzZero = new Float64Array(n).fill(NaN);
    const sqzColors: string[] = new Array(n).fill(COLOR.green);

    for (let i = 0; i < n; i++) {
      if (Number.isFinite(wD[i]) && Number.isFinite(mD[i])) {
        const val = 3 * wD[i] - 2 * mD[i];
        mom[i] = val;
        const prev = i > 0 && Number.isFinite(mom[i - 1]) ? mom[i - 1] : 0;
        if (val >= 0) momColors[i] = val >= prev ? '#26a69a' : 'rgba(38, 166, 154, 0.45)';
        else momColors[i] = val <= prev ? '#ef5350' : 'rgba(239, 83, 80, 0.45)';
      }
      if (Number.isFinite(basis[i]) && Number.isFinite(dev[i]) && Number.isFinite(maKC[i]) && Number.isFinite(rangeKC[i])) {
        const uBB = basis[i] + 2 * dev[i];
        const lBB = basis[i] - 2 * dev[i];
        const uKC = maKC[i] + 1.5 * rangeKC[i];
        const lKC = maKC[i] - 1.5 * rangeKC[i];
        sqzZero[i] = 0;
        sqzColors[i] = lBB > lKC && uBB < uKC ? COLOR.red : COLOR.green;
      }
    }
    return {
      plots: [
        linePlot('mom', 'Momentum', mom, '#26a69a', 2, { style: 'histogram', colors: momColors }),
        linePlot('sqz', 'Squeeze', sqzZero, COLOR.green, 2, { style: 'circles', colors: sqzColors }),
      ],
      hlines: [hl(0, COLOR.grey, 'dotted')],
    };
  },
});

export const MOMENTUM_INDICATORS: IndicatorDef[] = [
  rsi, macd, stoch, stochrsi, cci, williamsR, roc, mfi, adx, awesome, aroonDef,
  uoDef, demarkerDef, dpoDef, connorsRsiDef, squeezeDef,
];
