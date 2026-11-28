import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeIndicator } from '../indicators/registry';
import { ta } from '../indicators/ta';
import type { CandleArrays, IndicatorResult } from '../indicators/types';
import { handle } from './sandbox/runner';
import type { SandboxDescribeResult, SandboxRunResult } from './sandbox/types';
import { BLOCK_MS, ScriptIndicators, alignResult, snapshotOf } from './scriptIndicators';
import { MemoryStorage, ScriptStore } from './store';
import { syntheticCandles, type SandboxLike } from './studio';

const SMA = "indicator({ name: 'SMA', overlay: true, inputs: [{ key: 'len', label: 'Length', type: 'int', default: 5, min: 2, max: 50 }], compute({ candles, inputs, ta }) { return { plots: [{ id: 's', title: 'SMA', data: ta.sma(candles.c, inputs.len), color: '#22c55e', colors: Array.from(candles.c, (v, i) => (i % 2 ? '#fff' : null)) }] }; } });";

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

/** the real script runner behind the SandboxLike interface, with a log of calls and an optional manual gate */
function realSandbox() {
  const log: { kind: 'describe' | 'run'; n?: number }[] = [];
  let hold: Promise<void> | null = null;
  const box: SandboxLike & { log: typeof log; gate(): () => void } = {
    log,
    gate() {
      let release!: () => void;
      hold = new Promise<void>((r) => (release = r));
      return () => {
        hold = null;
        release();
      };
    },
    async describe(s) {
      log.push({ kind: 'describe' });
      return handle({ type: 'describe', id: 1, source: s }) as unknown as SandboxDescribeResult;
    },
    async run(s, c, i) {
      log.push({ kind: 'run', n: c.length });
      if (hold) await hold;
      return handle({ type: 'run', id: 1, source: s, candles: c, inputs: i }) as unknown as SandboxRunResult;
    },
  };
  return box;
}

function setup(opts: { blockMs?: number } = {}) {
  const store = new ScriptStore(new MemoryStorage());
  const sb = realSandbox();
  const eng = new ScriptIndicators(store, sb, { now: () => Date.now(), minGapMs: 100, blockMs: opts.blockMs });
  const saved = store.save({ name: 'My SMA', code: SMA });
  const id = 'custom:' + saved.id;
  return { store, sb, eng, id, saved };
}

/** candles with the last bar replaced (a live tick) */
function tick(c: CandleArrays, close: number): CandleArrays {
  const o = { ...c, t: c.t.slice(), o: c.o.slice(), h: c.h.slice(), l: c.l.slice(), c: c.c.slice(), v: c.v.slice() };
  const k = c.length - 1;
  o.c[k] = close;
  o.h[k] = Math.max(o.h[k], close);
  return o;
}
function append(c: CandleArrays, close: number): CandleArrays {
  const n = c.length;
  const grow = (a: Float64Array, v: number) => {
    const b = new Float64Array(n + 1);
    b.set(a);
    b[n] = v;
    return b;
  };
  return { ...c, t: grow(c.t, c.t[n - 1] + c.intervalSec), o: grow(c.o, close), h: grow(c.h, close + 1), l: grow(c.l, close - 1), c: grow(c.c, close), v: grow(c.v, 500), length: n + 1 };
}

