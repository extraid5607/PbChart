import { describe, expect, it } from 'vitest';
import { BUILTIN_INDICATORS, computeIndicator, defaultInputs, getBuiltin, toCandleArrays } from './registry';
import { inputDefaults, sanitizeInputs, SOURCE_OPTIONS } from './inputs';
import { f64, makeCandles } from './testdata';
import type { CandleArrays, IndicatorDef, InputDef } from './types';

const EXPECTED_TREND_IDS = [
  'sma', 'ema', 'wma', 'hma', 'vwma', 'dema', 'tema', 'vwap', 'bbands', 'keltner', 'donchian', 'linreg_channel',
  'ichimoku', 'supertrend', 'psar', 'ma_cross', 'alligator', 'gmma', 'ema_ribbon', 'chande_kroll',
  'pivot_standard', 'pivot_camarilla', 'cpr', 'orb', 'session_vp',
];
const EXPECTED_MOMENTUM_IDS = [
  'rsi', 'macd', 'stoch', 'stochrsi', 'cci', 'williams_r', 'roc', 'mfi', 'adx', 'awesome', 'aroon',
  'uo', 'demarker', 'dpo', 'connors_rsi', 'squeeze',
];
const EXPECTED_VOLATILITY_IDS = ['atr', 'bb_width', 'stdev', 'chop', 'hist_vol'];
const EXPECTED_VOLUME_IDS = ['volume', 'obv', 'cmf', 'ad_line', 'vol_osc', 'cvd'];

const EXPECTED_IDS = [
  ...EXPECTED_TREND_IDS,
  ...EXPECTED_MOMENTUM_IDS,
  ...EXPECTED_VOLATILITY_IDS,
  ...EXPECTED_VOLUME_IDS,
];

describe('registry: catalogue', () => {
  it('contains all expected indicators with unique lower-snake ids', () => {
    const ids = BUILTIN_INDICATORS.map((d) => d.id);
    expect([...ids].sort()).toEqual([...EXPECTED_IDS].sort());
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z][a-z0-9_]*$/);
  });

  it('getBuiltin finds every id and returns undefined for unknown ones', () => {
    for (const id of EXPECTED_IDS) expect(getBuiltin(id)?.id).toBe(id);
    expect(getBuiltin('nope')).toBeUndefined();
    expect(getBuiltin('')).toBeUndefined();
    expect(getBuiltin('__proto__')).toBeUndefined();
  });

  it('groups and pane placement follow the spec', () => {
    const group = (id: string) => getBuiltin(id)!.group;
    const overlay = (id: string) => getBuiltin(id)!.overlay;
    for (const id of EXPECTED_TREND_IDS) {
      expect(group(id), id).toBe('Trend');
      expect(overlay(id), id).toBe(true);
    }
    for (const id of EXPECTED_MOMENTUM_IDS) {
      expect(group(id), id).toBe('Momentum');
      expect(overlay(id), id).toBe(false);
    }
    for (const id of EXPECTED_VOLATILITY_IDS) {
      expect(group(id), id).toBe('Volatility');
      expect(overlay(id), id).toBe(false);
    }
    for (const id of EXPECTED_VOLUME_IDS) {
      expect(group(id), id).toBe('Volume');
      expect(overlay(id), id).toBe(false);
    }
  });

  it('every definition is well formed (names, descriptions, inputs)', () => {
    for (const d of BUILTIN_INDICATORS) {
      expect(d.name.length, d.id).toBeGreaterThan(2);
      expect(d.shortName.length, d.id).toBeGreaterThan(0);
      expect(d.description && d.description.length, d.id).toBeGreaterThan(10);
      expect(typeof d.compute).toBe('function');
      const keys = d.inputs.map((i) => i.key);
      expect(new Set(keys).size, `${d.id} input keys unique`).toBe(keys.length);
      for (const i of d.inputs) {
        expect(i.label.length).toBeGreaterThan(0);
        if (i.type === 'int' || i.type === 'float') {
          expect(typeof i.default, `${d.id}.${i.key}`).toBe('number');
          expect(i.min, `${d.id}.${i.key} min`).toBeDefined();
          expect(i.max, `${d.id}.${i.key} max`).toBeDefined();
          expect(i.min!).toBeLessThanOrEqual(i.max!);
        }
        if (i.type === 'int') expect(Number.isInteger(i.default as number), `${d.id}.${i.key}`).toBe(true);
        if (i.type === 'select' || i.type === 'source') {
          expect(i.options && i.options.length, `${d.id}.${i.key}`).toBeGreaterThan(0);
          expect(i.options).toContain(i.default);
        }
        if (i.type === 'source') expect(i.options).toEqual(SOURCE_OPTIONS);
      }
    }
  });

  it('default inputs are within min/max and defaultInputs() returns them', () => {
    for (const d of BUILTIN_INDICATORS) {
      const dv = defaultInputs(d);
      expect(Object.keys(dv).sort()).toEqual(d.inputs.map((i) => i.key).sort());
      for (const i of d.inputs) {
        const v = dv[i.key];
        expect(v).toBe(i.default);
        if (i.type === 'int' || i.type === 'float') {
          expect(v as number, `${d.id}.${i.key} >= min`).toBeGreaterThanOrEqual(i.min!);
          expect(v as number, `${d.id}.${i.key} <= max`).toBeLessThanOrEqual(i.max!);
        }
      }
    }
  });

  it('defaultInputs returns a fresh object each time', () => {
    const d = getBuiltin('rsi')!;
    const a = defaultInputs(d);
    a.length = 99;
    expect(defaultInputs(d).length).toBe(14);
  });
});

