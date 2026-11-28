// Bar-replay engine: walks through already-loaded history one sub-step at a time so the chart behaves as if the
// market were live. Each bar is revealed in 4 sub-steps (open, first extreme, second extreme, close) using the
// conventional path assumption: bullish bar O→L→H→C, bearish bar O→H→L→C. Pure logic + timers; no DOM.

import type { Candle } from '../types';

export type ReplayEvent =
  | { type: 'reset'; candles: Candle[] }
  | { type: 'update'; candle: Candle; isNew: boolean; index: number }
  | { type: 'state' }
  | { type: 'end' };

export type ReplayState = 'idle' | 'paused' | 'playing';

export const REPLAY_SPEEDS = [0.5, 1, 2, 5, 10, 30] as const;

/** the partial candle shown after `sub` (0..3) sub-steps of bar `b` */
export function partialCandle(b: Candle, sub: number): Candle {
  if (sub >= 3) return { ...b };
  if (sub <= 0) return { t: b.t, o: b.o, h: b.o, l: b.o, c: b.o, v: 0 };
  const bull = b.c >= b.o;
  const path = bull ? [b.l, b.h, b.c] : [b.h, b.l, b.c];
  let h = b.o;
  let l = b.o;
  let c = b.o;
  for (let k = 0; k < sub; k++) {
    c = path[k];
    h = Math.max(h, c);
    l = Math.min(l, c);
  }
  return { t: b.t, o: b.o, h, l, c, v: Math.round(b.v * (sub / 3)) };
}

export class Replay {
  private all: Candle[] = [];
  private cursor = -1; // index of the bar currently shown
  private sub = 3; // sub-step within the current bar (3 = complete)
  private listeners = new Set<(e: ReplayEvent) => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  state: ReplayState = 'idle';
  speed = 1;
  /** ms per bar at 1× */
  baseMsPerBar = 1000;

  on(cb: (e: ReplayEvent) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(e: ReplayEvent): void {
    for (const l of [...this.listeners]) l(e);
  }

  get active(): boolean {
    return this.state !== 'idle';
  }

  get index(): number {
    return this.cursor;
  }

  get length(): number {
    return this.all.length;
  }

  /** time of the bar currently shown (or null) */
  get currentTime(): number | null {
    return this.cursor >= 0 ? this.all[this.cursor].t : null;
  }

  /** Begin replay with `all` as the full data set, showing bars 0..index (inclusive). */
  start(all: Candle[], index: number): boolean {
    if (all.length < 2) return false;
    this.stopTimer();
    this.all = all;
    this.cursor = Math.max(0, Math.min(index, all.length - 2)); // always leave at least one bar to reveal
    this.sub = 3;
    this.state = 'paused';
    this.emit({ type: 'reset', candles: this.all.slice(0, this.cursor + 1) });
    this.emit({ type: 'state' });
    return true;
  }

  /** index of the last bar with t <= time, or -1 */
  indexAtOrBefore(all: Candle[], time: number): number {
    let lo = 0;
    let hi = all.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (all[mid].t <= time) {
        ans = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return ans;
  }

  /** advance one sub-step; returns false at the end of the data */
  stepSub(): boolean {
    if (!this.active) return false;
    if (this.sub >= 3) {
      if (this.cursor >= this.all.length - 1) {
        this.pause();
        return false;
      }
      this.cursor++;
      this.sub = 0;
      this.emit({ type: 'update', candle: partialCandle(this.all[this.cursor], 0), isNew: true, index: this.cursor });
      return true;
    }
    this.sub++;
    this.emit({ type: 'update', candle: partialCandle(this.all[this.cursor], this.sub), isNew: false, index: this.cursor });
    return true;
  }

  /** reveal the rest of the current bar, or the whole next bar if the current one is complete */
  stepBar(): boolean {
    if (!this.active) return false;
    if (this.sub < 3) {
      this.sub = 3;
      this.emit({ type: 'update', candle: { ...this.all[this.cursor] }, isNew: false, index: this.cursor });
      return true;
    }
    if (this.cursor >= this.all.length - 1) {
      this.pause();
      return false;
    }
    this.cursor++;
    this.sub = 3;
    this.emit({ type: 'update', candle: { ...this.all[this.cursor] }, isNew: true, index: this.cursor });
    return true;
  }

  /** go back one full bar (the chart is reset to the shorter history) */
  back(): void {
    if (!this.active || this.cursor <= 0) return;
    this.cursor--;
    this.sub = 3;
    this.emit({ type: 'reset', candles: this.all.slice(0, this.cursor + 1) });
  }

  play(): void {
    if (!this.active || this.state === 'playing') return;
    this.state = 'playing';
    this.emit({ type: 'state' });
    this.schedule();
  }

  pause(): void {
    if (this.state !== 'playing') return;
    this.stopTimer();
    this.state = 'paused';
    this.emit({ type: 'state' });
  }

  toggle(): void {
    if (this.state === 'playing') this.pause();
    else this.play();
  }

  setSpeed(x: number): void {
    this.speed = Math.max(0.1, Math.min(100, x));
    if (this.state === 'playing') {
      this.stopTimer();
      this.schedule();
    }
    this.emit({ type: 'state' });
  }

  stop(): void {
    if (!this.active) return;
    this.stopTimer();
    this.state = 'idle';
    this.all = [];
    this.cursor = -1;
    this.emit({ type: 'state' });
    this.emit({ type: 'end' });
  }

  private schedule(): void {
    // at high speeds skip the intermediate sub-steps: whole bars per tick
    const wholeBars = this.speed >= 5;
    const perTick = wholeBars ? this.baseMsPerBar / this.speed : this.baseMsPerBar / 4 / this.speed;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        if (this.state !== 'playing') return;
        const ok = wholeBars ? this.stepBar() : this.stepSub();
        if (ok && this.state === 'playing') this.schedule();
      },
      Math.max(16, perTick),
    );
  }

  private stopTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
