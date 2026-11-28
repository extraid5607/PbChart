import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Replay, partialCandle, type ReplayEvent } from './replay';
import type { Candle } from '../types';

const bars: Candle[] = [
  { t: 60, o: 10, h: 14, l: 9, c: 13, v: 300 }, // bullish
  { t: 120, o: 13, h: 15, l: 11, c: 12, v: 600 }, // bearish
  { t: 180, o: 12, h: 13, l: 12, c: 13, v: 90 },
];

describe('partialCandle', () => {
  it('bullish path O→L→H→C', () => {
    expect(partialCandle(bars[0], 0)).toMatchObject({ o: 10, h: 10, l: 10, c: 10, v: 0 });
    expect(partialCandle(bars[0], 1)).toMatchObject({ o: 10, h: 10, l: 9, c: 9, v: 100 });
    expect(partialCandle(bars[0], 2)).toMatchObject({ o: 10, h: 14, l: 9, c: 14, v: 200 });
    expect(partialCandle(bars[0], 3)).toEqual(bars[0]);
  });
  it('bearish path O→H→L→C', () => {
    expect(partialCandle(bars[1], 1)).toMatchObject({ h: 15, l: 13, c: 15 });
    expect(partialCandle(bars[1], 2)).toMatchObject({ h: 15, l: 11, c: 11 });
  });
  it('the last sub-step always equals the real bar', () => {
    for (const b of bars) expect(partialCandle(b, 3)).toEqual(b);
  });
});

describe('Replay', () => {
  let ev: ReplayEvent[];
  let r: Replay;
  beforeEach(() => {
    vi.useFakeTimers();
    ev = [];
    r = new Replay();
    r.on((e) => ev.push(e));
  });
  afterEach(() => vi.useRealTimers());

  it('start() resets to the visible history and leaves at least one bar to reveal', () => {
    expect(r.start(bars, 0)).toBe(true);
    expect(ev[0]).toMatchObject({ type: 'reset' });
    expect((ev[0] as { candles: Candle[] }).candles.length).toBe(1);
    r.stop();
    ev.length = 0;
    r.start(bars, 99);
    expect((ev[0] as { candles: Candle[] }).candles.length).toBe(2);
    expect(r.start([bars[0]], 0)).toBe(false);
  });

  it('stepSub reveals 4 sub-steps per bar and ends with the exact bar', () => {
    r.start(bars, 0);
    ev.length = 0;
    for (let i = 0; i < 4; i++) r.stepSub();
    const ups = ev.filter((e) => e.type === 'update') as Extract<ReplayEvent, { type: 'update' }>[];
    expect(ups.length).toBe(4);
    expect(ups[0].isNew).toBe(true);
    expect(ups[1].isNew).toBe(false);
    expect(ups[3].candle).toEqual(bars[1]);
    expect(ups.every((u) => u.index === 1)).toBe(true);
  });

  it('stepBar completes a partial bar first, then advances', () => {
    r.start(bars, 0);
    r.stepSub();
    ev.length = 0;
    r.stepBar();
    expect((ev[0] as { candle: Candle }).candle).toEqual(bars[1]);
    r.stepBar();
    expect((ev[1] as { candle: Candle; isNew: boolean }).candle).toEqual(bars[2]);
    expect((ev[1] as { isNew: boolean }).isNew).toBe(true);
    expect(r.stepBar()).toBe(false); // end of data
    expect(r.state).toBe('paused');
  });

  it('back() resets to one bar earlier', () => {
    r.start(bars, 1);
    ev.length = 0;
    r.back();
    expect((ev[0] as { candles: Candle[] }).candles.length).toBe(1);
  });

  it('plays on a timer at the chosen speed and pauses at the end', () => {
    r.start(bars, 0);
    r.setSpeed(1);
    r.play();
    vi.advanceTimersByTime(260); // one sub-step at 1× = 250 ms
    expect(ev.filter((e) => e.type === 'update').length).toBe(1);
    vi.advanceTimersByTime(10_000);
    expect(r.state).toBe('paused');
    expect(r.index).toBe(2);
  });

  it('high speeds step whole bars', () => {
    r.start(bars, 0);
    r.setSpeed(10);
    ev.length = 0;
    r.play();
    vi.advanceTimersByTime(110);
    const ups = ev.filter((e) => e.type === 'update') as Extract<ReplayEvent, { type: 'update' }>[];
    expect(ups.length).toBe(1);
    expect(ups[0].candle).toEqual(bars[1]);
  });

  it('stop() ends replay and notifies', () => {
    r.start(bars, 0);
    r.stop();
    expect(r.active).toBe(false);
    expect(ev.some((e) => e.type === 'end')).toBe(true);
  });

  it('finds the bar at or before a time', () => {
    expect(r.indexAtOrBefore(bars, 150)).toBe(1);
    expect(r.indexAtOrBefore(bars, 10)).toBe(-1);
    expect(r.indexAtOrBefore(bars, 999)).toBe(2);
  });
});
