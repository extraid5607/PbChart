import type { Candle } from '../types';

/** One Heikin-Ashi bar from the real bar and the previous Heikin-Ashi bar. */
export function heikinNext(prev: Candle | undefined, c: Candle): Candle {
  const close = (c.o + c.h + c.l + c.c) / 4;
  const open = prev ? (prev.o + prev.c) / 2 : (c.o + c.c) / 2;
  return { t: c.t, o: open, h: Math.max(c.h, open, close), l: Math.min(c.l, open, close), c: close, v: c.v };
}

export function heikinAshi(cs: Candle[]): Candle[] {
  const out: Candle[] = new Array(cs.length);
  for (let i = 0; i < cs.length; i++) out[i] = heikinNext(i > 0 ? out[i - 1] : undefined, cs[i]);
  return out;
}
