// One broker stream shared by many browser sockets: reference-counted upstream subscriptions + exact fan-out.
//
// Rules (docs/specs/server.md): a token wanted in `quote` by any browser is subscribed upstream in mode 2 (which also carries
// the LTP); `ltp`-only wants use mode 1; `depth` is a separate mode-4 subscription. Upstream subscriptions are dropped only
// after `unsubDebounceMs` of nobody wanting them (panel switching must not churn the broker). EVERY tick is forwarded —
// nothing is coalesced, so wicks stay exact.

import type { ServerMsg } from '../shared/protocol';
import type { HubConfig } from './config';
import type { DepthLevel, ParsedFrame, TickFrame } from './angel/frames';
import type { InstrumentRecord } from './angel/instruments';
import type { UpSub, UpstreamEvents, UpstreamLike } from './brokers/types';
import type { Logger } from './util/log';

export interface FeedSubscriber {
  readonly connId: number;
  deliver(msg: ServerMsg): void;
}

export type WantMode = 'ltp' | 'quote' | 'depth';

interface Counts {
  ltp: number;
  quote: number;
  depth: number;
}

interface KeyState {
  key: string;
  rec: InstrumentRecord;
  conns: Map<FeedSubscriber, Counts>;
  upTick: 0 | 1 | 2;
  upDepth: boolean;
  timer: NodeJS.Timeout | null;
}

export type AddResult = { ok: true } | { ok: false; code: string; message: string };

const keyOf = (exchangeType: number, token: string): string => `${exchangeType}|${token}`;
const MAX_DEPTH_TOKENS = 50;

export class Feed {
  private readonly keys = new Map<string, KeyState>();
  private readonly byConn = new Map<FeedSubscriber, Map<string, { key: string; mode: WantMode }>>();
  private readonly attached = new Set<FeedSubscriber>();
  private upstream: UpstreamLike | null = null;
  private closed = false;
  private depthTokens = 0;
  /** last known stream state, replayed to newly attached sockets */
  lastStatus: Extract<ServerMsg, { type: 'status' }> | null = null;
  /** frames the hub could not use (unknown token etc.) */
  unrouted = 0;
  ticksOut = 0;

  constructor(
    private readonly cfg: HubConfig,
    private readonly log: Logger,
    /** opens the broker connection (Angel's stream, Upstox's, Kotak's… — the Feed does not care which) */
    private readonly makeUpstream: (events: UpstreamEvents) => UpstreamLike,
    /** called when the broker rejected our credentials on the stream */
    private readonly onAuthFailed: (reason: string) => void,
    private readonly now: () => number = Date.now,
  ) {}

  /** active upstream (mode, token) subscriptions — also used by tests and /health */
  get upstreamSubs(): number {
    return this.upstream?.subCount ?? 0;
  }
  get upstreamState(): string {
    return this.upstream?.status ?? 'idle';
  }
  get badFrames(): number {
    return this.upstream?.badFrames ?? 0;
  }
  get subscriberCount(): number {
    return this.attached.size;
  }

  attach(s: FeedSubscriber): void {
    if (this.closed) return;
    this.attached.add(s);
    if (this.lastStatus) s.deliver(this.lastStatus);
  }

  detach(s: FeedSubscriber): void {
    this.removeAll(s);
    this.attached.delete(s);
  }

  broadcast(msg: ServerMsg): void {
    for (const s of this.attached) s.deliver(msg);
  }

  private ensureUpstream(): UpstreamLike {
    if (this.upstream) return this.upstream;
    const up = this.makeUpstream({
      frame: (f) => this.onFrame(f),
      state: (s, detail) => {
        const msg: ServerMsg = { type: 'status', feed: s, ...(detail ? { detail } : {}) };
        this.lastStatus = msg as Extract<ServerMsg, { type: 'status' }>;
        this.broadcast(msg);
      },
      authFailed: (reason) => this.onAuthFailed(reason),
      upstreamError: (message) => this.broadcast({ type: 'error', code: 'upstream_error', message }),
    });
    this.upstream = up;
    up.start();
    return up;
  }

