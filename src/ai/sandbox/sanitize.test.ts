import { describe, expect, it } from 'vitest';
import { LIMITS, ScriptError, errorLine, sanitizeDefinition, sanitizeResult, transferables } from './sanitize';

const ok = (data: unknown, extra: object = {}) => ({ plots: [{ id: 'a', title: 'A', data, color: '#22c55e', ...extra }] });

describe('sanitizeResult', () => {
  it('accepts Float64Array and plain arrays, rebuilding them as fresh Float64Arrays', () => {
    const src = Float64Array.from([1, 2, 3]);
    const r = sanitizeResult(ok(src), 3);
    expect(r.plots[0].data).toBeInstanceOf(Float64Array);
    expect(r.plots[0].data).not.toBe(src);
    expect(Array.from(sanitizeResult(ok([1, 2, 3]), 3).plots[0].data)).toEqual([1, 2, 3]);
  });

  it('turns Infinity, strings and null into NaN', () => {
    const d = sanitizeResult(ok([1, Infinity, -Infinity, '5', null, undefined, NaN]), 7).plots[0].data;
    expect(d[0]).toBe(1);
    for (let i = 1; i < 7; i++) expect(Number.isNaN(d[i])).toBe(true);
  });

  it('rejects wrong lengths with a message that says what was expected', () => {
    expect(() => sanitizeResult(ok([1, 2]), 3)).toThrow(/plots\[0\]\.data must have 3 values.*got 2/);
  });

  it('rejects non-array data and non-object results', () => {
    expect(() => sanitizeResult(ok(5), 1)).toThrow(/array of numbers/);
    expect(() => sanitizeResult(ok('abc'), 3)).toThrow(/array of numbers/);
    expect(() => sanitizeResult(null, 1)).toThrow(/must return an object/);
    expect(() => sanitizeResult([], 1)).toThrow(/must return an object/);
    expect(() => sanitizeResult(42, 1)).toThrow(ScriptError);
  });

  it('only accepts well-formed colours (no url(), no javascript:, no names)', () => {
    for (const bad of ['javascript:alert(1)', 'url(http://x)', 'red', '#12', '#gggggg', 'rgb(1,2,3);x', 12, {}, '']) {
      expect(() => sanitizeResult(ok([1], { color: bad }), 1), String(bad)).toThrow(/colour/);
    }
    for (const good of ['#fff', '#22c55e', '#22c55e80', 'rgb(1,2,3)', 'rgba(34,197,94,0.5)']) {
      expect(sanitizeResult(ok([1], { color: good }), 1).plots[0].color).toBe(good);
    }
  });

  it('uses a default colour and style when omitted and clamps width', () => {
    const r = sanitizeResult({ plots: [{ id: 'a', data: [1], width: 99 }, { id: 'b', data: [1], width: 0, style: 'nonsense' }] }, 1);
    expect(r.plots[0].color).toBe('#2962ff');
    expect(r.plots[0].width).toBe(4);
    expect(r.plots[1].width).toBe(1);
    expect(r.plots[1].style).toBe('line');
  });

  it('caps plots, hlines and shapes', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ id: 'p' + i, data: [1], color: '#fff' }));
    expect(() => sanitizeResult({ plots: many(LIMITS.plots + 1) }, 1)).toThrow(/at most 20 plots/);
    expect(() => sanitizeResult({ plots: [], hlines: Array.from({ length: 21 }, () => ({ value: 1 })) }, 1)).toThrow(/hlines/);
    const shapes = Array.from({ length: LIMITS.shapes + 1 }, () => ({ kind: 'label', t: 1, p: 1, text: 'x' }));
    expect(() => sanitizeResult({ plots: [], shapes }, 1)).toThrow(/at most 2000 shapes/);
  });

  it('rejects duplicate plot ids', () => {
    expect(() => sanitizeResult({ plots: [{ id: 'a', data: [1] }, { id: 'a', data: [1] }] }, 1)).toThrow(/used twice/);
  });

  it('truncates long strings to 100 chars and drops unknown fields (allow-list rebuild)', () => {
    const r = sanitizeResult({ plots: [], shapes: [{ kind: 'label', t: 1, p: 2, text: 'x'.repeat(500), evil: () => 1, __proto__: { polluted: true } }], extra: { a: 1 } }, 1);
    const s = r.shapes![0] as unknown as Record<string, unknown>;
    expect((s.text as string).length).toBe(100);
    expect(s.evil).toBeUndefined();
    expect(Object.keys(s).sort()).toEqual(['kind', 'p', 't', 'text']);
    expect((r as unknown as Record<string, unknown>).extra).toBeUndefined();
  });

  it('validates every shape kind and drops shapes with non-finite coordinates instead of failing', () => {
    const r = sanitizeResult(
      {
        plots: [],
        shapes: [
          { kind: 'box', t1: 1, t2: null, p1: 1, p2: 2, fill: 'rgba(1,2,3,0.1)', border: '#fff', text: 'zone' },
          { kind: 'box', t1: NaN, t2: 5, p1: 1, p2: 2, fill: '#fff' }, // dropped
          { kind: 'line', t1: 1, p1: 1, t2: null, p2: 1, color: '#fff', width: 9, style: 'dashed' },
          { kind: 'line', t1: 1, p1: Infinity, t2: 2, p2: 1, color: '#fff' }, // dropped
          { kind: 'label', t: 1, p: 1, text: 'hi', position: 'below', size: 99 },
          { kind: 'label', t: 1, p: NaN, text: 'x' }, // dropped
          { kind: 'marker', t: 1, shape: 'arrowUp', position: 'belowBar', color: '#0f0', text: 'b' },
          { kind: 'marker', t: 1, shape: 'weird', position: 'weird', color: '#0f0' },
        ],
      },
      1,
    );
    expect(r.shapes!.map((s) => s.kind)).toEqual(['box', 'line', 'label', 'marker', 'marker']);
    expect((r.shapes![1] as { width: number }).width).toBe(4);
    expect((r.shapes![2] as { size: number }).size).toBe(24);
    const m = r.shapes![4] as { shape: string; position: string };
    expect([m.shape, m.position]).toEqual(['circle', 'aboveBar']);
  });

  it('rejects unknown shape kinds and bad shape colours', () => {
    expect(() => sanitizeResult({ plots: [], shapes: [{ kind: 'script', t: 1 }] }, 1)).toThrow(/kind must be/);
    expect(() => sanitizeResult({ plots: [], shapes: [{ kind: 'box', t1: 1, t2: 2, p1: 1, p2: 2, fill: 'url(x)' }] }, 1)).toThrow(/fill/);
    expect(() => sanitizeResult({ plots: [], shapes: ['x'] }, 1)).toThrow(/must be an object/);
  });

  it('checks fills against plot ids', () => {
    const plots = [{ id: 'u', data: [1], color: '#fff' }, { id: 'l', data: [0], color: '#fff' }];
    expect(sanitizeResult({ plots, fills: [{ a: 'u', b: 'l', up: 'rgba(1,2,3,0.1)' }] }, 1).fills).toHaveLength(1);
    expect(() => sanitizeResult({ plots, fills: [{ a: 'u', b: 'zzz', up: '#fff' }] }, 1)).toThrow(/does not exist/);
  });

  it('barColors: only on overlays, one entry per candle', () => {
    expect(() => sanitizeResult({ plots: [], barColors: ['#fff'] }, 1, false)).toThrow(/overlay: true/);
    expect(() => sanitizeResult({ plots: [], barColors: ['#fff'] }, 2, true)).toThrow(/2 entries/);
    expect(sanitizeResult({ plots: [], barColors: ['#fff', null] }, 2, true).barColors).toEqual(['#fff', null]);
  });

  it('per-bar plot colours must match the candle count and be valid', () => {
    expect(() => sanitizeResult(ok([1, 2], { colors: ['#fff'] }), 2)).toThrow(/colors must have 2 entries/);
    expect(() => sanitizeResult(ok([1], { colors: ['nope'] }), 1)).toThrow(/colour/);
    expect(sanitizeResult(ok([1, 2], { colors: ['#fff', null] }), 2).plots[0].colors).toEqual(['#fff', null]);
  });

  it('transferables lists one buffer per plot', () => {
    const r = sanitizeResult({ plots: [{ id: 'a', data: [1] }, { id: 'b', data: [2] }] }, 1);
    const t = transferables(r);
    expect(t).toHaveLength(2);
    expect(t[0]).toBeInstanceOf(ArrayBuffer);
  });
});

