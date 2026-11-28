import { describe, expect, it } from 'vitest';
import type { CandleArrays, IndicatorDef, Shape } from '../indicators/types';
import type { Candle, DepthSnapshot, Trade } from '../types';
import { atr } from './helpers';
import { DepthHeatmapBuffer } from './heatmap';
import { FootprintAggregator, stackedImbalances } from './footprint';
import { SMC_INDICATORS } from './smc';
import { analyzeStructure } from './smcEngine';
import { TickRuleClassifier } from './tickRule';
import { computeVolumeProfile } from './volumeProfile';

const cd = (t: number, o: number, h: number, l: number, c: number, v = 1): Candle => ({ t, o, h, l, c, v });

function arrays(rows: [number, number, number, number][], step = 60): CandleArrays {
  const n = rows.length;
  const a: CandleArrays = { t: new Float64Array(n), o: new Float64Array(n), h: new Float64Array(n), l: new Float64Array(n), c: new Float64Array(n), v: new Float64Array(n).fill(1), length: n, intervalSec: step, tz: 'UTC' };
  rows.forEach(([h, l, o, c], i) => {
    a.t[i] = 1_700_000_000 + i * step;
    a.o[i] = o;
    a.h[i] = h;
    a.l[i] = l;
    a.c[i] = c;
  });
  return a;
}

// ------------------------------------------------------------------------------------------------ volume profile
describe('computeVolumeProfile', () => {
  it('matches a hand-computed 3-candle example', () => {
    // range 0..4, 4 rows of height 1
    const p = computeVolumeProfile([cd(1, 0, 4, 0, 4, 40), cd(2, 2, 2, 0, 0, 20), cd(3, 3, 3.5, 3, 3.5, 8)], { rows: 4 })!;
    expect(p.rows.map((r) => r.vol)).toEqual([20, 20, 10, 18]);
    expect(p.rows.map((r) => r.buyVol)).toEqual([10, 10, 10, 18]);
    expect(p.rows.map((r) => r.sellVol)).toEqual([10, 10, 0, 0]);
    expect(p.totalVol).toBe(68);
    expect(p.pocIndex).toBe(1); // tie between rows 0 and 1 -> the one nearer the middle
    expect([p.val, p.vah]).toEqual([1, 4]);
    expect(p.rowHeight).toBe(1);
  });

  it('conserves volume and handles a symmetric distribution', () => {
    const sym = computeVolumeProfile([cd(1, 0, 1, 0, 1, 1), cd(2, 1, 2, 1, 2, 2), cd(3, 2, 3, 2, 3, 5), cd(4, 3, 4, 3, 4, 2), cd(5, 4, 5, 4, 5, 1)], { rows: 5 })!;
    expect(sym.pocIndex).toBe(2);
    expect([sym.val, sym.vah]).toEqual([2, 5]); // ties extend upward
    const rnd: Candle[] = [];
    let s = 7;
    const r = (): number => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
    for (let i = 0; i < 300; i++) {
      const o = 100 + r() * 10;
      const c = o + (r() - 0.5) * 3;
      rnd.push(cd(i, o, Math.max(o, c) + r(), Math.min(o, c) - r(), c, 100 + r() * 900));
    }
    for (const rows of [1, 7, 24, 200]) {
      const p = computeVolumeProfile(rnd, { rows })!;
      const sum = p.rows.reduce((a, x) => a + x.vol, 0);
      expect(Math.abs(sum - p.totalVol)).toBeLessThan(1e-9);
      expect(p.rows.every((x) => Math.abs(x.buyVol + x.sellVol - x.vol) < 1e-9)).toBe(true);
      expect(p.vah).toBeGreaterThan(p.val);
      expect(p.vah - p.val).toBeGreaterThanOrEqual(p.rowHeight - 1e-12);
    }
  });

  it('value area covers at least the requested share', () => {
    const rnd: Candle[] = Array.from({ length: 100 }, (_, i) => cd(i, 100, 101 + (i % 7), 99 - (i % 5), 100, 10 + i));
    const p = computeVolumeProfile(rnd, { rows: 30, valueAreaPct: 0.7 })!;
    const inside = p.rows.filter((x) => x.pLow >= p.val - 1e-9 && x.pHigh <= p.vah + 1e-9).reduce((a, x) => a + x.vol, 0);
    expect(inside / p.totalVol).toBeGreaterThanOrEqual(0.7 - 1e-9);
  });

  it('returns null for degenerate input', () => {
    expect(computeVolumeProfile([], { rows: 10 })).toBeNull();
    expect(computeVolumeProfile([cd(1, 5, 5, 5, 5, 10)], { rows: 10 })).toBeNull(); // no price range
    expect(computeVolumeProfile([cd(1, 1, 2, 0, 1, 0)], { rows: 10 })).toBeNull(); // no volume
    expect(computeVolumeProfile([cd(1, 1, NaN, 0, 1, 5)], { rows: 10 })).toBeNull();
  });

  it('puts a zero-range candle in a single row', () => {
    const p = computeVolumeProfile([cd(1, 0, 10, 0, 10, 10), cd(2, 5, 5, 5, 5, 100)], { rows: 10 })!;
    expect(p.rows[5].vol).toBeCloseTo(101, 9);
  });
});