  // ------------------------------------------------------------------------------------------------ subscriptions

  add(sub: FeedSubscriber, subId: string, rec: InstrumentRecord, mode: WantMode): AddResult {
    if (this.closed) return { ok: false, code: 'unavailable', message: 'feed is shutting down' };
    if (mode === 'depth' && (rec.exchangeType !== 1 || (!this.hasDepth(rec) && this.depthTokens >= MAX_DEPTH_TOKENS))) {
      return { ok: false, code: 'depth_unsupported', message: rec.exchangeType !== 1 ? 'market depth is only available for NSE cash symbols' : 'too many depth subscriptions' };
    }
    // replace an existing subscription with the same id
    if (this.byConn.get(sub)?.has(subId)) this.remove(sub, subId);

    const key = keyOf(rec.exchangeType, rec.token);
    let ks = this.keys.get(key);
    const isNew = !ks;
    if (!ks) {
      ks = { key, rec, conns: new Map(), upTick: 0, upDepth: false, timer: null };
    }
    // limit check: how many NEW upstream subscriptions would this add?
    const counts = ks.conns.get(sub) ?? { ltp: 0, quote: 0, depth: 0 };
    const wantTickAfter = mode === 'depth' ? this.wantTick(ks) : Math.max(this.wantTick(ks), mode === 'quote' ? 2 : 1);
    let extra = 0;
    if (mode !== 'depth' && ks.upTick === 0 && wantTickAfter > 0) extra++;
    if (mode === 'depth' && !ks.upDepth) extra++;
    const upstream = this.upstream;
    if (extra > 0 && (upstream?.subCount ?? 0) + extra > this.cfg.subLimit) {
      return { ok: false, code: 'sub_limit', message: `subscription limit reached (${this.cfg.subLimit})` };
    }

    if (isNew) this.keys.set(key, ks);
    counts[mode]++;
    ks.conns.set(sub, counts);
    let idx = this.byConn.get(sub);
    if (!idx) this.byConn.set(sub, (idx = new Map()));
    idx.set(subId, { key, mode });
    this.attached.add(sub);
    this.ensureUpstream();
    this.reconcile(ks);
    return { ok: true };
  }

  private hasDepth(rec: InstrumentRecord): boolean {
    return this.keys.get(keyOf(rec.exchangeType, rec.token))?.upDepth === true;
  }

  remove(sub: FeedSubscriber, subId: string): boolean {
    const idx = this.byConn.get(sub);
    const e = idx?.get(subId);
    if (!idx || !e) return false;
    idx.delete(subId);
    if (idx.size === 0) this.byConn.delete(sub);
    const ks = this.keys.get(e.key);
    if (ks) {
      const c = ks.conns.get(sub);
      if (c) {
        c[e.mode]--;
        if (c.ltp <= 0 && c.quote <= 0 && c.depth <= 0) ks.conns.delete(sub);
      }
      this.reconcile(ks);
    }
    return true;
  }

  removeAll(sub: FeedSubscriber): void {
    const idx = this.byConn.get(sub);
    if (!idx) return;
    for (const id of [...idx.keys()]) this.remove(sub, id);
  }

  private wantTick(ks: KeyState): 0 | 1 | 2 {
    let ltp = false;
    for (const c of ks.conns.values()) {
      if (c.quote > 0) return 2;
      if (c.ltp > 0) ltp = true;
    }
    return ltp ? 1 : 0;
  }

  private wantDepth(ks: KeyState): boolean {
    for (const c of ks.conns.values()) if (c.depth > 0) return true;
    return false;
  }

