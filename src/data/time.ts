// Bar bucketing and market-session maths. THE place that decides which bar a timestamp belongs to.
// It must agree with how the data sources align their candles:
//  - crypto / sim: UTC-aligned (4h = 00,04,08…; 1d = 00:00 UTC; 1w = Monday 00:00 UTC) — Binance convention
//  - NSE/BSE: intraday bars are aligned to the 09:15 IST session open and never span two days
//    (1h = 09:15,10:15,…,15:15 [last bar is only 15 min]; 4h = 09:15 and 13:15), 1d = IST midnight,
//    1w = Monday 00:00 IST. (Matches server/angel/aggregate.ts per docs/specs/server.md.)
// India has no DST, so IST is a fixed +05:30 offset.

import type { Interval, MarketSession, SymbolInfo } from '../types';
import { INTERVAL_SECONDS } from '../types';

export const IST_OFFSET = 19800;
const DAY = 86400;
const WEEK = 604800;
/** 1970-01-05 00:00 UTC is a Monday (the epoch itself is a Thursday) */
const MONDAY_ANCHOR = 4 * DAY;
/** ticks this long after the official close are folded into the last bar (closing auction prints) */
const CLOSE_GRACE = 5 * 60;

interface SessionDef {
  open: number; // seconds after local midnight (IST)
  close: number;
}
const SESSIONS: Partial<Record<MarketSession, SessionDef>> = {
  nse: { open: 9 * 3600 + 15 * 60, close: 15 * 3600 + 30 * 60 },
  bse: { open: 9 * 3600 + 15 * 60, close: 15 * 3600 + 30 * 60 },
  // UNVERIFIED: MCX commodity hours differ by product (to 23:30 or 23:55); v1 targets NSE/BSE.
  mcx: { open: 9 * 3600, close: 23 * 3600 + 30 * 60 },
};

export function isExchangeSession(session: MarketSession): boolean {
  return SESSIONS[session] !== undefined;
}

export interface IstParts {
  /** UNIX seconds of the IST midnight that starts this local day */
  dayStart: number;
  /** seconds since IST midnight */
  offset: number;
  /** 0 = Sunday … 6 = Saturday (IST calendar) */
  dow: number;
}

export function istParts(tSec: number): IstParts {
  const x = tSec + IST_OFFSET;
  const dayIdx = Math.floor(x / DAY);
  return { dayStart: dayIdx * DAY - IST_OFFSET, offset: x - dayIdx * DAY, dow: (dayIdx + 4) % 7 };
}

function isWeekday(dow: number): boolean {
  return dow >= 1 && dow <= 5;
}

/** Forex spot market trades 24/5: Sunday 22:00 UTC through Friday 22:00 UTC. */
export function isForexOpen(tSec: number): boolean {
  const dayIdx = Math.floor(tSec / DAY);
  const dow = (dayIdx + 4) % 7; // 0 = Sun ... 6 = Sat
  const secOfDay = tSec - dayIdx * DAY;
  if (dow === 6) return false;
  if (dow === 0) return secOfDay >= 22 * 3600;
  if (dow === 5) return secOfDay < 22 * 3600;
  return true;
}

/**
 * Is this instant inside regular trading hours for the symbol (24/7 markets: always true)?
 * Exchange holidays are NOT modelled (no reliable free calendar) — on a holiday the feed simply
 * stays silent and the status badge says so.
 */
export function isTradingTime(session: MarketSession, tSec: number): boolean {
  if (session === 'forex24x5' || session === 'global') return isForexOpen(tSec);
  const s = SESSIONS[session];
  if (!s) return true;
  const p = istParts(tSec);
  return isWeekday(p.dow) && p.offset >= s.open && p.offset < s.close;
}

/** Like isTradingTime but also accepts the short closing-auction grace window. Used for tick intake. */
export function isTickAccepted(session: MarketSession, tSec: number): boolean {
  if (session === 'forex24x5' || session === 'global') return isForexOpen(tSec);
  const s = SESSIONS[session];
  if (!s) return true;
  const p = istParts(tSec);
  return isWeekday(p.dow) && p.offset >= s.open && p.offset < s.close + CLOSE_GRACE;
}

/**
 * Open time (UNIX s) of the bar containing `tSec`, or null if the instant is outside the session
 * (pre-open, after close, weekend) for exchange-traded symbols.
 */
export function barOpen(session: MarketSession, interval: Interval, tSec: number): number | null {
  const step = INTERVAL_SECONDS[interval];
  const s = SESSIONS[session];
  if (!s) {
    // 24/7 markets, UTC aligned
    if (interval === '1w') return Math.floor((tSec - MONDAY_ANCHOR) / WEEK) * WEEK + MONDAY_ANCHOR;
    return Math.floor(tSec / step) * step;
  }
  const p = istParts(tSec);
  if (!isWeekday(p.dow)) return null;
  if (interval === '1d') return p.dayStart;
  if (interval === '1w') {
    const sinceMonday = (p.dow + 6) % 7;
    return p.dayStart - sinceMonday * DAY;
  }
  if (p.offset < s.open || p.offset >= s.close + CLOSE_GRACE) return null;
  const sessionLen = s.close - s.open;
  const lastIdx = Math.ceil(sessionLen / step) - 1;
  const idx = Math.min(Math.floor((p.offset - s.open) / step), lastIdx);
  return p.dayStart + s.open + idx * step;
}

/** End time (UNIX s) of a bar that opened at `open` (the last bar of a session is shorter). */
export function barEnd(session: MarketSession, interval: Interval, open: number): number {
  const step = INTERVAL_SECONDS[interval];
  const s = SESSIONS[session];
  if (!s) return interval === '1w' ? open + WEEK : open + step;
  if (interval === '1d') return open + DAY;
  if (interval === '1w') return open + WEEK;
  const p = istParts(open);
  return Math.min(open + step, p.dayStart + s.close);
}

/** Approximate number of bars of `interval` in one calendar day — used to size history requests. */
export function barsPerDay(session: MarketSession, interval: Interval): number {
  const step = INTERVAL_SECONDS[interval];
  const s = SESSIONS[session];
  if (!s) return DAY / step;
  if (interval === '1d') return 1;
  if (interval === '1w') return 1 / 5;
  return (Math.ceil((s.close - s.open) / step) * 5) / 7; // per calendar day (5 trading days of 7)
}

export type MarketPhase = 'open' | 'closed' | 'always';
export function marketPhase(session: MarketSession, nowMs: number): MarketPhase {
  if (session === 'forex24x5') return isForexOpen(nowMs / 1000) ? 'open' : 'closed';
  if (!SESSIONS[session]) return 'always';
  return isTradingTime(session, nowMs / 1000) ? 'open' : 'closed';
}

export function sessionOfSymbol(sym: Pick<SymbolInfo, 'session'>): MarketSession {
  return sym.session;
}