// ------------------------------------------------------------------------------------------------ tick rule
describe('TickRuleClassifier', () => {
  it('sets a baseline first, then classifies upticks, downticks and zero ticks', () => {
    const c = new TickRuleClassifier();
    expect(c.push(100, 1000, 1)).toBeNull();
    expect(c.push(100.05, 1010, 2)).toMatchObject({ side: 'buy', q: 10, p: 100.05, t: 2, approx: true });
    expect(c.push(100, 1025, 3)).toMatchObject({ side: 'sell', q: 15 });
    expect(c.push(100, 1030, 4)).toMatchObject({ side: 'sell', q: 5 }); // zero tick keeps the last side
    expect(c.push(100.1, 1031, 5)).toMatchObject({ side: 'buy', q: 1 });
  });
  it('ignores updates without new volume and tiny reversals, re-baselines on a new session', () => {
    const c = new TickRuleClassifier();
    c.push(100, 1000, 1);
    expect(c.push(101, 1000, 2)).toBeNull();
    expect(c.push(101, 990, 3)).toBeNull(); // out-of-order packet
    expect(c.push(101.5, 1010, 4)).toMatchObject({ q: 10 }); // baseline stayed at 1000
    expect(c.push(102, 50, 5)).toBeNull(); // new session
    expect(c.push(102.5, 80, 6)).toMatchObject({ side: 'buy', q: 30 });
  });
  it('prefers bid/ask when given and accounts for every share of volume', () => {
    const c = new TickRuleClassifier();
    c.push(100, 0, 0);
    expect(c.push(100.1, 5, 1, 99.9, 100.1)).toMatchObject({ side: 'buy' });
    expect(c.push(100.1, 8, 2, 99.9, 100.1)).toMatchObject({ side: 'buy' });
    expect(c.push(99.9, 12, 3, 99.9, 100.1)).toMatchObject({ side: 'sell' });
    const c2 = new TickRuleClassifier();
    let cum = 500;
    c2.push(10, cum, 0);
    let total = 0;
    let x = 3;
    for (let i = 1; i < 200; i++) {
      x = (x * 48271) % 2147483647;
      cum += x % 40;
      const t = c2.push(10 + ((x >> 3) % 5) * 0.05, cum, i);
      if (t) total += t.q;
    }
    expect(total).toBe(cum - 500);
  });
  it('rejects garbage', () => {
    const c = new TickRuleClassifier();
    expect(c.push(NaN, 1, 1)).toBeNull();
    expect(c.push(1, -5, 1)).toBeNull();
  });
});

