import { describe, expect, it } from 'vitest';
import { LocalBook, type DepthDiff } from './orderBook';

const ev = (U: number, u: number, b: [string, string][] = [], a: [string, string][] = []): DepthDiff => ({ U, u, b, a });
const base = (): [[string, string][], [string, string][]] => [
  [
    ['99.9', '2'],
    ['99.8', '3'],
  ],
  [
    ['100.1', '1'],
    ['100.2', '4'],
  ],
];

describe('LocalBook', () => {
  it('is not ready and emits nothing before a snapshot', () => {
    const b = new LocalBook();
    expect(b.ready).toBe(false);
    expect(b.snapshot(1)).toBeNull();
  });

  it('replays buffered events after the snapshot and drops the ones it already covers', () => {
    const b = new LocalBook();
    expect(b.onDiff(ev(95, 99, [['99.9', '9']]))).toBe('ok'); // older than the snapshot: must be ignored
    expect(b.onDiff(ev(100, 103, [['99.9', '5']], [['100.1', '0']]))).toBe('ok'); // bridges lastUpdateId=101
    expect(b.onDiff(ev(104, 104, [['99.7', '7']]))).toBe('ok');
    const [bids, asks] = base();
    expect(b.loadSnapshot(101, bids, asks)).toBe('ok');
    const s = b.snapshot(5)!;
    expect(s.bids.map((l) => [l.p, l.q])).toEqual([
      [99.9, 5],
      [99.8, 3],
      [99.7, 7],
    ]);
    expect(s.asks.map((l) => [l.p, l.q])).toEqual([[100.2, 4]]); // 100.1 was removed (qty 0)
  });

  it('reports a gap when the snapshot is too old to bridge to the stream', () => {
    const b = new LocalBook();
    b.onDiff(ev(200, 205));
    const [bids, asks] = base();
    expect(b.loadSnapshot(100, bids, asks)).toBe('gap');
    expect(b.ready).toBe(false);
  });

  it('applies a continuous chain and flags a missing event', () => {
    const b = new LocalBook();
    const [bids, asks] = base();
    b.loadSnapshot(10, bids, asks);
    expect(b.onDiff(ev(11, 12, [['99.5', '1']]))).toBe('ok');
    expect(b.onDiff(ev(13, 13, [['99.4', '2']]))).toBe('ok');
    expect(b.onDiff(ev(15, 16, [['99.3', '2']]))).toBe('gap'); // 14 never arrived
    // the faulty event must not have been applied
    expect(b.snapshot(1)!.bids.some((l) => l.p === 99.3)).toBe(false);
  });

  it('ignores duplicates and garbage without touching the book', () => {
    const b = new LocalBook();
    const [bids, asks] = base();
    b.loadSnapshot(10, bids, asks);
    b.onDiff(ev(11, 11, [['99.9', '8']]));
    expect(b.onDiff(ev(11, 11, [['99.9', '1']]))).toBe('ok'); // duplicate
    expect(b.onDiff({ U: NaN, u: 1, b: [], a: [] })).toBe('ok');
    expect(b.onDiff(ev(12, 12, [['abc', 'x']]))).toBe('ok');
    expect(b.snapshot(1)!.bids[0]).toEqual({ p: 99.9, q: 8 });
  });

  it('limits the emitted levels to ±pct around the mid and sorts best first', () => {
    const b = new LocalBook();
    b.loadSnapshot(
      1,
      [
        ['99.9', '1'],
        ['90', '5'],
        ['99.5', '2'],
      ],
      [
        ['100.1', '1'],
        ['110', '5'],
        ['100.5', '2'],
      ],
    );
    const s = b.snapshot(1, 0.02)!;
    expect(s.bids.map((l) => l.p)).toEqual([99.9, 99.5]);
    expect(s.asks.map((l) => l.p)).toEqual([100.1, 100.5]);
  });

  it('refuses to emit a crossed book', () => {
    const b = new LocalBook();
    b.loadSnapshot(1, [['100', '1']], [['101', '1']]);
    b.onDiff(ev(2, 2, [['102', '1']]));
    expect(b.snapshot(1)).toBeNull();
  });

  it('asks for a resync when too many events pile up before any snapshot', () => {
    const b = new LocalBook();
    let r: string = 'ok';
    for (let i = 0; i < 1600 && r === 'ok'; i++) r = b.onDiff(ev(i, i));
    expect(r).toBe('gap');
  });

  it('keeps memory bounded', () => {
    const b = new LocalBook();
    const bids: [string, string][] = [];
    for (let i = 0; i < 9000; i++) bids.push([String(100 - i * 0.001), '1']);
    b.loadSnapshot(1, bids, [['101', '1']]);
    b.snapshot(1);
    expect(b.size).toBeLessThanOrEqual(6001 + 1);
  });
});