describe('toCandleArrays', () => {
  it('builds exact-length typed arrays', () => {
    const k = [
      { t: 100, o: 1, h: 2, l: 0.5, c: 1.5, v: 10 },
      { t: 160, o: 1.5, h: 3, l: 1, c: 2, v: 20 },
    ];
    const c = toCandleArrays(k, 60, 'Asia/Kolkata');
    expect(c.length).toBe(2);
    expect(c.intervalSec).toBe(60);
    expect(c.tz).toBe('Asia/Kolkata');
    for (const a of [c.t, c.o, c.h, c.l, c.c, c.v]) {
      expect(a).toBeInstanceOf(Float64Array);
      expect(a.length).toBe(2);
    }
    expect(Array.from(c.t)).toEqual([100, 160]);
    expect(Array.from(c.o)).toEqual([1, 1.5]);
    expect(Array.from(c.h)).toEqual([2, 3]);
    expect(Array.from(c.l)).toEqual([0.5, 1]);
    expect(Array.from(c.c)).toEqual([1.5, 2]);
    expect(Array.from(c.v)).toEqual([10, 20]);
  });

  it('handles an empty list', () => {
    const c = toCandleArrays([], 300, 'UTC');
    expect(c.length).toBe(0);
    expect(c.t.length).toBe(0);
  });
});

