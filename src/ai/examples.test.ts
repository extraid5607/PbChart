import { describe, expect, it } from 'vitest';
import { inputDefaults } from '../indicators/inputs';
import type { CandleArrays } from '../indicators/types';
import { EXAMPLES } from './examples';
import { handle } from './sandbox/runner';
import { syntheticCandles } from './studio';
import type { SandboxDescribeResult, SandboxRunResult } from './sandbox/types';

// the same shadow list the worker uses (a script must work with all of these hidden)
const BLOCKED = ['fetch', 'XMLHttpRequest', 'WebSocket', 'importScripts', 'indexedDB', 'localStorage', 'self', 'globalThis', 'location', 'navigator'];
const describeOf = (code: string) => handle({ type: 'describe', id: 1, source: code }, BLOCKED) as unknown as SandboxDescribeResult;
const runOf = (code: string, c: CandleArrays, inputs = {}) => handle({ type: 'run', id: 1, source: code, candles: c, inputs }, BLOCKED) as unknown as SandboxRunResult;
const head = (c: CandleArrays, k: number): CandleArrays => ({ ...c, t: c.t.slice(0, k), o: c.o.slice(0, k), h: c.h.slice(0, k), l: c.l.slice(0, k), c: c.c.slice(0, k), v: c.v.slice(0, k), length: k });

describe('example scripts', () => {
  const c = syntheticCandles(600);
  for (const ex of EXAMPLES) {
    describe(ex.id, () => {
      it('describes and runs with default inputs', () => {
        const d = describeOf(ex.code);
        expect(d.ok, JSON.stringify(d)).toBe(true);
        if (!d.ok) return;
        const r = runOf(ex.code, c, inputDefaults(d.inputs));
        expect(r.ok, JSON.stringify(r)).toBe(true);
        if (!r.ok) return;
        const drew = r.result.plots.length + (r.result.shapes?.length ?? 0) + (r.result.hlines?.length ?? 0);
        expect(drew).toBeGreaterThan(0);
        for (const p of r.result.plots) expect(p.data.length).toBe(600);
      });

      it('does not repaint: the first 450 bars are identical whether or not the later bars exist', () => {
        const d = describeOf(ex.code);
        if (!d.ok) throw new Error('describe failed');
        const inputs = inputDefaults(d.inputs);
        const full = runOf(ex.code, c, inputs);
        const part = runOf(ex.code, head(c, 450), inputs);
        if (!full.ok || !part.ok) throw new Error('run failed');
        full.result.plots.forEach((p, k) => {
          const a = Array.from(p.data.slice(0, 450));
          const b = Array.from(part.result.plots[k].data);
          expect(b.map((x) => (Number.isNaN(x) ? 'nan' : x))).toEqual(a.map((x) => (Number.isNaN(x) ? 'nan' : x)));
        });
        const cut = c.t[449];
        const mk = (r: SandboxRunResult) => (r.ok ? (r.result.shapes ?? []).filter((s) => s.kind === 'marker' && s.t <= cut).map((s) => JSON.stringify(s)) : []);
        expect(mk(part)).toEqual(mk(full));
      });

      it('survives 20 000 bars quickly', () => {
        const big = syntheticCandles(20000);
        const d = describeOf(ex.code);
        if (!d.ok) throw new Error('describe failed');
        const t0 = performance.now();
        const r = runOf(ex.code, big, inputDefaults(d.inputs));
        expect(r.ok, JSON.stringify(r)).toBe(true);
        expect(performance.now() - t0).toBeLessThan(1500);
      });
    });
  }

  it('the RSI example colours each bar by the 50 level', () => {
    const ex = EXAMPLES.find((e) => e.id === 'rsi-colour')!;
    const r = runOf(ex.code, c);
    if (!r.ok) throw new Error(r.error);
    const p = r.result.plots[0];
    p.colors!.forEach((col, i) => {
      if (Number.isNaN(p.data[i])) expect(col).toBeNull();
      else expect(col).toBe(p.data[i] >= 50 ? '#22c55e' : '#ef4444');
    });
  });

  it('previous-day lines start at the previous day\'s true high/low', () => {
    const ex = EXAMPLES.find((e) => e.id === 'prev-day')!;
    const r = runOf(ex.code, c, { days: 5 });
    if (!r.ok) throw new Error(r.error);
    const lines = (r.result.shapes ?? []).filter((s) => s.kind === 'line');
    expect(lines.length).toBeGreaterThanOrEqual(2);
    const last = lines[lines.length - 1] as { t2: number | null };
    expect(last.t2).toBeNull(); // today's level extends to the right edge
    // first UTC day of the synthetic series: compute its high by hand
    const day = (t: number) => Math.floor(t / 86400);
    const d0 = day(c.t[0]);
    let hi = -Infinity;
    for (let i = 0; i < c.length; i++) if (day(c.t[i]) === d0) hi = Math.max(hi, c.h[i]);
    const all = runOf(ex.code, c, { days: 200 });
    if (!all.ok) throw new Error(all.error);
    const first = (all.result.shapes ?? []).filter((s) => s.kind === 'line')[0] as { p1: number };
    expect(first.p1).toBe(hi);
  });
});
