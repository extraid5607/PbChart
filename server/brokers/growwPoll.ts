// Groww has no plain WebSocket tick stream we can use here (its live feed is NATS + protobuf, which we do not implement), so prices
// are POLLED: every `pollMs` we ask the last-price endpoint for everything the hub wants and emit a tick per symbol. This is honest
// "near-live", not a tick-by-tick feed — the broker's `feedNote` says so, and there is no market depth.
//
// Plugs into the hub exactly like a stream (UpstreamLike), so reference counting, fan-out and chart updates need no special case.

import type { TickFrame } from '../angel/frames';
import type { HubConfig } from '../config';
import type { Logger } from '../util/log';
import { safeText } from '../util/log';
import { BrokerError } from './errors';
import type { UpstreamEvents, UpstreamLike, UpstreamState, UpSub } from './types';

/** the last-price endpoint takes at most 50 symbols per call */
export const LTP_BATCH = 50;
/** most distinct symbols watched at once (keeps one poll cycle to a few calls, inside Groww's request limit) */
export const MAX_WATCHED = 150;
/** re-send an unchanged price at least this often, so a quiet stock still looks alive */
const HEARTBEAT_MS = 5_000;

export type LtpEntry = number | { ltp: number; close?: number };

export interface GrowwPollOptions {
  cfg: HubConfig;
  log: Logger;
  events: UpstreamEvents;
  /** one REST call: exchange symbols ("NSE_RELIANCE") → last prices (or { ltp, close }). Throws BrokerError. Missing symbols are simply absent. */
  fetchLtp: (keys: string[]) => Promise<Map<string, LtpEntry>>;
  /** (exchangeType, token) → the exchange symbol the endpoint wants; undefined = not a symbol we can price */
  keyOf: (exchangeType: number, token: string) => string | undefined;
  now?: () => number;
}

export class GrowwPoller implements UpstreamLike {
  private state: UpstreamState = 'idle';
  private readonly active = new Map<string, UpSub>();
  private readonly last = new Map<string, { ltp: number; at: number }>();
  private timer: NodeJS.Timeout | null = null;
  private seq = 0;
  private failures = 0;
  private everOk = false;
  private running = false;
  badFrames = 0;
  private readonly now: () => number;

  constructor(private readonly o: GrowwPollOptions) {
    this.now = o.now ?? Date.now;
  }

  get status(): UpstreamState {
    return this.state;
  }
  get subCount(): number {
    return this.active.size;
  }

  start(): void {
    if (this.state !== 'idle' && this.state !== 'closed') return;
    this.state = 'connecting';
    this.schedule(0);
  }

  close(): void {
    if (this.state === 'closed') return;
    const was = this.state;
    this.state = 'closed';
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (was !== 'idle') this.o.events.state('down');
  }

  subscribe(subs: UpSub[]): void {
    for (const s of subs) this.active.set(`${s.mode}|${s.exchangeType}|${s.token}`, s);
    if (this.state === 'open' || this.state === 'connecting') this.schedule(0); // a new symbol should not wait for the next cycle
  }

  unsubscribe(subs: UpSub[]): void {
    for (const s of subs) this.active.delete(`${s.mode}|${s.exchangeType}|${s.token}`);
    // forget the last price of symbols nobody watches any more
    const watched = new Set([...this.active.values()].map((s) => `${s.exchangeType}|${s.token}`));
    for (const k of this.last.keys()) if (!watched.has(k)) this.last.delete(k);
  }

  private get closed(): boolean {
    return this.state === 'closed';
  }

  private schedule(ms: number): void {
    if (this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.cycle(), ms);
  }

  /** distinct symbols wanted (any mode: all we can serve is the last price) */
  private wanted(): Array<{ exchangeType: number; token: string; key: string }> {
    const seen = new Set<string>();
    const out: Array<{ exchangeType: number; token: string; key: string }> = [];
    for (const s of this.active.values()) {
      const id = `${s.exchangeType}|${s.token}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const key = this.o.keyOf(s.exchangeType, s.token);
      if (!key) {
        this.badFrames++;
        continue;
      }
      if (out.length >= MAX_WATCHED) {
        this.o.log.warn('Groww: more symbols watched than the poller serves — extra ones are ignored', { max: MAX_WATCHED });
        break;
      }
      out.push({ exchangeType: s.exchangeType, token: s.token, key });
    }
    return out;
  }

  private async cycle(): Promise<void> {
    if (this.closed || this.running) return;
    this.running = true;
    let nextMs = this.o.cfg.timing.pollMs;
    try {
      const want = this.wanted();
      if (want.length === 0) {
        // nothing to ask for; being idle is not a failure
        if (!this.everOk && this.state === 'connecting') {
          this.everOk = true;
          this.state = 'open';
          this.o.events.state('connected');
        }
        return;
      }
      let failed: BrokerError | null = null;
      for (let i = 0; i < want.length && !failed; i += LTP_BATCH) {
        const chunk = want.slice(i, i + LTP_BATCH);
        try {
          const prices = await this.o.fetchLtp(chunk.map((w) => w.key));
          if (this.closed) return;
          this.emit(chunk, prices);
        } catch (e) {
          failed = e instanceof BrokerError ? e : new BrokerError(safeText(e, 100), 'server');
        }
      }
      if (this.closed) return;
      if (!failed) {
        this.failures = 0;
        if (this.state !== 'open') {
          this.state = 'open';
          this.everOk = true;
          this.o.events.state('connected');
        }
        return;
      }
      if (failed.kind === 'auth') {
        // the login is dead: stop asking (the hub drops this session and the visitor signs in again)
        this.o.events.authFailed(failed.message);
        this.close();
        return;
      }
      this.failures++;
      nextMs = failed.kind === 'rate' ? Math.max(this.o.cfg.timing.pollMs * 4, 6_000) : Math.min(30_000, this.o.cfg.timing.pollMs * 2 ** Math.min(this.failures, 5));
      this.o.events.upstreamError(failed.message);
      if (this.state === 'open' && this.failures >= 2) {
        this.state = 'reconnecting';
        this.o.events.state('reconnecting', failed.message);
      }
    } finally {
      this.running = false;
      if (!this.closed) this.schedule(nextMs);
    }
  }

  private emit(chunk: Array<{ exchangeType: number; token: string; key: string }>, prices: Map<string, LtpEntry>): void {
    const t = this.now();
    for (const w of chunk) {
      const raw = prices.get(w.key);
      const ltp = typeof raw === 'number' ? raw : raw?.ltp;
      const close = typeof raw === 'object' && raw !== null && typeof raw.close === 'number' && Number.isFinite(raw.close) && raw.close > 0 ? raw.close : undefined;
      if (ltp === undefined || !Number.isFinite(ltp) || ltp <= 0) {
        this.badFrames++; // Groww did not return a usable price for this symbol this time
        continue;
      }
      const id = `${w.exchangeType}|${w.token}`;
      const prev = this.last.get(id);
      if (prev && prev.ltp === ltp && t - prev.at < HEARTBEAT_MS) continue; // unchanged and recently sent
      this.last.set(id, { ltp, at: t });
      const f: TickFrame = {
        kind: 'tick',
        mode: close !== undefined ? 2 : 1,
        exchangeType: w.exchangeType,
        token: w.token,
        seq: ++this.seq,
        exchTsMs: t,
        ltp,
        ...(close !== undefined ? { close } : {}),
      };
      this.o.events.frame(f);
    }
  }
}
