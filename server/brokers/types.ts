// The contracts a broker plugs into. A broker adapter does three things for one logged-in visitor:
//   1. gives a symbol list (search + resolve) in ZeroTerminal's own ids ("NSE:RELIANCE"),
//   2. serves candles (CandleBackend — the hub does chunking, merging and 2h/4h/1w aggregation),
//   3. streams ticks (UpstreamLike — the hub does reference counting and fan-out).
// Nothing here knows about Angel One; the Angel adapter is just one more implementation.

import type { BrokerId, BrokerInfo, CandleRow, HubSymbol, OpenInterestSnapshot } from '../../shared/protocol';
import type { HubConfig } from '../config';
import type { UpstreamEvents, UpstreamState } from '../angel/ws';
import type { InstrumentRecord } from '../angel/instruments';
import type { Logger } from '../util/log';

export type { UpstreamEvents, UpstreamState };

/** (mode, exchangeType, token) — the hub asks the broker stream for these. mode 1 = LTP, 2 = quote (adds OHLC + volume), 4 = depth. */
export interface UpSub {
  mode: 1 | 2 | 3 | 4;
  exchangeType: number;
  token: string;
}

/** What the shared Feed needs from a live broker connection. */
export interface UpstreamLike {
  start(): void;
  close(): void;
  subscribe(subs: UpSub[]): void;
  unsubscribe(subs: UpSub[]): void;
  readonly subCount: number;
  readonly status: UpstreamState;
  readonly badFrames: number;
}

export interface SymbolMaster {
  resolve(id: string): InstrumentRecord | undefined;
  search(q: string, limit?: number): HubSymbol[];
}

export interface CandleBackend {
  /** namespaces the candle cache so two brokers never share an entry */
  readonly key: string;
  /** native intervals the broker serves (subset of '1m','3m','5m','10m','15m','30m','1h','1d') */
  readonly native: readonly string[];
  /** longest span (days) of one request for a native interval */
  maxDays(base: string): number;
  /** wait until the broker's rate limit allows another call */
  pace(): Promise<void>;
  /** one request; the caller keeps [from, to] within maxDays. Throws BrokerError. */
  fetch(rec: InstrumentRecord, base: string, from: number, to: number): Promise<{ rows: CandleRow[]; dropped: number }>;
  /** the broker said our login is dead */
  authFailed(reason: string): void;
}

export interface BrokerLink {
  readonly broker: BrokerId;
  /** short and secret-free: "Upstox · analytics token" */
  readonly label: string;
  readonly master: SymbolMaster;
  readonly candles: CandleBackend;
  /** latest traded price of one symbol (REST) — used by /quote and as the independent reference price */
  ltp(rec: InstrumentRecord): Promise<number>;
  /** optional option-chain Open Interest summary + strike ladder for indices & F&O underlyings */
  openInterest?(rec: InstrumentRecord, expiry?: string, maxStrikes?: number): Promise<OpenInterestSnapshot>;
  makeUpstream(events: UpstreamEvents): UpstreamLike;
  /** UNIX ms when the broker says this login ends, if it says */
  readonly expiresAt?: number;
  /** shown next to the feed badge, e.g. "prices polled every 1.5 s" */
  readonly feedNote?: string;
  /** set by the hub: the adapter calls it when the broker says this login is dead (REST or stream) */
  onInvalid?: (reason: string) => void;
  close(): void;
}

export interface ConnectContext {
  cfg: HubConfig;
  log: Logger;
  fetchImpl: typeof fetch;
  now: () => number;
  /** hub-wide caches of the (public) instrument files, shared by every visitor */
  masters: MasterCache;
  /** the shared Angel One symbol list (public file), used by the Angel adapter */
  angelMaster: SymbolMaster;
}

export interface BrokerDef {
  info: BrokerInfo;
  /** log in with already-validated fields. Throws BrokerError (kind 'auth' = credentials rejected). */
  connect(fields: Record<string, string>, ctx: ConnectContext): Promise<BrokerLink>;
}

/** A tiny keyed cache with an age limit, so the big public instrument files are downloaded once for all visitors. */
export class MasterCache {
  private readonly m = new Map<string, { at: number; value: unknown; pending?: Promise<unknown> }>();
  constructor(private readonly now: () => number = Date.now) {}

  async get<T>(key: string, maxAgeMs: number, load: () => Promise<T>): Promise<T> {
    const e = this.m.get(key);
    if (e && !e.pending && this.now() - e.at < maxAgeMs) return e.value as T;
    if (e?.pending) return e.pending as Promise<T>;
    const p = load().then(
      (v) => {
        this.m.set(key, { at: this.now(), value: v });
        return v;
      },
      (err) => {
        // keep serving an older copy if there is one; otherwise forget the failed attempt
        if (e && e.value !== undefined) this.m.set(key, { at: e.at, value: e.value });
        else this.m.delete(key);
        if (e && e.value !== undefined) return e.value as T;
        throw err;
      },
    );
    this.m.set(key, { at: e?.at ?? 0, value: e?.value, pending: p });
    return p;
  }

  clear(): void {
    this.m.clear();
  }
}
