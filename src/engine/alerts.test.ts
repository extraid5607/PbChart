import { describe, it, expect } from 'vitest';
import { AlertEngine, crossed, lineValueAt, type Alert } from './alerts';

const base = { symbolId: 'X:A', trigger: 'once' as const, sound: true };

describe('crossed', () => {
  it('detects up / down / none', () => {
    expect(crossed(9, 11, 10, 10)).toBe('up');
    expect(crossed(11, 9, 10, 10)).toBe('down');
    expect(crossed(9, 9.5, 10, 10)).toBeNull();
    expect(crossed(9, 10, 10, 10)).toBe('up'); // touching counts
    expect(crossed(NaN, 10, 10, 10)).toBeNull();
  });
  it('works for two moving series', () => {
    expect(crossed(1, 3, 2, 2.5)).toBe('up');
    expect(crossed(3, 1, 2, 2.5)).toBe('down');
  });
});

describe('lineValueAt', () => {
  it('interpolates and extrapolates', () => {
    expect(lineValueAt(0, 10, 10, 20, 5)).toBe(15);
    expect(lineValueAt(0, 10, 10, 20, 20)).toBe(30);
    expect(lineValueAt(5, 7, 5, 9, 99)).toBe(7);
  });
});

describe('AlertEngine price alerts', () => {
  it('needs a baseline sample, then fires on a cross and (once) deactivates', () => {
    const e = new AlertEngine();
    e.add({ ...base, cond: { type: 'price', level: 100, dir: 'up' } });
    expect(e.onPrice('X:A', 99, 1)).toEqual([]); // baseline only
    expect(e.onPrice('X:A', 99.5, 2)).toEqual([]);
    const f = e.onPrice('X:A', 100.2, 3);
    expect(f.length).toBe(1);
    expect(f[0].alert.status).toBe('triggered');
    expect(e.onPrice('X:A', 98, 4)).toEqual([]);
    expect(e.onPrice('X:A', 101, 5)).toEqual([]); // already triggered
  });

  it('fires on a gap through the level', () => {
    const e = new AlertEngine();
    e.add({ ...base, cond: { type: 'price', level: 100, dir: 'any' } });
    e.onPrice('X:A', 95, 1);
    expect(e.onPrice('X:A', 110, 2).length).toBe(1);
  });

  it('respects direction and ignores other symbols', () => {
    const e = new AlertEngine();
    e.add({ ...base, cond: { type: 'price', level: 100, dir: 'down' } });
    e.onPrice('X:A', 90, 1);
    expect(e.onPrice('X:A', 105, 2)).toEqual([]); // up cross, wants down
    expect(e.onPrice('X:B', 50, 3)).toEqual([]);
    expect(e.onPrice('X:A', 99, 4).length).toBe(1);
  });

  it('every_time re-arms but is throttled by a cooldown', () => {
    const e = new AlertEngine();
    e.add({ ...base, trigger: 'every_time', cond: { type: 'price', level: 100, dir: 'any' } });
    e.onPrice('X:A', 99, 0);
    expect(e.onPrice('X:A', 101, 1000).length).toBe(1);
    expect(e.onPrice('X:A', 99, 2000).length).toBe(0); // inside the 30 s cooldown
    expect(e.onPrice('X:A', 101, 40_000).length).toBe(1);
    expect(e.list()[0].triggerCount).toBe(2);
    expect(e.list()[0].status).toBe('active');
  });

  it('every_crossing fires on every cross without cooldown', () => {
    const e = new AlertEngine();
    e.add({ ...base, trigger: 'every_crossing', cond: { type: 'price', level: 100, dir: 'any' } });
    e.onPrice('X:A', 99, 0);
    expect(e.onPrice('X:A', 101, 1000).length).toBe(1);
    expect(e.onPrice('X:A', 99, 2000).length).toBe(1);
    expect(e.onPrice('X:A', 101, 3000).length).toBe(1);
    expect(e.list()[0].triggerCount).toBe(3);
    expect(e.list()[0].status).toBe('active');
  });

  it('paused alerts do not fire; resetBaseline prevents false crosses after a gap in data', () => {
    const e = new AlertEngine();
    const a = e.add({ ...base, cond: { type: 'price', level: 100, dir: 'any' } });
    e.setStatus(a.id, 'paused');
    e.onPrice('X:A', 90, 1);
    expect(e.onPrice('X:A', 110, 2)).toEqual([]);
    e.setStatus(a.id, 'active');
    e.onPrice('X:A', 90, 3);
    e.resetBaseline('X:A');
    expect(e.onPrice('X:A', 110, 4)).toEqual([]); // first sample after reset is only a baseline
  });

  it('notifies listeners and change subscribers', () => {
    const e = new AlertEngine();
    const seen: string[] = [];
    let changes = 0;
    e.onFire((f) => seen.push(f.detail));
    e.onChange(() => changes++);
    e.add({ ...base, cond: { type: 'price', level: 10, dir: 'up' } });
    e.onPrice('X:A', 9, 1);
    e.onPrice('X:A', 11, 2);
    expect(seen.length).toBe(1);
    expect(changes).toBeGreaterThanOrEqual(2);
  });

  it('line alerts follow the line through time', () => {
    const e = new AlertEngine();
    // line rises 1 per second: at t=100s value is 100
    e.add({ ...base, cond: { type: 'line', drawingId: 'd1', t1: 0, p1: 0, t2: 100, p2: 100, dir: 'up' } });
    e.onPrice('X:A', 90, 100_000);
    expect(e.onPrice('X:A', 105, 100_000).length).toBe(1);
  });

  it('removeForDrawing deletes only that drawing’s alerts', () => {
    const e = new AlertEngine();
    e.add({ ...base, cond: { type: 'line', drawingId: 'd1', t1: 0, p1: 0, t2: 1, p2: 1, dir: 'any' } });
    e.add({ ...base, cond: { type: 'price', level: 1, dir: 'any' } });
    e.removeForDrawing('d1');
    expect(e.list().length).toBe(1);
  });
});

describe('AlertEngine indicator alerts', () => {
  const mk = (op: 'cross_above' | 'cross_below' | 'above' | 'below'): Alert => ({
    id: 'i1', symbolId: 'X:A', interval: '5m', trigger: 'once', sound: false, status: 'active', createdAt: 0, triggerCount: 0,
    cond: { type: 'indicator', defId: 'rsi', inputs: {}, plotId: 'rsi', op, level: 70 },
  });
  it('cross_above fires only on the cross bar', () => {
    const e = new AlertEngine([mk('cross_above')]);
    expect(e.onIndicator('i1', 65, 68, 100, 1)).toBeNull();
    expect(e.onIndicator('i1', 68, 72, 100, 2)).not.toBeNull();
  });
  it('above/below are level conditions; NaN never fires', () => {
    const e = new AlertEngine([mk('below')]);
    expect(e.onIndicator('i1', 50, NaN, 1, 1)).toBeNull();
    expect(e.onIndicator('i1', 50, 40, 1, 2)).not.toBeNull();
  });
});