describe('alignResult', () => {
  const c = syntheticCandles(50);
  const res: IndicatorResult = { plots: [{ id: 'a', title: 'a', data: Float64Array.from(c.c, (v) => v * 2), color: '#fff', style: 'line', colors: Array.from(c.c, (_, i) => (i % 2 ? '#f00' : null)) }], barColors: Array.from(c.c, () => '#0f0') };

  it('identity: same bars (only the live bar changed) returns the very same result', () => {
    expect(alignResult(res, snapshotOf(c), tick(c, 123))).toBe(res);
  });
  it('a new bar appended: old values kept, the new bar is NaN / null', () => {
    const next = append(c, 101);
    const a = alignResult(res, snapshotOf(c), next)!;
    expect(a.plots[0].data).toHaveLength(51);
    expect(a.plots[0].data[10]).toBe(c.c[10] * 2);
    expect(Number.isNaN(a.plots[0].data[50])).toBe(true);
    expect(a.plots[0].colors![50]).toBeNull();
    expect(a.plots[0].colors![1]).toBe('#f00');
    expect(a.barColors![50]).toBeNull();
    expect(a.barColors![3]).toBe('#0f0');
  });
  it('older history prepended: values shift to the right bars by TIME', () => {
    const big = syntheticCandles(80);
    const tail = { ...big, t: big.t.slice(30), o: big.o.slice(30), h: big.h.slice(30), l: big.l.slice(30), c: big.c.slice(30), v: big.v.slice(30), length: 50 };
    const r: IndicatorResult = { plots: [{ id: 'a', title: 'a', data: Float64Array.from(tail.c, (v) => v + 1), color: '#fff', style: 'line' }] };
    const a = alignResult(r, snapshotOf(tail), big)!;
    expect(Number.isNaN(a.plots[0].data[10])).toBe(true);
    expect(a.plots[0].data[40]).toBe(big.c[40] + 1);
  });
  it('REFUSES a result computed for different prices (another symbol), so it can never be shown', () => {
    const other = { ...c, c: Float64Array.from(c.c, (v) => v + 0.01) };
    expect(alignResult(res, snapshotOf(c), other)).toBeNull();
  });
  it('refuses when nothing overlaps', () => {
    const later = { ...c, t: Float64Array.from(c.t, (v) => v + 1e7) };
    expect(alignResult(res, snapshotOf(c), later)).toBeNull();
  });
  it('shapes, hlines and fills are passed through untouched', () => {
    const r2: IndicatorResult = { ...res, shapes: [{ kind: 'label', t: 1, p: 1, text: 'x' }], hlines: [{ value: 1 }] };
    const a = alignResult(r2, snapshotOf(c), append(c, 5))!;
    expect(a.shapes).toBe(r2.shapes);
    expect(a.hlines).toBe(r2.hlines);
  });
});