describe('inputs: sanitizeInputs', () => {
  const defs: InputDef[] = [
    { key: 'len', label: 'Len', type: 'int', default: 14, min: 2, max: 50 },
    { key: 'mult', label: 'Mult', type: 'float', default: 2, min: 0.5, max: 5 },
    { key: 'on', label: 'On', type: 'bool', default: true },
    { key: 'kind', label: 'Kind', type: 'select', default: 'EMA', options: ['EMA', 'SMA'] },
    { key: 'src', label: 'Src', type: 'source', default: 'close', options: SOURCE_OPTIONS },
    { key: 'col', label: 'Col', type: 'color', default: '#2962ff' },
  ];

  it('returns defaults for an empty / missing input', () => {
    const d = { len: 14, mult: 2, on: true, kind: 'EMA', src: 'close', col: '#2962ff' };
    expect(sanitizeInputs(defs, {})).toEqual(d);
    expect(sanitizeInputs(defs, undefined)).toEqual(d);
    expect(sanitizeInputs(defs, null)).toEqual(d);
    expect(inputDefaults(defs)).toEqual(d);
  });

  it('clamps int/float to min/max and rounds ints', () => {
    expect(sanitizeInputs(defs, { len: 1 }).len).toBe(2);
    expect(sanitizeInputs(defs, { len: 999 }).len).toBe(50);
    expect(sanitizeInputs(defs, { len: 7.6 }).len).toBe(8);
    expect(sanitizeInputs(defs, { len: -3 }).len).toBe(2);
    expect(sanitizeInputs(defs, { mult: 0.1 }).mult).toBe(0.5);
    expect(sanitizeInputs(defs, { mult: 99 }).mult).toBe(5);
    expect(sanitizeInputs(defs, { mult: 1.25 }).mult).toBe(1.25);
  });

  it('falls back to the default for non-numeric / non-finite numbers, coerces numeric strings', () => {
    expect(sanitizeInputs(defs, { len: NaN }).len).toBe(14);
    expect(sanitizeInputs(defs, { len: Infinity }).len).toBe(14);
    expect(sanitizeInputs(defs, { len: 'abc' }).len).toBe(14);
    expect(sanitizeInputs(defs, { len: '' }).len).toBe(14);
    expect(sanitizeInputs(defs, { len: null }).len).toBe(14);
    expect(sanitizeInputs(defs, { len: {} }).len).toBe(14);
    expect(sanitizeInputs(defs, { len: '20' }).len).toBe(20);
    expect(sanitizeInputs(defs, { mult: '3.5' }).mult).toBe(3.5);
  });

  it('unknown select/source values fall back to the default', () => {
    expect(sanitizeInputs(defs, { kind: 'WMA' }).kind).toBe('EMA');
    expect(sanitizeInputs(defs, { kind: 'SMA' }).kind).toBe('SMA');
    expect(sanitizeInputs(defs, { kind: 5 }).kind).toBe('EMA');
    expect(sanitizeInputs(defs, { src: 'hlcc4' }).src).toBe('close');
    expect(sanitizeInputs(defs, { src: 'hlc3' }).src).toBe('hlc3');
    expect(sanitizeInputs(defs, { src: undefined }).src).toBe('close');
  });

  it('bool and color validation', () => {
    expect(sanitizeInputs(defs, { on: false }).on).toBe(false);
    expect(sanitizeInputs(defs, { on: 'false' }).on).toBe(false);
    expect(sanitizeInputs(defs, { on: 0 }).on).toBe(false);
    expect(sanitizeInputs(defs, { on: 'maybe' }).on).toBe(true);
    expect(sanitizeInputs(defs, { col: 'rgba(1,2,3,0.5)' }).col).toBe('rgba(1,2,3,0.5)');
    expect(sanitizeInputs(defs, { col: '#fff' }).col).toBe('#fff');
    expect(sanitizeInputs(defs, { col: 'red' }).col).toBe('red');
    expect(sanitizeInputs(defs, { col: 'red; background:url(x)' }).col).toBe('#2962ff');
    expect(sanitizeInputs(defs, { col: 12 }).col).toBe('#2962ff');
  });

  it('drops undeclared keys and ignores inherited properties', () => {
    const out = sanitizeInputs(defs, { evil: 1, constructor: 'x', toString: 3 } as Record<string, unknown>);
    expect(Object.keys(out).sort()).toEqual(['col', 'kind', 'len', 'mult', 'on', 'src']);
  });
});

