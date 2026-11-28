// Volatility indicators (own pane).

import { ta } from '../ta';
import type { IndicatorDef } from '../types';
import { COLOR, defineIndicator, floatInput, intInput, linePlot, num, sourceInput, src } from './util';

const atr = defineIndicator({
  id: 'atr',
  name: 'Average True Range',
  shortName: 'ATR',
  group: 'Volatility',
  overlay: false,
  description: "Wilder's ATR: RMA of the true range, in price units.",
  inputs: [intInput('length', 'Length', 14, 1, 500)],
  run(c, v) {
    const len = num(v, 'length');
    return { plots: [linePlot('atr', `ATR ${len}`, ta.atr(c.h, c.l, c.c, len), COLOR.amber)] };
  },
});

const bbWidth = defineIndicator({
  id: 'bb_width',
  name: 'Bollinger Band Width',
  shortName: 'BBW',
  group: 'Volatility',
  overlay: false,
  description: '(Upper band - lower band) / basis. Low readings mark a squeeze.',
  inputs: [intInput('length', 'Length', 20, 1, 500), floatInput('mult', 'StdDev multiplier', 2, 0.1, 10), sourceInput('close')],
  run(c, v) {
    const b = ta.bb(src(c, v), num(v, 'length'), num(v, 'mult'));
    const out = new Float64Array(c.length).fill(NaN);
    for (let i = 0; i < c.length; i++) {
      if (b.basis[i] !== 0) out[i] = (b.upper[i] - b.lower[i]) / b.basis[i];
    }
    return { plots: [linePlot('bbw', 'BB Width', out, COLOR.blue)] };
  },
});

const stdev = defineIndicator({
  id: 'stdev',
  name: 'Standard Deviation',
  shortName: 'StdDev',
  group: 'Volatility',
  overlay: false,
  description: 'Population standard deviation of the price over the last N bars.',
  inputs: [intInput('length', 'Length', 20, 1, 500), sourceInput('close')],
  run(c, v) {
    const len = num(v, 'length');
    return { plots: [linePlot('stdev', `StdDev ${len}`, ta.stdev(src(c, v), len), COLOR.purple)] };
  },
});

const chop = defineIndicator({
  id: 'chop',
  name: 'Choppiness Index',
  shortName: 'CHOP',
  group: 'Volatility',
  overlay: false,
  description: 'Measures whether the market is choppy (near 61.8) or trending (near 38.2) over N bars.',
  inputs: [intInput('length', 'Length', 14, 2, 500)],
  run(c, v) {
    const len = num(v, 'length');
    const trSum = ta.sum(ta.tr(c.h, c.l, c.c), len);
    const hh = ta.highest(c.h, len);
    const ll = ta.lowest(c.l, len);
    const den = Math.log10(len);
    const out = new Float64Array(c.length).fill(NaN);
    for (let i = 0; i < c.length; i++) {
      const rng = hh[i] - ll[i];
      if (rng > 0 && trSum[i] > 0 && den > 0) out[i] = (100 * Math.log10(trSum[i] / rng)) / den;
    }
    return {
      plots: [linePlot('chop', `CHOP ${len}`, out, COLOR.teal)],
      hlines: [
        { value: 61.8, color: COLOR.red, style: 'dotted' },
        { value: 38.2, color: COLOR.green, style: 'dotted' },
      ],
    };
  },
});

const histVol = defineIndicator({
  id: 'hist_vol',
  name: 'Historical Volatility',
  shortName: 'HV',
  group: 'Volatility',
  overlay: false,
  description: 'Annualised standard deviation of log returns (%) over N bars.',
  inputs: [intInput('length', 'Length', 20, 2, 500), intInput('annual', 'Trading days/year', 252, 1, 366)],
  run(c, v) {
    const len = num(v, 'length');
    const ann = Math.sqrt(num(v, 'annual')) * 100;
    const lr = new Float64Array(c.length).fill(NaN);
    for (let i = 1; i < c.length; i++) {
      if (c.c[i] > 0 && c.c[i - 1] > 0) lr[i] = Math.log(c.c[i] / c.c[i - 1]);
    }
    const sd = ta.stdev(lr, len);
    const out = new Float64Array(c.length).fill(NaN);
    for (let i = 0; i < c.length; i++) if (sd[i] === sd[i]) out[i] = sd[i] * ann;
    return { plots: [linePlot('hv', `HV ${len}`, out, COLOR.sky)] };
  },
});

export const VOLATILITY_INDICATORS: IndicatorDef[] = [atr, bbWidth, stdev, chop, histVol];