describe('sanitizeDefinition', () => {
  const compute = () => ({ plots: [] });

  it('requires an object with a compute function', () => {
    expect(() => sanitizeDefinition(null)).toThrow(/needs an object/);
    expect(() => sanitizeDefinition({ name: 'x' })).toThrow(/compute/);
    expect(() => sanitizeDefinition({ name: 'x', compute: 'nope' })).toThrow(/compute/);
  });

  it('defaults the name and overlay', () => {
    expect(sanitizeDefinition({ compute })).toEqual({ name: 'Custom indicator', overlay: false, inputs: [] });
    expect(sanitizeDefinition({ name: '  ', compute }).name).toBe('Custom indicator');
    expect(sanitizeDefinition({ name: 'n'.repeat(200), overlay: true, compute }).name).toHaveLength(60);
    expect(sanitizeDefinition({ overlay: 'yes', compute }).overlay).toBe(false); // only a real `true` counts
  });

  it('normalises inputs and infers their type from the default', () => {
    const d = sanitizeDefinition({
      compute,
      inputs: [
        { key: 'len', label: 'Length', type: 'int', default: 14, min: 2, max: 200, step: 1 },
        { key: 'on', default: true },
        { key: 'mode', type: 'select', options: ['a', 'b'], default: 'zzz' },
        { key: 'col', type: 'color', default: 'javascript:1' },
        { key: 'x', default: Infinity, min: Infinity },
      ],
    });
    expect(d.inputs[0]).toEqual({ key: 'len', label: 'Length', type: 'int', default: 14, min: 2, max: 200, step: 1 });
    expect(d.inputs[1]).toMatchObject({ key: 'on', type: 'bool', default: true, label: 'on' });
    expect(d.inputs[2]).toMatchObject({ type: 'select', default: 'a', options: ['a', 'b'] });
    expect(d.inputs[3].default).toBe('#2962ff');
    expect(d.inputs[4]).toMatchObject({ type: 'float', default: 0 });
    expect(d.inputs[4].min).toBeUndefined();
  });

  it('rejects bad keys, duplicates, selects without options and too many inputs', () => {
    expect(() => sanitizeDefinition({ compute, inputs: [{ key: '1bad' }] })).toThrow(/identifier/);
    expect(() => sanitizeDefinition({ compute, inputs: [{ key: 'a b' }] })).toThrow(/identifier/);
    expect(() => sanitizeDefinition({ compute, inputs: [{ key: '__proto__x'.repeat(5) }] })).toThrow(/identifier/);
    expect(() => sanitizeDefinition({ compute, inputs: [{ key: 'a' }, { key: 'a' }] })).toThrow(/duplicate/);
    expect(() => sanitizeDefinition({ compute, inputs: [{ key: 'a', type: 'select' }] })).toThrow(/needs options/);
    expect(() => sanitizeDefinition({ compute, inputs: Array.from({ length: 21 }, (_, i) => ({ key: 'k' + i })) })).toThrow(/at most 20 inputs/);
    expect(() => sanitizeDefinition({ compute, inputs: 'x' })).toThrow(/array/);
  });
});

describe('errorLine', () => {
  it('finds the line relative to the user source (2 header lines of new Function)', () => {
    const stack = 'TypeError: x\n    at eval (eval at load (worker.js:1:1), <anonymous>:6:20)';
    expect(errorLine({ stack })).toBe(4);
  });
  it('returns undefined without a stack or when the frame is in the header', () => {
    expect(errorLine({})).toBeUndefined();
    expect(errorLine(null)).toBeUndefined();
    expect(errorLine({ stack: 'at <anonymous>:1:1' })).toBeUndefined();
  });
});
