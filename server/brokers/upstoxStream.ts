// Upstox Market Data Feed V3 stream (protobuf over WebSocket).
//
// Verified against the official upstox-js-sdk source (feeder/MarketDataFeederV3.js + the .proto), NOT against a live account:
//   • the wss URL is single-use and comes from GET /v3/feed/market-data-feed/authorize (a fresh one for every (re)connect),
//   • subscribe = binary frame holding JSON {guid, method:"sub"|"unsub", data:{mode?, instrumentKeys:[…]}},
//   • modes: "ltpc" (last price only) and "full" (quote + 5-level depth + OHLC); an instrument has ONE mode at a time,
//   • every server frame is a protobuf FeedResponse { type, feeds{instrumentKey → Feed}, currentTs }.
// The hub's feed asks for several modes of the same symbol at once (price + quote + depth). Upstox allows one, so this class
// tracks what is wanted per instrument and sends only the net result ("full" if quote or depth is wanted, else "ltpc").

import { randomUUID } from 'node:crypto';
import protobuf from 'protobufjs';
import { WebSocket } from 'ws';
import type { DepthLevel, DepthFrame, TickFrame } from '../angel/frames';
import { LiveStream, type StreamOptions } from './stream';
import { UPSTOX_PROTO } from './upstox.proto';
import type { UpSub } from './types';

const BATCH = 100;
const MAX_FRAME = 4 * 1024 * 1024;

