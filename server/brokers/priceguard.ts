// Cross-check of a live stream against the same broker's own quote, once per symbol.
//
// None of the new broker streams could be run against a live account here. The worst failure of an unverified stream is not "no data",
// it is a PLAUSIBLE WRONG PRICE: a wrong divisor, a token that maps to another stock, an index name that means something else. So the
// first tick of each symbol is held back, the broker's REST quote for it is fetched, and the tick is released only if the two agree
// within a generous tolerance (real prices never move 25% between two calls a second apart; circuits stop stocks at 20%).
// A disagreement blocks that symbol and tells the visitor why. If the quote cannot be fetched at all the tick is let through
// (fail open: a quote outage must not blind a working stream) and the check is retried later.

import type { ParsedFrame } from '../angel/frames';
import type { Logger } from '../util/log';
import { safeText } from '../util/log';
import type { UpstreamEvents } from './types';

export interface GuardOptions {
  /** the broker's own last price for (exchangeType, token); undefined when it has none. May throw. */
  verify(exchangeType: number, token: string): Promise<number | undefined>;
  /** what to call the symbol in messages */
  label?: (exchangeType: number, token: string) => string;
  log: Logger;
  now?: () => number;
  /** largest relative difference accepted (default 0.25) */
  tolerance?: number;
  /** wait this long before checking a symbol again after the quote could not be fetched (default 15 s) */
  retryMs?: number;
}

type Entry = { s: 'pending'; held?: ParsedFrame } | { s: 'ok' } | { s: 'bad' } | { s: 'retry'; at: number };

export interface Guarded extends UpstreamEvents {
  /** symbols blocked because their stream price disagreed with the broker's quote */
  readonly blocked: number;
}

export function guardEvents(events: UpstreamEvents, o: GuardOptions): Guarded {
  const now = o.now ?? Date.now;
  const tol = o.tolerance ?? 0.25;
  const retryMs = o.retryMs ?? 15_000;
  const st = new Map<string, Entry>();
  let blocked = 0;
  let closed = false;

  const run = async (key: string, ex: number, tok: string): Promise<void> => {
    let rest: number | undefined;
    let failed = false;
    try {
      rest = await o.verify(ex, tok);
    } catch (e) {
      failed = true;
      o.log.warn('price check could not fetch the broker quote', { err: safeText(e, 100) });
    }
    if (closed) return;
    const e = st.get(key);
    const held = e?.s === 'pending' ? e.held : undefined;
    if (failed || rest === undefined || !Number.isFinite(rest) || rest <= 0) {
      // cannot verify: let the stream through and look again later
      st.set(key, { s: 'retry', at: now() + retryMs });
      if (held) events.frame(held);
      return;
    }
    if (!held || held.kind !== 'tick') {
      st.delete(key); // nothing to compare yet (only depth arrived): check again on the next tick
      return;
    }
    if (Math.abs(held.ltp / rest - 1) <= tol) {
      st.set(key, { s: 'ok' });
      events.frame(held);
      return;
    }
    st.set(key, { s: 'bad' });
    blocked++;
    const name = o.label?.(ex, tok) ?? tok;
    o.log.warn('stream price disagrees with the broker quote — symbol blocked', { token: safeText(tok, 40), stream: held.ltp, quote: rest });
    events.upstreamError(`Live prices for ${name} do not match the broker's own quote (${held.ltp} vs ${rest}), so they were blocked instead of drawn.`);
  };

  return {
    get blocked() {
      return blocked;
    },
    frame(f) {
      const key = `${f.exchangeType}|${f.token}`;
      const e = st.get(key);
      if (e?.s === 'ok') return events.frame(f);
      if (e?.s === 'bad') return;
      if (e?.s === 'pending') {
        if (f.kind === 'tick') e.held = f; // keep only the newest
        return;
      }
      if (e?.s === 'retry' && now() < e.at) return events.frame(f);
      st.set(key, { s: 'pending', held: f.kind === 'tick' ? f : undefined });
      void run(key, f.exchangeType, f.token);
    },
    state(s, d) {
      if (s === 'down') closed = true;
      events.state(s, d);
    },
    authFailed: (r) => events.authFailed(r),
    upstreamError: (m) => events.upstreamError(m),
  };
}
