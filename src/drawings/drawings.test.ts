import { describe, expect, it } from 'vitest';
import { clipLine, distToSegment, fibLevels, formatDuration, measureStats, pointInPoly, pointInRect, positionStats, snapToOHLC } from './geometry';
import { History } from './history';
import { applyHandle, defaultPosition, hitBody, hitHandle, layoutDrawing, moveDrawing, type View } from './layout';
import { TOOL_DEFS, TOOL_IDS, newDrawingId, validateDrawings, type Drawing } from './model';

// a fake 1000×500 pane: time 0..1000 maps to x 0..1000 (1 px per second), price 100..0 maps to y 0..500 (5 px per unit, inverted)
const view: View = {
  w: 1000,
  h: 500,
  interval: 60,
  fmt: (p) => p.toFixed(2),
  X: (t) => t,
  Y: (p) => (100 - p) * 5,
};

const mk = (tool: Drawing['tool'], points: { t: number; p: number }[], extra: Partial<Drawing> = {}): Drawing => ({ id: newDrawingId(), tool, points, style: { ...TOOL_DEFS[tool].style }, createdAt: 0, ...extra });

describe('geometry', () => {
  it('fib levels use the TradingView orientation (0 at the swing end, 1 at the start)', () => {
    const l = fibLevels(100, 200, [0, 0.5, 1, 1.618]);
    expect(l.map((x) => x.price)).toEqual([200, 150, 100, 200 + -100 * 1.618]);
  });
  it('positionStats: long & short, validity and R:R', () => {
    const s = positionStats(100, 98, 106, 'long');
    expect(s).toMatchObject({ risk: 2, reward: 6, rr: 3, valid: true });
    expect(s.riskPct).toBeCloseTo(2);
    expect(s.rewardPct).toBeCloseTo(6);
    const sh = positionStats(100, 102, 94, 'short');
    expect(sh).toMatchObject({ risk: 2, reward: 6, rr: 3, valid: true });
    expect(positionStats(100, 102, 106, 'long').valid).toBe(false);
  });
  it('measureStats', () => {
    const m = measureStats({ t: 0, p: 100 }, { t: 3600, p: 110 }, 300);
    expect(m).toEqual({ dPrice: 10, dPct: 10, bars: 12, seconds: 3600 });
    expect(formatDuration(3600 * 26)).toBe('1d 2h');
    expect(formatDuration(90 * 60)).toBe('1h 30m');
  });
  it('distToSegment', () => {
    expect(distToSegment(5, 5, 0, 0, 10, 0)).toBe(5);
    expect(distToSegment(-3, 4, 0, 0, 10, 0)).toBe(5); // clamps to the endpoint
    expect(distToSegment(1, 1, 3, 3, 3, 3)).toBeCloseTo(Math.hypot(2, 2));
  });
  it('pointInRect / pointInPoly', () => {
    expect(pointInRect(5, 5, 0, 0, 10, 10)).toBe(true);
    expect(pointInRect(5, 5, 10, 10, -10, -10)).toBe(true); // negative size
    expect(pointInRect(15, 5, 0, 0, 10, 10)).toBe(false);
    const tri = [0, 0, 10, 0, 0, 10];
    expect(pointInPoly(2, 2, tri)).toBe(true);
    expect(pointInPoly(8, 8, tri)).toBe(false);
  });
  it('clipLine clips segments and extends rays', () => {
    expect(clipLine(10, 10, 20, 10, 100, 100, false, false)).toEqual([10, 10, 20, 10]);
    expect(clipLine(10, 10, 20, 10, 100, 100, false, true)).toEqual([10, 10, 100, 10]);
    expect(clipLine(10, 10, 20, 10, 100, 100, true, true)).toEqual([0, 10, 100, 10]);
    expect(clipLine(200, 10, 300, 10, 100, 100, false, false)).toBeNull(); // fully outside
    expect(clipLine(-50, 50, 150, 50, 100, 100, false, false)).toEqual([0, 50, 100, 50]);
    expect(clipLine(5, 5, 5, 5, 100, 100, true, true)).toBeNull(); // degenerate
    const diag = clipLine(0, 0, 10, 10, 50, 100, false, true)!;
    expect(diag[2]).toBeCloseTo(50);
    expect(diag[3]).toBeCloseTo(50);
  });
  it('snapToOHLC: off / weak / strong', () => {
    const bar = { o: 100, h: 110, l: 95, c: 104 };
    expect(snapToOHLC(101, bar, 'off', 5)).toBe(101);
    expect(snapToOHLC(103, bar, 'weak', 5)).toBe(104); // 1 price = 5 px ≤ 12
    expect(snapToOHLC(102, bar, 'weak', 10)).toBe(102); // 2 away = 20 px > 12 → unchanged
    expect(snapToOHLC(107, bar, 'strong', 1)).toBe(110);
  });
});