  /** Bring the upstream in line with what browsers want. Upgrades are immediate, downgrades and removals are debounced. */
  private reconcile(ks: KeyState): void {
    const up = this.upstream;
    if (!up) return;
    const wt = this.wantTick(ks);
    const wd = this.wantDepth(ks);
    const sub = (mode: 1 | 2 | 4): UpSub => ({ mode, exchangeType: ks.rec.exchangeType, token: ks.rec.token });

    // upgrades / new subscriptions: act now
    if (wt > ks.upTick) {
      const old = ks.upTick;
      up.subscribe([sub(wt as 1 | 2)]);
      ks.upTick = wt;
      if (old > 0) up.unsubscribe([sub(old as 1 | 2)]); // mode 2 already carries the LTP
    }
    if (wd && !ks.upDepth) {
      up.subscribe([sub(4)]);
      ks.upDepth = true;
      this.depthTokens++;
    }

    const needDowngrade = wt < ks.upTick || (!wd && ks.upDepth);
    if (!needDowngrade) {
      this.gc(ks);
      return;
    }
    if (ks.timer) return;
    ks.timer = setTimeout(() => {
      ks.timer = null;
      this.applyDowngrade(ks);
    }, this.cfg.timing.unsubDebounceMs);
    ks.timer.unref?.();
  }

  private applyDowngrade(ks: KeyState): void {
    const up = this.upstream;
    if (!up || this.closed) return;
    const wt = this.wantTick(ks);
    const wd = this.wantDepth(ks);
    const sub = (mode: 1 | 2 | 4): UpSub => ({ mode, exchangeType: ks.rec.exchangeType, token: ks.rec.token });
    if (wt < ks.upTick) {
      const old = ks.upTick;
      if (wt > 0) up.subscribe([sub(wt as 1 | 2)]);
      up.unsubscribe([sub(old as 1 | 2)]);
      ks.upTick = wt;
    }
    if (!wd && ks.upDepth) {
      up.unsubscribe([sub(4)]);
      ks.upDepth = false;
      this.depthTokens = Math.max(0, this.depthTokens - 1);
    }
    this.gc(ks);
  }

  private gc(ks: KeyState): void {
    if (ks.conns.size === 0 && ks.upTick === 0 && !ks.upDepth && !ks.timer) this.keys.delete(ks.key);
  }

  // ------------------------------------------------------------------------------------------------ fan-out

  private onFrame(f: ParsedFrame): void {
    const ks = this.keys.get(keyOf(f.exchangeType, f.token));
    if (!ks) {
      this.unrouted++;
      return;
    }
    const ts = f.exchTsMs > 0 ? f.exchTsMs : this.now();
    if (f.kind === 'depth') {
      let msg: ServerMsg | null = null;
      for (const [s, c] of ks.conns) {
        if (c.depth <= 0) continue;
        msg ??= { type: 'depth', sym: ks.rec.id, ts, bids: levels(f.bids), asks: levels(f.asks) };
        s.deliver(msg);
      }
      return;
    }
    let lite: ServerMsg | null = null;
    let full: ServerMsg | null = null;
    for (const [s, c] of ks.conns) {
      if (c.quote > 0) {
        full ??= tickMsg(ks.rec.id, f, ts, f.mode >= 2, true);
        s.deliver(full);
        this.ticksOut++;
      } else if (c.ltp > 0) {
        lite ??= tickMsg(ks.rec.id, f, ts, false, false);
        s.deliver(lite);
        this.ticksOut++;
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const ks of this.keys.values()) if (ks.timer) clearTimeout(ks.timer);
    this.keys.clear();
    this.byConn.clear();
    this.attached.clear();
    this.upstream?.close();
    this.upstream = null;
  }

  get isClosed(): boolean {
    return this.closed;
  }
}

function levels(ls: DepthLevel[]): [number, number, number][] {
  return ls.map((l) => [l.price, l.qty, l.orders]);
}

function tickMsg(sym: string, f: TickFrame, ts: number, withQuote: boolean, withClose = withQuote): ServerMsg {
  const m: Extract<ServerMsg, { type: 'tick' }> = { type: 'tick', sym, ltp: f.ltp, ts };
  if (withQuote) {
    if (f.volume !== undefined) m.vol = f.volume;
    if (f.lastQty !== undefined) m.lastQty = f.lastQty;
    if (f.open !== undefined) m.o = f.open;
    if (f.high !== undefined) m.h = f.high;
    if (f.low !== undefined) m.l = f.low;
    if (f.avgPrice !== undefined) m.avg = f.avgPrice;
  }
  if (withClose && f.close !== undefined) m.pc = f.close;
  return m;
}