// ------------------------------------------------------------------------------------------------ footprint
const T0 = 1_700_000_040; // a multiple of 60
const tr = (offMs: number, p: number, q: number, side: 'buy' | 'sell', approx?: boolean): Trade => ({ t: T0 * 1000 + offMs, p, q, side, approx });

describe('FootprintAggregator', () => {
  const trades = [tr(100, 100, 5, 'sell'), tr(200, 100, 2, 'buy'), tr(300, 100.5, 10, 'buy'), tr(400, 100.5, 1, 'sell'), tr(500, 101, 3, 'buy'), tr(600, 99.5, 4, 'sell'), tr(700, 99.5, 20, 'sell')];
  it('builds levels, delta, volume, POC and diagonal imbalances', () => {
    const f = new FootprintAggregator({ rowSize: 0.5, intervalSec: 60 });
    f.addTrades(trades);
    const b = f.getBar(T0)!;
    expect(b.levels.map((l) => [l.price, l.bid, l.ask])).toEqual([[99.5, 24, 0], [100, 5, 2], [100.5, 1, 10], [101, 0, 3]]);
    expect(b.delta).toBe(15 - 30);
    expect(b.volume).toBe(45);
    expect(b.pocPrice).toBe(99.5);
    expect([b.o, b.h, b.l, b.c]).toEqual([100, 101, 99.5, 99.5]);
    expect(b.buyImbalances).toEqual([101]); // ask 3 >= 3 * bid 1 one row below
    expect(b.sellImbalances).toEqual([99.5]); // bid 24 >= 3 * ask 2 one row above
    expect(b.approx).toBe(false);
  });
  it('is independent of arrival order and flags approximate trades', () => {
    const a = new FootprintAggregator({ rowSize: 0.5, intervalSec: 60 });
    const b = new FootprintAggregator({ rowSize: 0.5, intervalSec: 60 });
    a.addTrades(trades);
    b.addTrades([...trades].reverse());
    expect(b.getBar(T0)!.levels).toEqual(a.getBar(T0)!.levels);
    expect([b.getBar(T0)!.o, b.getBar(T0)!.c]).toEqual([100, 99.5]);
    a.addTrade(tr(800, 100, 1, 'buy', true));
    expect(a.getBar(T0)!.approx).toBe(true);
  });
  it('does not let float noise flip a price into the neighbouring row', () => {
    const f = new FootprintAggregator({ rowSize: 0.05, intervalSec: 60 });
    f.addTrades([tr(1, 100.075, 1, 'buy'), tr(2, 100.07500000000002, 1, 'buy'), tr(3, 100.1, 1, 'buy'), tr(4, 0.1 + 0.2, 1, 'buy'), tr(5, 0.3, 1, 'sell')]);
    const levels = f.getBar(T0)!.levels;
    const at = (p: number): number => levels.find((l) => l.price === p)?.ask ?? -1;
    expect(at(100.1)).toBe(3); // 100.075 sits on a row edge and belongs to the upper row, together with 100.1
    expect(levels.find((l) => l.price === 0.3)).toMatchObject({ ask: 1, bid: 1 });
    expect(levels.every((l) => Number.isInteger(Math.round(l.price * 100)) && Math.abs(l.price * 100 - Math.round(l.price * 100)) < 1e-9)).toBe(true);
  });
  it('buckets by a custom bar-open resolver (09:15 IST sessions)', () => {
    const open = 1_700_000_000;
    const f = new FootprintAggregator({ rowSize: 1, intervalSec: 300, barTime: (t) => open + Math.floor((t - open) / 300) * 300 });
    f.addTrade({ t: (open + 299) * 1000, p: 10, q: 1, side: 'buy' });
    f.addTrade({ t: (open + 300) * 1000, p: 10, q: 1, side: 'buy' });
    expect(f.getBars().map((b) => b.t)).toEqual([open, open + 300]);
  });
  it('keeps cumulative delta over retained bars and evicts the oldest bars', () => {
    const f = new FootprintAggregator({ rowSize: 1, intervalSec: 60, maxBars: 3 });
    for (let i = 0; i < 5; i++) f.addTrade({ t: (T0 + i * 60) * 1000, p: 10, q: i + 1, side: i % 2 ? 'sell' : 'buy' });
    const bars = f.getBars();
    expect(bars.map((b) => b.t)).toEqual([T0 + 120, T0 + 180, T0 + 240]);
    expect(bars.map((b) => b.cumDelta)).toEqual([3, 3 - 4, 3 - 4 + 5]);
    f.addTrade({ t: T0 * 1000, p: 10, q: 99, side: 'buy' }); // older than everything retained at capacity: dropped
    expect(f.getBars().length).toBe(3);
    expect(f.getBar(T0)).toBeUndefined();
  });
  it('uses exact candle OHLC when provided', () => {
    const f = new FootprintAggregator({ rowSize: 0.5, intervalSec: 60 });
    f.addTrades(trades);
    f.setCandle({ t: T0, o: 99.9, h: 101.2, l: 99.4, c: 100.8, v: 45 });
    const b = f.getBar(T0)!;
    expect([b.o, b.h, b.l, b.c]).toEqual([99.9, 101.2, 99.4, 100.8]);
  });
  it('merges rows losslessly for integer multiples of the old size and clears otherwise', () => {
    const f = new FootprintAggregator({ rowSize: 0.5, intervalSec: 60 });
    f.addTrades(trades);
    f.setRowSize(1);
    const b = f.getBar(T0)!;
    expect(b.volume).toBe(45);
    expect(b.delta).toBe(-15);
    expect(b.levels.length).toBeLessThan(4);
    f.setRowSize(0.75);
    expect(f.size).toBe(0);
  });
  it('finds stacked imbalances', () => {
    const f = new FootprintAggregator({ rowSize: 1, intervalSec: 60, imbalanceRatio: 3 });
    // bids at 10..12 are small, asks one row above are large -> buy imbalances at 11, 12, 13
    const ts: Trade[] = [];
    [10, 11, 12].forEach((p) => ts.push({ t: T0 * 1000 + p, p, q: 1, side: 'sell' }));
    [11, 12, 13].forEach((p) => ts.push({ t: T0 * 1000 + p * 10, p, q: 10, side: 'buy' }));
    f.addTrades(ts);
    const runs = stackedImbalances(f.getBar(T0)!, 3);
    expect(runs).toContainEqual({ side: 'buy', from: 11, to: 13, count: 3 });
  });
  it('rejects bad input', () => {
    expect(() => new FootprintAggregator({ rowSize: 0, intervalSec: 60 })).toThrow();
    const f = new FootprintAggregator({ rowSize: 1, intervalSec: 60 });
    f.addTrade({ t: NaN, p: 1, q: 1, side: 'buy' });
    f.addTrade({ t: 1, p: 1, q: 0, side: 'buy' });
    expect(f.size).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------------ heatmap
const snap = (t: number, bids: [number, number][], asks: [number, number][]): DepthSnapshot => ({ t, bids: bids.map(([p, q]) => ({ p, q })), asks: asks.map(([p, q]) => ({ p, q })) });

describe('DepthHeatmapBuffer', () => {
  it('bins levels (edge -> upper row), sums within a snapshot and keeps the max per column', () => {
    const h = new DepthHeatmapBuffer({ colMs: 500, maxCols: 10, rows: 10 });
    h.setWindow(100, 1); // pLow = 95
    h.push(snap(1000, [[99.2, 3], [99.9, 2]], [[100, 7]]));
    h.push(snap(1200, [[99.2, 1]], [[100.4, 1]])); // same column: max-merge
    const g = h.grid()!;
    expect(g).toMatchObject({ t0: 1000, colMs: 500, cols: 1, rows: 10, pLow: 95, rowSize: 1 });
    const col = Array.from(g.data.slice(0, 10));
    expect(col[4]).toBe(5); // 99.2 and 99.9 share row [99,100): 3+2
    expect(col[5]).toBe(7); // 100.0 is on the edge -> upper row; the later 100.4 (1) does not lower the max
    expect(g.maxQty).toBe(7);
  });
  it('lays columns out in time order, fills gaps with zeros and evicts through the ring', () => {
    const h = new DepthHeatmapBuffer({ colMs: 100, maxCols: 4, rows: 4 });
    h.setWindow(10, 1);
    h.push(snap(0, [[9, 1]], []));
    h.push(snap(250, [[9, 2]], []));
    let g = h.grid()!;
    expect(g.cols).toBe(3);
    expect(g.data[0 * 4 + 1]).toBe(1);
    expect(g.data[1 * 4 + 1]).toBe(0);
    expect(g.data[2 * 4 + 1]).toBe(2);
    h.push(snap(700, [[9, 5]], [])); // column 7: ring keeps columns 4..7 only
    g = h.grid()!;
    expect(g.t0).toBe(400);
    expect(g.cols).toBe(4);
    expect(g.data[3 * 4 + 1]).toBe(5);
    expect(g.data.slice(0, 12).every((v) => v === 0)).toBe(true);
    h.push(snap(0, [[9, 9]], [])); // too old to store: ignored
    expect(h.grid()!.data.slice(0, 4).every((v) => v === 0)).toBe(true);
  });
  it('re-bins on a small shift, clears on a big one, ignores prices outside the window', () => {
    const h = new DepthHeatmapBuffer({ colMs: 100, maxCols: 4, rows: 10 });
    h.setWindow(100, 1); // pLow 95
    h.push(snap(0, [[99.5, 4], [200, 9]], []));
    h.setWindow(102, 1); // pLow 97: the 99.5 level moves from row 4 to row 2
    let g = h.grid()!;
    expect(g.pLow).toBe(97);
    expect(g.data[2]).toBe(4);
    expect(g.data[4]).toBe(0);
    h.setWindow(140, 1);
    expect(h.grid()).toBeNull();
    h.clear();
    expect(h.grid()).toBeNull();
  });
});

// ------------------------------------------------------------------------------------------------ SMC
// Hand-built series, swingLen = 2. Rows are [high, low, open, close].
//   pivot high 15 @4 (confirmed @6) -> first close above it is bar 12 => BOS (+1)
//   pivot low 8 @8 (confirmed @10); pivot high 16 @12 (confirmed @14) is HH; pivot low 9.5 @17 (confirmed @19) is HL
//   bar 21 closes at 8.8 < 9.5 => CHoCH (-1)
const HAND: [number, number, number, number][] = [
  [10, 9, 9.2, 9.8], [11, 9.5, 9.8, 10.8], [12, 10.5, 10.8, 11.8], [13, 11.5, 11.8, 12.8], [15, 12.5, 12.8, 14.0], [14, 12, 14.0, 12.5], [13, 11, 12.5, 11.5],
  [12, 10, 11.5, 10.5], [11, 8, 10.5, 8.5], [12, 9, 8.5, 11.5], [13, 10.5, 11.5, 12.5], [14, 12, 12.5, 13.5], [16, 13.5, 13.5, 15.5], [15, 14, 15.5, 14.5],
  [14.5, 13, 14.5, 13.5], [14, 12.5, 13.5, 12.8], [13.5, 11, 12.8, 11.5], [12.5, 9.5, 11.5, 9.8], [11, 9.6, 9.8, 10.2], [12, 9.8, 10.2, 11.5], [12.5, 10.5, 11.5, 11.0], [11.5, 8.5, 11.0, 8.8],
];
const def = (id: string): IndicatorDef => SMC_INDICATORS.find((d) => d.id === id)!;
const run = (id: string, a: CandleArrays, inp: Record<string, number | boolean | string> = {}): Shape[] => {
  const d = def(id);
  const base = Object.fromEntries(d.inputs.map((i) => [i.key, i.default]));
  return d.compute(a, { ...base, ...inp }).shapes ?? [];
};

describe('SMC structure engine', () => {
  const a = arrays(HAND);
  it('finds the expected pivots, labels, BOS and CHoCH', () => {
    const r = analyzeStructure(a, { swingLen: 2, useClose: true });
    expect(r.pivots.map((p) => [p.kind, p.idx, p.price, p.confirmedAt, p.label])).toEqual([
      ['high', 4, 15, 6, null],
      ['low', 8, 8, 10, null],
      ['high', 12, 16, 14, 'HH'],
      ['low', 17, 9.5, 19, 'HL'],
    ]);
    expect(r.breaks.map((b) => [b.type, b.dir, b.pivot.idx, b.breakIdx])).toEqual([
      ['BOS', 1, 4, 12],
      ['CHoCH', -1, 17, 21],
    ]);
  });
  it('wick mode breaks earlier than close mode', () => {
    const wick = analyzeStructure(a, { swingLen: 2, useClose: false });
    expect(wick.breaks[0].breakIdx).toBeLessThanOrEqual(12);
    expect(wick.breaks[0].type).toBe('BOS');
  });
  it('renders structure shapes', () => {
    const s = run('smc_structure', a, { swingLen: 2 });
    const lines = s.filter((x) => x.kind === 'line');
    expect(lines.length).toBe(2);
    expect(lines[0]).toMatchObject({ t1: a.t[4], t2: a.t[12], p1: 15, p2: 15, style: 'dashed' });
    expect(lines[1]).toMatchObject({ t1: a.t[17], t2: a.t[21], p1: 9.5 });
    const texts = s.filter((x) => x.kind === 'label').map((x) => (x as { text: string }).text);
    expect(texts).toEqual(expect.arrayContaining(['BOS', 'CHoCH', 'HH', 'HL']));
  });
  it('finds fair value gaps and their mitigation', () => {
    const s = run('smc_fvg', a, { minSize: 0, showMitigated: true, maxBoxes: 100 }).filter((x) => x.kind === 'box');
    // bar 12 low 13.5 > bar 10 high 13: bullish gap [13, 13.5] starting at bar 11, mitigated by bar 14 (low 13)
    expect(s).toContainEqual(expect.objectContaining({ t1: a.t[11], p1: 13, p2: 13.5, t2: a.t[14] }));
    const hidden = run('smc_fvg', a, { minSize: 0, showMitigated: false, maxBoxes: 100 });
    expect(hidden.some((x) => x.kind === 'box' && x.p1 === 13 && x.p2 === 13.5)).toBe(false);
  });
  it('finds order blocks', () => {
    const s = run('smc_ob', a, { swingLen: 2, showMitigated: true }).filter((x) => x.kind === 'box');
    // bullish OB: the last bearish candle at/before the low of the move (bar 8: 8..11); bearish OB: bar 19 (9.8..12)
    expect(s).toContainEqual(expect.objectContaining({ t1: a.t[8], p1: 8, p2: 11, t2: null }));
    expect(s).toContainEqual(expect.objectContaining({ t1: a.t[19], p1: 9.8, p2: 12, t2: null }));
  });
  it('draws premium/discount from the latest confirmed swing range', () => {
    const s = run('smc_premium_discount', a, { swingLen: 2, maxRanges: 1 });
    const boxes = s.filter((x) => x.kind === 'box');
    expect(boxes).toEqual([expect.objectContaining({ p1: 12.75, p2: 16, t1: a.t[12], t2: null }), expect.objectContaining({ p1: 9.5, p2: 12.75, t1: a.t[12], t2: null })]);
    expect(s.find((x) => x.kind === 'line')).toMatchObject({ p1: 12.75, p2: 12.75 });
    const all = run('smc_premium_discount', a, { swingLen: 2, maxRanges: 50 }).filter((x) => x.kind === 'box');
    expect(all.length).toBe(6); // ranges confirmed at bars 10, 14 and 19
  });
  it('finds equal highs and lows', () => {
    const rows: [number, number, number, number][] = [];
    for (let i = 0; i < 48; i++) {
      const base = [2, 3, 5, 3][i % 4];
      rows.push([base + 0.5 + (i === 14 ? 0.005 : 0), base - 0.5, base, base]);
    }
    const s = run('smc_eqhl', arrays(rows), { swingLen: 2, tolerance: 0.1 });
    const texts = s.filter((x) => x.kind === 'label').map((x) => (x as { text: string }).text);
    expect(texts).toContain('EQH');
    expect(texts).toContain('EQL');
    expect(s.filter((x) => x.kind === 'line').every((x) => (x as { style?: string }).style === 'dotted')).toBe(true);
  });
  it('ATR helper is NaN until the period is filled and equals the mean TR at that bar', () => {
    const x = atr(a, 5);
    expect(Number.isNaN(x[3])).toBe(true);
    let sum = 0;
    for (let i = 0; i < 5; i++) sum += i === 0 ? a.h[0] - a.l[0] : Math.max(a.h[i] - a.l[i], Math.abs(a.h[i] - a.c[i - 1]), Math.abs(a.l[i] - a.c[i - 1]));
    expect(x[4]).toBeCloseTo(sum / 5, 12);
  });
});

describe('SMC indicators never repaint', () => {
  // seeded pseudo-random walk with trends and ranges
  const rows: [number, number, number, number][] = [];
  let s = 12345;
  const r = (): number => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  let p = 100;
  for (let i = 0; i < 700; i++) {
    const drift = Math.sin(i / 40) * 0.25;
    const o = p;
    const c = o + drift + (r() - 0.5) * 1.6;
    rows.push([Math.max(o, c) + r() * 0.5, Math.min(o, c) - r() * 0.5, o, c]);
    p = c;
  }
  const full = arrays(rows);
  const prefix = (k: number): CandleArrays => arrays(rows.slice(0, k));
  const keyOf = (x: Shape): string => {
    const { t2: _t2, ...rest } = x as Shape & { t2?: number | null };
    return JSON.stringify(rest);
  };
  const t2Of = (x: Shape): number | null | undefined => (x as { t2?: number | null }).t2;

  for (const d of SMC_INDICATORS) {
    it(`${d.id}: everything in a prefix result survives unchanged in the full result (only t2 may be filled in)`, () => {
      const inp = { showMitigated: true, maxBoxes: 100000, maxRanges: 100000, minSize: 0 };
      const fullShapes = run(d.id, full, inp);
      expect(fullShapes.length).toBeGreaterThan(0);
      for (const k of [200, 400]) {
        const pre = run(d.id, prefix(k), inp);
        const index = new Map<string, Shape[]>();
        for (const f of fullShapes) index.set(keyOf(f), [...(index.get(keyOf(f)) ?? []), f]);
        for (const x of pre) {
          const cands = index.get(keyOf(x));
          expect(cands, `${d.id}@${k}: ${keyOf(x)} disappeared`).toBeDefined();
          const t2 = t2Of(x);
          if (t2 !== undefined && t2 !== null) expect(cands!.some((f) => t2Of(f) === t2)).toBe(true);
        }
      }
    });
  }

  it('all indicators run on empty and tiny inputs without throwing', () => {
    for (const d of SMC_INDICATORS) {
      for (const n of [0, 1, 3, 12]) {
        const a = arrays(Array.from({ length: n }, (_, i) => [10 + i, 9 + i, 9.5 + i, 9.8 + i] as [number, number, number, number]));
        expect(() => run(d.id, a)).not.toThrow();
      }
    }
  });
});