describe('ScriptIndicators', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('resolves a saved script after the sandbox described it, and notifies', async () => {
    const { eng, id } = setup();
    let notified = 0;
    eng.onChange(() => notified++);
    expect(eng.resolve(id)).toBeUndefined();
    expect(eng.status(id)).toEqual({ state: 'loading' });
    await flush();
    const def = eng.resolve(id)!;
    expect(def).toBeDefined();
    expect(def).toBe(eng.resolve(id)); // stable identity
    expect(def).toMatchObject({ id, name: 'My SMA', group: 'Custom', overlay: true });
    expect(def.inputs[0].key).toBe('len');
    expect(eng.status(id)).toEqual({ state: 'ok' });
    expect(notified).toBe(1);
  });

  it('unknown / removed ids and non-custom ids resolve to nothing', async () => {
    const { eng, store, id, saved } = setup();
    expect(eng.resolve('custom:nope')).toBeUndefined();
    expect(eng.status('custom:nope')).toEqual({ state: 'missing' });
    expect(eng.resolve('rsi')).toBeUndefined();
    eng.resolve(id);
    await flush();
    expect(eng.resolve(id)).toBeDefined();
    store.remove(saved.id);
    expect(eng.resolve(id)).toBeUndefined();
  });

  it('a script that fails to load reports its error and no def', async () => {
    const store = new ScriptStore(new MemoryStorage());
    const s = store.save({ name: 'bad', code: 'indicator({' });
    const eng = new ScriptIndicators(store, realSandbox());
    eng.resolve('custom:' + s.id);
    await flush();
    expect(eng.resolve('custom:' + s.id)).toBeUndefined();
    const st = eng.status('custom:' + s.id);
    expect(st.state).toBe('error');
    expect(st.state === 'error' && st.error).toMatch(/Syntax error/);
  });

  it('first call: empty result and one background run; then the exact result, equal to ta.sma', async () => {
    const { eng, id, sb } = setup();
    eng.resolve(id);
    await flush();
    const def = eng.resolve(id)!;
    const c = syntheticCandles(300);
    let notified = 0;
    eng.onChange(() => notified++);
    const first = computeIndicator(def, c, { len: 5 });
    expect(first.plots).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(sb.log.filter((l) => l.kind === 'run')).toHaveLength(1);
    expect(notified).toBe(1);
    const second = computeIndicator(def, c, { len: 5 });
    const want = ta.sma(c.c, 5);
    expect(second.plots).toHaveLength(1);
    for (let i = 0; i < 300; i++) expect(Object.is(second.plots[0].data[i], want[i]) || Math.abs(second.plots[0].data[i] - want[i]) < 1e-12).toBe(true);
    // asking again for the same candles does not start another run
    computeIndicator(def, c, { len: 5 });
    await vi.advanceTimersByTimeAsync(500);
    expect(sb.log.filter((l) => l.kind === 'run')).toHaveLength(1);
  });

  it('a live tick returns the previous result at once (no flicker) and starts exactly one refresh', async () => {
    const { eng, id, sb } = setup();
    eng.resolve(id);
    await flush();
    const def = eng.resolve(id)!;
    const c = syntheticCandles(300);
    computeIndicator(def, c, { len: 5 });
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    const t1 = tick(c, c.c[299] + 3);
    const r = computeIndicator(def, t1, { len: 5 });
    expect(r.plots).toHaveLength(1);
    expect(r.plots[0].data[100]).toBeCloseTo(ta.sma(c.c, 5)[100], 12);
    await vi.advanceTimersByTimeAsync(200);
    await flush();
    expect(sb.log.filter((l) => l.kind === 'run')).toHaveLength(2);
    const fresh = computeIndicator(def, t1, { len: 5 });
    expect(fresh.plots[0].data[299]).toBeCloseTo(ta.sma(t1.c, 5)[299], 12);
  });

  it('a new bar: old bars stay, the new bar is NaN until the run finishes', async () => {
    const { eng, id } = setup();
    eng.resolve(id);
    await flush();
    const def = eng.resolve(id)!;
    const c = syntheticCandles(300);
    computeIndicator(def, c, { len: 5 });
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    const n1 = append(c, c.c[299] + 1);
    const r = computeIndicator(def, n1, { len: 5 });
    expect(r.plots[0].data).toHaveLength(301);
    expect(Number.isNaN(r.plots[0].data[300])).toBe(true);
    expect(r.plots[0].data[299]).toBeCloseTo(ta.sma(c.c, 5)[299], 12);
    await vi.advanceTimersByTimeAsync(200);
    await flush();
    expect(Number.isNaN(computeIndicator(def, n1, { len: 5 }).plots[0].data[300])).toBe(false);
  });

  it('latest wins: ticks that arrive while a run is waiting or in flight collapse into the newest one', async () => {
    const { eng, id, sb } = setup();
    eng.resolve(id);
    await flush();
    const def = eng.resolve(id)!;
    const c = syntheticCandles(300);
    computeIndicator(def, c, { len: 5 });
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    const runs = () => sb.log.filter((l) => l.kind === 'run').length;
    expect(runs()).toBe(1);
    const release = sb.gate();
    const ticks = [1, 2, 3, 4, 5, 6].map((k) => tick(c, c.c[299] + k));
    for (const t of ticks.slice(0, 5)) computeIndicator(def, t, { len: 5 }); // 5 ticks inside the min gap: one waiting request
    await vi.advanceTimersByTimeAsync(300);
    expect(runs()).toBe(2); // only the NEWEST of them ran (held at the gate = in flight)
    computeIndicator(def, ticks[5], { len: 5 }); // arrives while that run is in flight → waits
    await vi.advanceTimersByTimeAsync(300);
    expect(runs()).toBe(2);
    release();
    await vi.advanceTimersByTimeAsync(500);
    await flush();
    expect(runs()).toBe(3); // exactly one follow-up run, for the newest candles
    const last = computeIndicator(def, ticks[5], { len: 5 });
    expect(last.plots[0].data[299]).toBeCloseTo(ta.sma(ticks[5].c, 5)[299], 12);
    await vi.advanceTimersByTimeAsync(500);
    expect(runs()).toBe(3);
  });

  it('enforces a minimum gap between runs of the same series', async () => {
    const { eng, id, sb } = setup();
    eng.resolve(id);
    await flush();
    const def = eng.resolve(id)!;
    const c = syntheticCandles(300);
    computeIndicator(def, c, { len: 5 });
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    const before = sb.log.filter((l) => l.kind === 'run').length;
    computeIndicator(def, tick(c, 1), { len: 5 }); // within 100 ms of the previous run: must wait
    await vi.advanceTimersByTimeAsync(50);
    expect(sb.log.filter((l) => l.kind === 'run').length).toBe(before);
    await vi.advanceTimersByTimeAsync(100);
    await flush();
    expect(sb.log.filter((l) => l.kind === 'run').length).toBe(before + 1);
  });

  it('never shows a result computed for another series (symbol switch) — empty until the new run is done', async () => {
    const { eng, id } = setup();
    eng.resolve(id);
    await flush();
    const def = eng.resolve(id)!;
    const a = syntheticCandles(300, 1);
    const b = { ...syntheticCandles(300, 1), c: Float64Array.from(a.c, (v) => v * 1.5) }; // same times, different prices
    computeIndicator(def, a, { len: 5 });
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(computeIndicator(def, a, { len: 5 }).plots).toHaveLength(1);
    expect(computeIndicator(def, b, { len: 5 }).plots).toEqual([]);
  });

  it('different input values are cached separately', async () => {
    const { eng, id } = setup();
    eng.resolve(id);
    await flush();
    const def = eng.resolve(id)!;
    const c = syntheticCandles(300);
    computeIndicator(def, c, { len: 5 });
    computeIndicator(def, c, { len: 20 });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    const r5 = computeIndicator(def, c, { len: 5 }).plots[0].data[100];
    const r20 = computeIndicator(def, c, { len: 20 }).plots[0].data[100];
    expect(r5).toBeCloseTo(ta.sma(c.c, 5)[100], 12);
    expect(r20).toBeCloseTo(ta.sma(c.c, 20)[100], 12);
  });

  it('editing the script forgets old results, re-describes, and notifies', async () => {
    const { eng, id, store, saved } = setup();
    eng.resolve(id);
    await flush();
    const def1 = eng.resolve(id)!;
    const c = syntheticCandles(300);
    computeIndicator(def1, c, { len: 5 });
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    let n = 0;
    eng.onChange(() => n++);
    store.save({ id: saved.id, name: 'My SMA', code: SMA.replace("'#22c55e'", "'#ef4444'") });
    await flush();
    expect(n).toBeGreaterThan(0);
    expect(eng.resolve(id)).toBeUndefined(); // describing again
    await flush();
    const def2 = eng.resolve(id)!;
    expect(def2).not.toBe(def1);
    expect(computeIndicator(def2, c, { len: 5 }).plots).toEqual([]); // old result (green) is gone
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(computeIndicator(def2, c, { len: 5 }).plots[0].color).toBe('#ef4444');
  });

  it('renaming alone keeps results but updates the label', async () => {
    const { eng, id, store, saved } = setup();
    eng.resolve(id);
    await flush();
    store.save({ id: saved.id, name: 'Renamed', code: SMA });
    await flush();
    expect(eng.resolve(id)!.name).toBe('Renamed');
    expect(eng.nameOf(id)).toBe('Renamed');
  });

  it('a script that fails at run time shows nothing, reports the error, and is not retried until the block expires', async () => {
    const store = new ScriptStore(new MemoryStorage());
    const bad = store.save({ name: 'oops', code: "indicator({ name: 'x', overlay: true, compute({ candles, ta }) { return { plots: [{ id: 'a', title: 'a', data: ta.nope(candles.c, 3) }] }; } });" });
    const sb = realSandbox();
    const eng = new ScriptIndicators(store, sb, { now: () => Date.now(), minGapMs: 10, blockMs: BLOCK_MS });
    const id = 'custom:' + bad.id;
    eng.resolve(id);
    await flush();
    const def = eng.resolve(id)!;
    const c = syntheticCandles(100);
    expect(computeIndicator(def, c, {}).plots).toEqual([]);
    await vi.advanceTimersByTimeAsync(50);
    await flush();
    const st = eng.status(id);
    expect(st.state).toBe('error');
    expect(st.state === 'error' && st.error).toMatch(/nope is not a function/);
    const runs = () => sb.log.filter((l) => l.kind === 'run').length;
    expect(runs()).toBe(1);
    for (let k = 0; k < 5; k++) computeIndicator(def, tick(c, 100 + k), {});
    await vi.advanceTimersByTimeAsync(500);
    expect(runs()).toBe(1); // blocked: no hammering
    await vi.advanceTimersByTimeAsync(BLOCK_MS + 1);
    computeIndicator(def, tick(c, 200), {});
    await vi.advanceTimersByTimeAsync(50);
    await flush();
    expect(runs()).toBe(2); // one retry after the block
  });

  it('dispose stops everything quietly', async () => {
    const { eng, id } = setup();
    eng.resolve(id);
    await flush();
    const def = eng.resolve(id)!;
    eng.dispose();
    expect(computeIndicator(def, syntheticCandles(50), { len: 5 }).plots).toEqual([]);
    expect(eng.resolve(id)).toBeUndefined();
  });
});
