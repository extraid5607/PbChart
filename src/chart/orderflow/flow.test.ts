import { describe, expect, it, vi } from 'vitest';
import type { Candle, DepthSnapshot, MarketProvider, SymbolInfo, Trade } from '../../types';
import { OrderFlowFeed, TradeLog, autoRowSize, niceRowSize } from './flow';
import { fmtQty, fmtSigned } from './format';

const sym = (over: Partial<SymbolInfo> = {}): SymbolInfo =>
  ({ id: 'T:X', session: 'crypto24x7', tickSize: 0.5, hasTrades: true, hasDepth: true, tradesApprox: false, ...over }) as SymbolInfo;

/** provider whose trade/depth callbacks the test can fire by hand */
function fakeProvider() {
  const h: { trade?: (t: Trade) => void; depth?: (d: DepthSnapshot) => void; offT: number; offD: number } = { offT: 0, offD: 0 };
  const p = {
    subscribeTrades: (_s: SymbolInfo, cb: (t: Trade) => void) => {
      h.trade = cb;
      return () => {
        h.offT++;
      };
    },
    subscribeDepth: (_s: SymbolInfo, cb: (d: DepthSnapshot) => void) => {
      h.depth = cb;
      return () => {
        h.offD++;
      };
    },
  } as unknown as MarketProvider;
  return { p, h };
}

const T0 = 1_700_000_000_000; // ms, on a minute boundary: 1_700_000_000 % 60 === 20 -> use explicit offsets below
const minute = Math.floor(T0 / 60_000) * 60_000;
const tr = (ms: number, p: number, q: number, side: 'buy' | 'sell', approx = false): Trade => ({ t: ms, p, q, side, approx });

describe('format helpers', () => {
  it('formats quantities compactly', () => {
    expect(fmtQty(0)).toBe('0');
    expect(fmtQty(5)).toBe('5');
    expect(fmtQty(12.34)).toBe('12.3');
    expect(fmtQty(0.0123)).toBe('0.012');
    expect(fmtQty(1234)).toBe('1.2K');
    expect(fmtQty(25000)).toBe('25K');
    expect(fmtQty(3_400_000)).toBe('3.4M');
    expect(fmtSigned(-1500)).toBe('−1.5K');
    expect(fmtSigned(12)).toBe('+12');
  });
});

describe('TradeLog', () => {
  it('keeps arrival order and drops the oldest when full', () => {
    const log = new TradeLog(3);
    for (let i = 1; i <= 5; i++) log.push(tr(i, i, i, i % 2 ? 'buy' : 'sell', i === 5));
    const out: Trade[] = [];
    log.forEach((x) => out.push(x));
    expect(out.map((x) => x.t)).toEqual([3, 4, 5]);
    expect(out[2]).toMatchObject({ side: 'buy', approx: true });
    expect(out[0]).toMatchObject({ side: 'buy', approx: false });
    expect(log.length).toBe(3);
    log.clear();
    expect(log.length).toBe(0);
  });
});

describe('row sizing', () => {
  it('rounds up to a 1/2/5 multiple of the tick', () => {
    expect(niceRowSize(0.3, 0.5)).toBe(0.5);
    expect(niceRowSize(0.6, 0.5)).toBe(1);
    expect(niceRowSize(1.2, 0.5)).toBe(2.5);
    expect(niceRowSize(7, 0.5)).toBe(10);
    expect(niceRowSize(0.0004, 0.00001)).toBeCloseTo(0.0005, 10);
  });
  it('derives the row from the typical bar range', () => {
    const c = (h: number, l: number): Candle => ({ t: 0, o: l, h, l, c: h, v: 1 });
    const candles = Array.from({ length: 80 }, () => c(110, 100)); // range 10 -> 10/12 = 0.83 -> next nice step on a 0.5 tick = 1
    expect(autoRowSize(candles, 0.5, 12)).toBe(1);
    expect(autoRowSize([], 0.5, 12)).toBeGreaterThanOrEqual(0.5);
  });
});