describe('History', () => {
  it('undo/redo with truncation and cap', () => {
    const h = new History(3);
    h.reset('a');
    h.push('b');
    h.push('c');
    expect(h.undo()).toBe('b');
    expect(h.undo()).toBe('a');
    expect(h.undo()).toBeNull();
    expect(h.redo()).toBe('b');
    h.push('x'); // drops 'c'
    expect(h.canRedo).toBe(false);
    h.push('x'); // identical → ignored
    h.push('y');
    h.push('z');
    h.push('w'); // cap 3 → oldest dropped
    let n = 0;
    while (h.undo() !== null) n++;
    expect(n).toBe(3);
  });
});

describe('model validation', () => {
  it('drops malformed drawings and sanitises styles', () => {
    const good = mk('trendline', [
      { t: 1, p: 2 },
      { t: 3, p: 4 },
    ]);
    const out = validateDrawings([
      good,
      { id: 'x', tool: 'nope', points: [] },
      { ...good, id: 'bad-points', points: [{ t: 1, p: 2 }] },
      { ...good, id: 'nan', points: [{ t: NaN, p: 1 }, { t: 1, p: 1 }] },
      { ...good, id: 'style', style: { color: 'javascript:alert(1)', width: 99, lineStyle: 'wavy' } },
      null,
      'str',
    ]);
    expect(out.map((d) => d.id)).toEqual([good.id, 'style']);
    expect(out[1].style.color).toBe(TOOL_DEFS.trendline.style.color); // unsafe colour rejected
    expect(out[1].style.width).toBe(6); // clamped
    expect(out[1].style.lineStyle).toBe('solid'); // unknown value → default
    expect(validateDrawings('nope')).toEqual([]);
  });
  it('position tools need exactly 3 stored points', () => {
    const p = defaultPosition({ t: 100, p: 200 }, 'long', 60);
    expect(validateDrawings([mk('long', p)])).toHaveLength(1);
    expect(validateDrawings([mk('long', p.slice(0, 2))])).toHaveLength(0);
  });
  it('JSON round trip is lossless', () => {
    const d = mk('fib', [
      { t: 10, p: 50 },
      { t: 90, p: 80 },
    ]);
    expect(validateDrawings(JSON.parse(JSON.stringify([d])))[0]).toMatchObject({ id: d.id, tool: d.tool, points: d.points, style: d.style });
  });
});