let cachedRoot: protobuf.Root | null = null;
/** parsed once per process */
export function upstoxRoot(): protobuf.Root {
  cachedRoot ??= protobuf.parse(UPSTOX_PROTO).root;
  return cachedRoot;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const pos = (v: unknown): number | undefined => {
  const n = num(v);
  return n !== undefined && n > 0 ? n : undefined;
};

export interface UpstoxStreamOptions extends StreamOptions {
  /** returns a fresh single-use wss URL; throws BrokerError('auth') when Upstox rejects the token */
  authorize: () => Promise<string>;
}

interface Want {
  exchangeType: number;
  modes: Set<number>;
}

export class UpstoxStream extends LiveStream {
  /** instrument key → what the hub wants from it */
  private readonly want = new Map<string, Want>();
  /** instrument key → the Upstox mode currently in force on the server */
  private readonly applied = new Map<string, 'ltpc' | 'full'>();
  private readonly FeedResponse: protobuf.Type;

  constructor(private readonly opts: UpstoxStreamOptions) {
    super(opts);
    this.FeedResponse = upstoxRoot().lookupType('com.upstox.marketdatafeederv3udapi.rpc.proto.FeedResponse');
  }

  protected async createSocket(): Promise<WebSocket> {
    const url = await this.opts.authorize();
    return new WebSocket(url, { handshakeTimeout: 15_000, perMessageDeflate: false, maxPayload: MAX_FRAME, followRedirects: true });
  }

  protected onOpen(): void {
    this.applied.clear();
    this.sync([...this.want.keys()]);
  }

  protected onChange(added: UpSub[], gone: UpSub[], open: boolean): void {
    const touched = new Set<string>();
    for (const s of added) {
      let w = this.want.get(s.token);
      if (!w) this.want.set(s.token, (w = { exchangeType: s.exchangeType, modes: new Set() }));
      w.modes.add(s.mode);
      touched.add(s.token);
    }
    for (const s of gone) {
      const w = this.want.get(s.token);
      if (!w) continue;
      w.modes.delete(s.mode);
      if (w.modes.size === 0) this.want.delete(s.token);
      touched.add(s.token);
    }
    if (open) this.sync([...touched]);
    else for (const k of touched) if (!this.want.has(k)) this.applied.delete(k);
  }

  private effective(key: string): 'ltpc' | 'full' | undefined {
    const w = this.want.get(key);
    if (!w || w.modes.size === 0) return undefined;
    return w.modes.has(2) || w.modes.has(3) || w.modes.has(4) ? 'full' : 'ltpc';
  }

  /** bring the server in line with `want` for these instruments */
  private sync(keys: string[]): void {
    const subs: Record<'ltpc' | 'full', string[]> = { ltpc: [], full: [] };
    const unsubs: string[] = [];
    for (const k of keys) {
      const eff = this.effective(k);
      const prev = this.applied.get(k);
      if (eff === undefined) {
        if (prev) unsubs.push(k);
        this.applied.delete(k);
      } else if (eff !== prev) {
        subs[eff].push(k);
        this.applied.set(k, eff);
      }
    }
    for (const mode of ['ltpc', 'full'] as const) this.sendBatches('sub', subs[mode], mode);
    this.sendBatches('unsub', unsubs);
  }

  private sendBatches(method: 'sub' | 'unsub', keys: string[], mode?: 'ltpc' | 'full'): void {
    for (let i = 0; i < keys.length; i += BATCH) {
      const data: { instrumentKeys: string[]; mode?: string } = { instrumentKeys: keys.slice(i, i + BATCH) };
      if (mode) data.mode = mode;
      this.send(Buffer.from(JSON.stringify({ guid: randomUUID(), method, data })));
    }
  }

  // ---------------------------------------------------------------------------------------------- incoming

  protected onData(buf: Buffer, isBinary: boolean): void {
    if (!isBinary) return; // Upstox sends protobuf only; anything textual is not a price
    let msg: Obj;
    try {
      msg = this.FeedResponse.toObject(this.FeedResponse.decode(buf), { longs: Number, enums: String, defaults: false }) as Obj;
    } catch {
      this.bad('protobuf decode failed', buf.length);
      return;
    }
    const feeds = obj(msg.feeds);
    if (!feeds) return; // market_info frames carry no prices
    const currentTs = pos(msg.currentTs) ?? 0;
    for (const [key, f] of Object.entries(feeds)) {
      const feed = obj(f);
      if (feed) this.onFeed(key, feed, currentTs);
    }
  }

  private onFeed(key: string, feed: Obj, currentTs: number): void {
    const w = this.want.get(key);
    if (!w) return; // an update for something we just unsubscribed
    const full = obj(feed.fullFeed);
    const ff = obj(full?.marketFF) ?? obj(full?.indexFF);
    const ltpc = obj(feed.ltpc) ?? obj(ff?.ltpc) ?? obj(obj(feed.firstLevelWithGreeks)?.ltpc);
    const ltp = pos(ltpc?.ltp);
    if (!ltpc || ltp === undefined) return;
    let ts = pos(ltpc.ltt) ?? currentTs;
    if (ts > 0 && ts < 1e11) ts *= 1000; // seconds → ms, in case a feed sends seconds
    const base = { exchangeType: w.exchangeType, token: key, seq: 0, exchTsMs: ts };

    const tick: TickFrame = { ...base, kind: 'tick', mode: ff ? 2 : 1, ltp };
    const lastQty = num(ltpc.ltq);
    if (lastQty !== undefined && lastQty >= 0) tick.lastQty = lastQty;
    const prevClose = pos(ltpc.cp);
    if (prevClose !== undefined) tick.close = prevClose;
    if (ff) {
      const vol = num(ff.vtt);
      if (vol !== undefined && vol >= 0) tick.volume = vol;
      const atp = pos(ff.atp);
      if (atp !== undefined) tick.avgPrice = atp;
      const tbq = num(ff.tbq);
      if (tbq !== undefined && tbq >= 0) tick.totalBuyQty = tbq;
      const tsq = num(ff.tsq);
      if (tsq !== undefined && tsq >= 0) tick.totalSellQty = tsq;
      const oi = num(ff.oi);
      if (oi !== undefined && oi > 0) tick.oi = oi;
      // today's O/H/L: the "1d" entry of the OHLC list (label spelling taken from Upstox's docs; absent → simply not shown)
      const list = obj(ff.marketOHLC)?.ohlc;
      if (Array.isArray(list)) {
        const day = list.map(obj).find((o) => o && typeof o.interval === 'string' && /^(1d|d|1day)$/i.test(o.interval));
        if (day) {
          const o = pos(day.open);
          const h = pos(day.high);
          const l = pos(day.low);
          if (o !== undefined && h !== undefined && l !== undefined && h >= l) {
            tick.open = o;
            tick.high = h;
            tick.low = l;
          }
        }
      }
    }
    this.emit(tick);

    if (w.modes.has(4) && obj(full?.marketFF)) {
      const bidAsk = obj(obj(full?.marketFF)?.marketLevel)?.bidAskQuote;
      if (Array.isArray(bidAsk)) {
        const bids: DepthLevel[] = [];
        const asks: DepthLevel[] = [];
        for (const q of bidAsk) {
          const o = obj(q);
          if (!o) continue;
          const bp = pos(o.bidP);
          const ap = pos(o.askP);
          if (bp !== undefined) bids.push({ price: bp, qty: Math.max(0, num(o.bidQ) ?? 0), orders: 0 });
          if (ap !== undefined) asks.push({ price: ap, qty: Math.max(0, num(o.askQ) ?? 0), orders: 0 });
        }
        if (bids.length || asks.length) {
          const d: DepthFrame = { ...base, kind: 'depth', mode: 4, bids, asks };
          this.emit(d);
        }
      }
    }
  }
}