describe('OrderFlowFeed', () => {
  it('builds footprint bars from trades and re-aggregates losslessly when the row size changes', () => {
    const { p, h } = fakeProvider();
    const feed = new OrderFlowFeed(p, sym(), { interval: '1m', fpRow: 1, heatRow: 1 }, vi.fn());
    feed.startTrades();
    h.trade!(tr(minute + 1000, 100.0, 2, 'buy'));
    h.trade!(tr(minute + 2000, 100.4, 3, 'sell'));
    h.trade!(tr(minute + 3000, 102.0, 5, 'buy'));
    h.trade!(tr(minute + 61_000, 103.0, 1, 'sell')); // next minute
    let { list } = feed.footprint();
    expect(list.map((b) => b.t)).toEqual([minute / 1000, minute / 1000 + 60]);
    expect(list[0].volume).toBe(10);
    expect(list[0].delta).toBe(2 - 3 + 5);
    expect(list[0].levels.length).toBe(2); // 100 and 100.4 share the row at 100; 102 is its own
    feed.configure({ interval: '1m', fpRow: 2, heatRow: 1 });
    ({ list } = feed.footprint());
    expect(list[0].volume).toBe(10);
    expect(list[0].levels.length).toBe(2); // rows of 2: [99..101) and [101..103)
    feed.configure({ interval: '5m', fpRow: 2, heatRow: 1 });
    ({ list } = feed.footprint());
    expect(list.length).toBe(1);
    expect(list[0].volume).toBe(11); // all four trades fall in one 5 minute bar
    feed.stop();
  });

  it('ignores garbage trades and trades outside an exchange session', () => {
    const { p, h } = fakeProvider();
    const feed = new OrderFlowFeed(p, sym({ session: 'nse' }), { interval: '1m', fpRow: 1, heatRow: 1 }, vi.fn());
    feed.startTrades();
    h.trade!(tr(NaN, 100, 1, 'buy'));
    h.trade!(tr(minute, 100, 0, 'buy'));
    h.trade!(tr(minute, -1 * NaN, 1, 'buy'));
    // 2023-11-14 22:13 UTC = 03:43 IST next day: market closed
    h.trade!(tr(Date.UTC(2023, 10, 14, 22, 13), 100, 5, 'buy'));
    expect(feed.info().tradeCount).toBe(0);
    // Tuesday 2023-11-14 05:00 UTC = 10:30 IST: open
    h.trade!(tr(Date.UTC(2023, 10, 14, 5, 0), 100, 5, 'buy', true));
    expect(feed.info().tradeCount).toBe(1);
    feed.stop();
  });

  it('flags estimated trades and never starts streams the symbol cannot provide', () => {
    const { p, h } = fakeProvider();
    const approxFeed = new OrderFlowFeed(p, sym({ hasTrades: false, tradesApprox: true, hasDepth: false }), { interval: '1m', fpRow: 1, heatRow: 1 }, vi.fn());
    expect(approxFeed.approx).toBe(true);
    expect(approxFeed.canTrades).toBe(true);
    expect(approxFeed.canDepth).toBe(false);
    approxFeed.startDepth();
    expect(h.depth).toBeUndefined();
    const none = new OrderFlowFeed(p, sym({ hasTrades: false, tradesApprox: false }), { interval: '1m', fpRow: 1, heatRow: 1 }, vi.fn());
    expect(none.canTrades).toBe(false);
    none.startTrades();
    expect(h.trade).toBeUndefined();
  });

  it('starts each stream once, stops them on stop(), and notifies the chart (throttled)', async () => {
    vi.useFakeTimers();
    try {
      const { p, h } = fakeProvider();
      const onChange = vi.fn();
      const feed = new OrderFlowFeed(p, sym(), { interval: '1m', fpRow: 1, heatRow: 1 }, onChange);
      feed.startTrades();
      feed.startTrades();
      feed.startDepth();
      for (let i = 0; i < 20; i++) h.trade!(tr(minute + i, 100, 1, 'buy'));
      expect(onChange).not.toHaveBeenCalled();
      vi.advanceTimersByTime(300);
      expect(onChange).toHaveBeenCalledTimes(1); // 20 trades -> one redraw request
      feed.stop();
      expect(h.offT).toBe(1);
      expect(h.offD).toBe(1);
      h.trade!(tr(minute, 100, 1, 'buy')); // after stop: ignored
      expect(feed.info().tradeCount).toBe(20);
    } finally {
      vi.useRealTimers();
    }
  });

  it('turns depth snapshots into a heatmap grid centred on the market and recentres when price runs away', () => {
    const { p, h } = fakeProvider();
    const feed = new OrderFlowFeed(p, sym({ tickSize: 1 }), { interval: '1m', fpRow: 1, heatRow: 1 }, vi.fn());
    feed.startDepth();
    const snap = (t: number, mid: number): DepthSnapshot => ({
      t,
      bids: [
        { p: mid - 0.5, q: 10 },
        { p: mid - 1.5, q: 40 },
      ],
      asks: [
        { p: mid + 0.5, q: 20 },
        { p: mid + 1.5, q: 5 },
      ],
    });
    h.depth!(snap(minute + 1000, 1000));
    const g = feed.heatmap()!;
    expect(g).not.toBeNull();
    expect(g.rows).toBe(160);
    expect(g.maxQty).toBe(40);
    expect(g.pLow).toBeLessThan(1000);
    expect(g.pLow + g.rows * g.rowSize).toBeGreaterThan(1000);
    const before = feed.heatmap()!.pLow;
    h.depth!(snap(minute + 2000, 1100)); // far outside the window
    expect(feed.heatmap()!.pLow).not.toBe(before);
    // crossed or empty books are ignored
    h.depth!({ t: minute + 3000, bids: [{ p: 5, q: 1 }], asks: [{ p: 4, q: 1 }] });
    h.depth!({ t: minute + 3000, bids: [], asks: [] });
    expect(feed.info().depthCount).toBe(2);
    feed.stop();
  });

  it('knows which bars are only partially covered by collected trades', () => {
    const { p } = fakeProvider();
    const feed = new OrderFlowFeed(p, sym(), { interval: '1m', fpRow: 1, heatRow: 1 }, vi.fn());
    expect(feed.firstCompleteBar).toBe(Infinity);
    feed.startTrades();
    const started = Date.now();
    const open = Math.floor(started / 60_000) * 60;
    // collection began inside a bar (almost never exactly on its open): that bar is partial, the next is complete
    expect(feed.firstCompleteBar).toBe(started % 60_000 === 0 ? open : open + 60);
    feed.stop();
  });
});