describe('layout + hit testing', () => {
  it('trendline: hit near the line, miss far, handles at the ends', () => {
    const d = mk('trendline', [
      { t: 100, p: 50 },
      { t: 300, p: 70 },
    ]);
    const L = layoutDrawing(d, view);
    expect(L.handles.map((h) => h.id)).toEqual(['p0', 'p1']);
    // midpoint (200, 60 → y=200)
    expect(hitBody(L, 200, 200, 6)).toBe(true);
    expect(hitBody(L, 200, 230, 6)).toBe(false);
    expect(hitHandle(L, 102, 252, 10)?.id).toBe('p0');
    expect(hitHandle(L, 600, 100, 10)).toBeNull();
  });
  it('ray extends to the right pane edge', () => {
    const d = mk('ray', [
      { t: 100, p: 50 },
      { t: 200, p: 50 },
    ]);
    const ln = layoutDrawing(d, view).lines[0];
    expect(ln.x2).toBe(1000);
  });
  it('future points (beyond the last bar) lay out fine', () => {
    const d = mk('trendline', [
      { t: 900, p: 50 },
      { t: 1500, p: 60 },
    ]);
    const L = layoutDrawing(d, view);
    expect(L.handles[1].x).toBe(1500); // handle may be off-pane; the line is clipped
    expect(L.lines[0].x2).toBeLessThanOrEqual(1000);
  });
  it('hline and vline are one-axis', () => {
    const h = layoutDrawing(mk('hline', [{ t: 0, p: 40 }]), view).lines[0];
    expect([h.x1, h.x2, h.y1]).toEqual([0, 1000, 300]);
    const v = layoutDrawing(mk('vline', [{ t: 400, p: 0 }]), view).lines[0];
    expect([v.x1, v.y1, v.y2]).toEqual([400, 0, 500]);
  });
  it('rect: interior is hittable, corners are handles', () => {
    const d = mk('rect', [
      { t: 100, p: 80 },
      { t: 300, p: 40 },
    ]);
    const L = layoutDrawing(d, view);
    expect(hitBody(L, 200, 200, 4)).toBe(true);
    expect(hitBody(L, 500, 200, 4)).toBe(false);
    expect(L.handles).toHaveLength(4);
  });
  it('fib: draws one line per level plus the diagonal', () => {
    const d = mk('fib', [
      { t: 100, p: 40 },
      { t: 300, p: 80 },
    ]);
    const L = layoutDrawing(d, view);
    expect(L.lines).toHaveLength(7 + 1);
    expect(L.labels).toHaveLength(7);
    expect(L.labels[4].text).toBe('0.618 (' + (80 + (40 - 80) * 0.618).toFixed(2) + ')');
  });
  it('long position: default risk/reward is 1:2 and handles edit stop/target/width only', () => {
    const pts = defaultPosition({ t: 200, p: 50 }, 'long', 60);
    expect(pts[1].p).toBeCloseTo(49.5);
    expect(pts[2].p).toBeCloseTo(51);
    expect(pts[2].t).toBe(200 + 60 * 20);
    const d = mk('long', pts);
    const L = layoutDrawing(d, view);
    expect(L.labels.some((l) => l.text.includes('R:R 2.00'))).toBe(true);
    const moved = applyHandle(d, 'stop', 999, 48, 60);
    expect(moved.points[1]).toEqual({ t: pts[1].t, p: 48 }); // time of the stop is not editable
    const wide = applyHandle(d, 'w', 100, 0, 60);
    expect(wide.points[2].t).toBe(200 + 60); // can't collapse below one bar
    const short = defaultPosition({ t: 200, p: 50 }, 'short', 60);
    expect(short[1].p).toBeGreaterThan(50);
    expect(short[2].p).toBeLessThan(50);
  });
  it('measure: label carries delta, % and bars', () => {
    const d = mk('measure', [
      { t: 0, p: 50 },
      { t: 600, p: 55 },
    ]);
    const lb = layoutDrawing(d, view).labels[0].text;
    expect(lb).toContain('+5.00');
    expect(lb).toContain('+10.00%');
    expect(lb).toContain('10 bars');
  });
  it('channel: parallel line passes through the third point', () => {
    const d = mk('channel', [
      { t: 100, p: 40 },
      { t: 300, p: 60 },
      { t: 200, p: 65 }, // line value at t=200 is 50 → offset 15
    ]);
    const L = layoutDrawing(d, view);
    const par = L.lines[1];
    expect(par.y1).toBeCloseTo((100 - 55) * 5); // 40 + 15 at t=100
    expect(par.y2).toBeCloseTo((100 - 75) * 5); // 60 + 15 at t=300
  });
  it('layout is empty (no crash) when the time scale is not ready', () => {
    const blind: View = { ...view, X: () => null };
    expect(layoutDrawing(mk('rect', [{ t: 1, p: 1 }, { t: 2, p: 2 }]), blind).polys).toHaveLength(0);
  });
  it('moveDrawing keeps one-axis tools on their axis', () => {
    expect(moveDrawing(mk('hline', [{ t: 5, p: 10 }]), 100, 3).points[0]).toEqual({ t: 5, p: 13 });
    expect(moveDrawing(mk('vline', [{ t: 5, p: 10 }]), 100, 3).points[0]).toEqual({ t: 105, p: 10 });
  });
  it('every extended tool validates and renders without errors', () => {
    const candles = Array.from({ length: 10 }, (_, i) => ({ t: i * 60, o: 50 + i, h: 55 + i, l: 45 + i, c: 52 + i, v: 100 + i * 10 }));
    const vWithCandles: View = { ...view, candles };
    for (const id of TOOL_IDS) {
      const def = TOOL_DEFS[id];
      const count = id === 'long' || id === 'short' ? 3 : def.freehand || def.poly ? 4 : def.points;
      const pts = Array.from({ length: count }, (_, i) => ({ t: (i + 1) * 60, p: 40 + i * 8 }));
      const raw = mk(id, pts);
      const validated = validateDrawings([raw]);
      expect(validated.length, id).toBe(1);
      const L = layoutDrawing(validated[0], vWithCandles);
      expect(L.lines.length + L.polys.length + L.labels.length, id).toBeGreaterThan(0);
    }
  });
});