describe('computeIndicator', () => {
  const c = makeCandles(300, { seed: 11 });

  it('uses defaults when no inputs are given and matches def.compute with defaults', () => {
    const def = getBuiltin('rsi')!;
    const a = computeIndicator(def, c);
    const b = def.compute(c, defaultInputs(def));
    expect(a.plots.length).toBe(1);
    expect(Array.from(a.plots[0].data)).toEqual(Array.from(b.plots[0].data));
  });

  it('merges partial inputs over defaults', () => {
    const def = getBuiltin('macd')!;
    const r = computeIndicator(def, c, { fast: 5 });
    const m = def.compute(c, { ...defaultInputs(def), fast: 5 });
    expect(Array.from(r.plots.find((p) => p.id === 'macd')!.data)).toEqual(Array.from(m.plots.find((p) => p.id === 'macd')!.data));
  });

  it('clamps out-of-range inputs to the declared min/max', () => {
    const def = getBuiltin('sma')!;
    const huge = computeIndicator(def, c, { length: 1_000_000 });
    const atMax = computeIndicator(def, c, { length: 1000 });
    expect(Array.from(huge.plots[0].data)).toEqual(Array.from(atMax.plots[0].data)); // 1000 > 300 bars: all NaN either way
    const low = computeIndicator(def, c, { length: -50 });
    const one = computeIndicator(def, c, { length: 1 });
    expect(Array.from(low.plots[0].data)).toEqual(Array.from(one.plots[0].data));
    expect(Array.from(one.plots[0].data)).toEqual(Array.from(c.c)); // SMA(1) == close
  });

  it('unknown select / source values fall back to the default', () => {
    const def = getBuiltin('ma_cross')!;
    const bad = computeIndicator(def, c, { maType: 'KAMA', source: 'bogus' });
    const good = computeIndicator(def, c, { maType: 'EMA', source: 'close' });
    expect(Array.from(bad.plots[0].data)).toEqual(Array.from(good.plots[0].data));
    expect(bad.shapes).toEqual(good.shapes);
  });

  it('source input changes the result', () => {
    const def = getBuiltin('sma')!;
    const hi = computeIndicator(def, c, { length: 5, source: 'high' });
    const lo = computeIndicator(def, c, { length: 5, source: 'low' });
    expect(hi.plots[0].data[100]).toBeGreaterThan(lo.plots[0].data[100]);
  });

  it('never throws: a compute() that throws yields {plots: []}', () => {
    const boom: IndicatorDef = {
      id: 'boom', name: 'Boom', shortName: 'B', group: 'Custom', overlay: true, inputs: [],
      compute() {
        throw new Error('boom');
      },
    };
    expect(computeIndicator(boom, c)).toEqual({ plots: [] });
    const weird: IndicatorDef = { ...boom, compute: () => { throw 'string thrown'; } };
    expect(computeIndicator(weird, c)).toEqual({ plots: [] });
    const nul: IndicatorDef = { ...boom, compute: () => null as never };
    expect(computeIndicator(nul, c)).toEqual({ plots: [] });
  });

  it('drops plots whose length does not match the bars, dedupes ids, scrubs Infinity, filters fills/hlines', () => {
    const n = c.length;
    const ok = new Float64Array(n).fill(1);
    ok[5] = Infinity;
    ok[6] = -Infinity;
    const def: IndicatorDef = {
      id: 'custom', name: 'Custom', shortName: 'C', group: 'Custom', overlay: false, inputs: [],
      compute: () => ({
        plots: [
          { id: 'ok', title: 'ok', data: ok, color: '#fff', style: 'line' },
          { id: 'short', title: 'short', data: new Float64Array(n - 1), color: '#fff', style: 'line' },
          { id: 'ok', title: 'dup', data: new Float64Array(n), color: '#fff', style: 'line' },
          { id: 'badColors', title: 'bc', data: new Float64Array(n), color: '#fff', style: 'histogram', colors: ['#000'] },
        ],
        fills: [{ a: 'ok', b: 'badColors', up: '#111' }, { a: 'ok', b: 'short', up: '#111' }],
        hlines: [{ value: 5 }, { value: NaN }, { value: Infinity }],
        barColors: ['#fff'],
      }),
    };
    const r = computeIndicator(def, c);
    expect(r.plots.map((p) => p.id)).toEqual(['ok', 'badColors']);
    expect(r.plots[0].data[5]).toBeNaN();
    expect(r.plots[0].data[6]).toBeNaN();
    expect(r.plots[1].colors).toBeUndefined();
    expect(r.fills).toEqual([{ a: 'ok', b: 'badColors', up: '#111' }]);
    expect(r.hlines).toEqual([{ value: 5 }]);
    expect(r.barColors).toBeUndefined();
  });

  it('works on empty candle sets for every built-in', () => {
    const empty: CandleArrays = { t: f64([]), o: f64([]), h: f64([]), l: f64([]), c: f64([]), v: f64([]), length: 0, intervalSec: 60, tz: 'UTC' };
    for (const d of BUILTIN_INDICATORS) {
      const r = computeIndicator(d, empty);
      for (const p of r.plots) expect(p.data.length, d.id).toBe(0);
    }
  });

  it('does not mutate the caller\'s inputs object', () => {
    const inputs = { length: 5000 };
    computeIndicator(getBuiltin('sma')!, c, inputs);
    expect(inputs).toEqual({ length: 5000 });
  });
});

describe('direct compute() is as safe as computeIndicator', () => {
  it('built-ins validate their own inputs when called directly', () => {
    const c = makeCandles(120, { seed: 4 });
    for (const d of BUILTIN_INDICATORS) {
      expect(() => d.compute(c, {})).not.toThrow();
      const garbage = Object.fromEntries(d.inputs.map((i) => [i.key, i.type === 'select' || i.type === 'source' ? 'zzz' : -123456]));
      expect(() => d.compute(c, garbage), d.id).not.toThrow();
      const r = d.compute(c, garbage);
      for (const p of r.plots) expect(p.data.length, d.id).toBe(c.length);
    }
  });
});
