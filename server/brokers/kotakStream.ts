// Kotak Neo live prices (SFeed, "native_batch" protocol) — transcribed from the official kotakneoapi 3.0.13 SDK
// (websocket/feed/client.py + protocol.py). NEVER run against a live feed from here.
//
//   1. open the WebSocket (URL from Kotak's config service, else the login reply, else wss://sfeed.kotaksecurities.com/apifeed)
//   2. send one JSON text frame { user: <UCC>, auth: <sid>, format: "native_batch", source: "NEOTRADEAPI", platform: "Web", … }
//   3. the reply is a JSON text frame with message_code 1117 / 1119 and { exchanges: { nse_cm: { value: 1, divider: 100 }, … } }
//   4. subscribe with JSON text frames { event: "subscribeScripsLite" | "subscribeScrips" | "subscribeDepth" | "subscribeIndices",
//      inputtoken: "nse_cm|11536,nse_cm|1594" } — each event is its own subscription, so price / quote / depth coexist.
//   5. data arrives as binary frames of packed little-endian packets (kotakFrames.ts); prices are integers ÷ the exchange divider.
// There is no application heartbeat; the WebSocket ping/pong that LiveStream already does keeps it alive.

import type { WebSocket as WS } from 'ws';
import { WebSocket } from 'ws';
import type { DepthFrame, DepthLevel, TickFrame } from '../angel/frames';
import { safeText } from '../util/log';
import { DEFAULT_DIVIDER, MSG_AUTH_RESPONSES, decodePacket, splitBatch, type KotakMsg } from './kotakFrames';
import { LiveStream, type StreamOptions } from './stream';
import type { UpSub } from './types';

const DAY_MS = 86_400_000;
const AUTH_WAIT_MS = 10_000;
const BATCH = 100;
const MAX_TOKENS = 3000; // the SDK's own subscription cap

/** canonical segment code (what the hub uses) ↔ Kotak segment name */
export const SEG_NAME: Record<number, string> = { 1: 'nse_cm', 3: 'bse_cm' };
export const SEG_CODE: Record<string, number> = { nse_cm: 1, bse_cm: 3 };

type Intent = 'lite' | 'scrips' | 'depth' | 'index';
const SUBSCRIBE: Record<Intent, string> = { lite: 'subscribeScripsLite', scrips: 'subscribeScrips', depth: 'subscribeDepth', index: 'subscribeIndices' };
const UNSUBSCRIBE: Record<Intent, string> = { lite: 'unsubscribeScripsLite', scrips: 'unsubscribeScrips', depth: 'unsubscribeDepth', index: 'unsubscribeIndices' };

/** Kotak identifies stocks by a numeric token and indices by their name ("Nifty 50") */
export const isIndexToken = (token: string): boolean => !/^\d+$/.test(token);

const intentOf = (s: UpSub): Intent => (isIndexToken(s.token) ? 'index' : s.mode === 1 ? 'lite' : s.mode === 4 ? 'depth' : 'scrips');
const idxKey = (name: string): string => name.trim().replace(/\s+/g, ' ').toLowerCase();

/** The feed's own timestamp when it looks like Unix seconds or ms; otherwise the time we received the tick (never a guessed epoch). */
export function tickTime(raw: number, now: number): number {
  if (raw >= 1e12 && raw <= now + 60_000 && raw > now - 5 * DAY_MS) return raw;
  if (raw >= 1e9 && raw < 1e11) {
    const ms = raw * 1000;
    if (ms <= now + 60_000 && ms > now - 5 * DAY_MS) return ms;
  }
  return now;
}

export interface KotakStreamOptions extends StreamOptions {
  feedUrl: () => string;
  /** UCC and session id from the login — the feed's `user` and `auth` */
  user: string;
  auth: string;
}

interface Ref {
  intent: Intent;
  seg: string;
  token: string;
  n: number;
}

export class KotakStream extends LiveStream {
  /** `${intent}|${seg}|${token}` → how many hub subscriptions need it */
  private readonly refs = new Map<string, Ref>();
  /** `${seg}|${token}` → canonical exchange type, for stock packets */
  private readonly route = new Map<string, number>();
  /** lower-case index name → (seg, token as subscribed), for index packets (they carry a name, not our token) */
  private readonly indexByName = new Map<string, { seg: string; token: string }>();
  private readonly dividers = new Map<number, number>();
  private authed = false;
  private authTimer: NodeJS.Timeout | null = null;
  private warnedText = false;

  constructor(private readonly opts: KotakStreamOptions) {
    super(opts);
  }

  protected async createSocket(): Promise<WS> {
    return new WebSocket(this.opts.feedUrl(), { handshakeTimeout: 15_000, perMessageDeflate: false, maxPayload: 4 * 1024 * 1024, followRedirects: true });
  }

  protected onOpen(): void {
    this.authed = false;
    this.dividers.clear();
    this.send(
      JSON.stringify({
        user: this.opts.user,
        auth: this.opts.auth,
        format: 'native_batch',
        source: 'NEOTRADEAPI',
        platform: 'Web',
        version: '1.2.3',
        sdk_version: 2,
        sdk_date: '2026-08-07T09:41:17.667Z',
        conn_req_time: this.now(),
        sessionValidation: false,
      }),
    );
    this.clearAuthTimer();
    this.authTimer = setTimeout(() => {
      this.authTimer = null;
      if (!this.authed) {
        this.o.log.warn('Kotak feed: no login reply');
        this.dropAndReconnect('feed login timed out');
      }
    }, AUTH_WAIT_MS);
    this.authTimer.unref?.();
  }

  override close(): void {
    this.clearAuthTimer();
    super.close();
  }

  private clearAuthTimer(): void {
    if (this.authTimer) clearTimeout(this.authTimer);
    this.authTimer = null;
  }

  // ---------------------------------------------------------------------------------------------- subscriptions

  protected onChange(added: UpSub[], gone: UpSub[], open: boolean): void {
    const toSub: Ref[] = [];
    const toUnsub: Ref[] = [];
    for (const s of added) {
      const seg = SEG_NAME[s.exchangeType];
      if (!seg) continue; // a segment Kotak cash feed adapter does not serve
      const intent = intentOf(s);
      const key = `${intent}|${seg}|${s.token}`;
      let r = this.refs.get(key);
      if (!r) this.refs.set(key, (r = { intent, seg, token: s.token, n: 0 }));
      r.n++;
      if (r.n === 1) toSub.push(r);
      if (intent === 'index') this.indexByName.set(idxKey(s.token), { seg, token: s.token });
      else this.route.set(`${seg}|${s.token}`, s.exchangeType);
    }
    for (const s of gone) {
      const seg = SEG_NAME[s.exchangeType];
      if (!seg) continue;
      const intent = intentOf(s);
      const key = `${intent}|${seg}|${s.token}`;
      const r = this.refs.get(key);
      if (!r) continue;
      r.n--;
      if (r.n <= 0) {
        this.refs.delete(key);
        toUnsub.push(r);
        // forget the route only when no intent still wants the instrument
        const still = [...this.refs.values()].some((x) => x.seg === seg && x.token === s.token);
        if (!still) {
          this.route.delete(`${seg}|${s.token}`);
          if (intent === 'index') this.indexByName.delete(idxKey(s.token));
        }
      }
    }
    if (open && this.authed) {
      this.sendEvents(UNSUBSCRIBE, toUnsub);
      this.sendEvents(SUBSCRIBE, toSub);
    }
  }

  private sendEvents(names: Record<Intent, string>, refs: Ref[]): void {
    if (refs.length === 0) return;
    const by = new Map<Intent, string[]>();
    for (const r of refs) {
      const l = by.get(r.intent) ?? [];
      l.push(`${r.seg}|${r.token}`);
      by.set(r.intent, l);
    }
    for (const [intent, list] of by) {
      for (let i = 0; i < list.length; i += BATCH) this.send(JSON.stringify({ event: names[intent], inputtoken: list.slice(i, i + BATCH).join(',') }));
    }
  }

  private resubscribeAll(): void {
    const all = [...this.refs.values()];
    if (all.length > MAX_TOKENS) this.o.log.warn('Kotak feed: more subscriptions than the SDK documents as the cap', { n: all.length, cap: MAX_TOKENS });
    this.sendEvents(SUBSCRIBE, all);
  }

  // ---------------------------------------------------------------------------------------------- incoming

  protected onData(buf: Buffer, isBinary: boolean): void {
    if (!isBinary) {
      this.onText(buf.toString('utf8'));
      return;
    }
    if (!this.authed) return; // data before the login reply cannot be priced (no dividers yet)
    for (const p of splitBatch(buf)) {
      let m: KotakMsg | null;
      try {
        m = decodePacket(p, this.dividers);
      } catch {
        this.bad('packet decode failed', p.length);
        continue;
      }
      if (m) this.onMsg(m);
    }
  }

  private onText(text: string): void {
    let j: Record<string, unknown> | null;
    try {
      const v: unknown = JSON.parse(text);
      j = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      j = null;
    }
    if (!j) return;
    if (this.authed) return; // acknowledgements and status texts carry no prices
    const code = typeof j.message_code === 'number' ? j.message_code : NaN;
    if (MSG_AUTH_RESPONSES.includes(code)) {
      if (j.format === 'native_fallback') {
        this.o.events.authFailed('Kotak feed offered an unsupported format');
        this.dropAndReconnect('unsupported feed format');
        return;
      }
      const ex = j.exchanges && typeof j.exchanges === 'object' ? (j.exchanges as Record<string, unknown>) : {};
      for (const [name, info] of Object.entries(ex)) {
        if (!info || typeof info !== 'object') continue;
        const o = info as { value?: unknown; divider?: unknown };
        const id = typeof o.value === 'number' ? o.value : undefined;
        const div = typeof o.divider === 'number' && o.divider > 0 ? o.divider : DEFAULT_DIVIDER;
        if (id !== undefined) this.dividers.set(id, div);
        void name;
      }
      this.authed = true;
      this.clearAuthTimer();
      this.o.log.info('Kotak feed authenticated', { exchanges: this.dividers.size });
      this.resubscribeAll();
      return;
    }
    // anything else before the login reply: a clear rejection ends the session, anything unfamiliar is only logged
    const msg = `${typeof j.emsg === 'string' ? j.emsg : ''} ${typeof j.message === 'string' ? j.message : ''} ${typeof j.stat === 'string' ? j.stat : ''}`;
    if (/not_ok|invalid|unauthori[sz]ed|expired|session|forbidden/i.test(msg)) {
      this.o.events.authFailed(safeText(`Kotak feed rejected the login: ${msg.trim()}`, 160));
      this.dropAndReconnect('feed login rejected');
    } else if (!this.warnedText) {
      this.warnedText = true;
      this.o.log.warn('Kotak feed: unfamiliar first message', { code: Number.isFinite(code) ? code : undefined });
    }
  }

  private wantsDepth(seg: string, token: string): boolean {
    return this.refs.has(`depth|${seg}|${token}`);
  }

  private onMsg(m: KotakMsg): void {
    const now = this.now();
    if (m.kind === 'index') {
      const hit = this.indexByName.get(idxKey(m.name));
      if (!hit) return;
      const exchangeType = SEG_CODE[hit.seg];
      if (!exchangeType || m.value <= 0) return;
      const t: TickFrame = { kind: 'tick', mode: 2, exchangeType, token: hit.token, seq: 0, exchTsMs: tickTime(m.lastTradeTime, now), ltp: m.value };
      if (m.close > 0) t.close = m.close;
      if (m.open > 0 && m.high > 0 && m.low > 0 && m.high >= m.low) {
        t.open = m.open;
        t.high = m.high;
        t.low = m.low;
      }
      this.emit(t);
      return;
    }
    const exchangeType = this.route.get(`${m.exchange}|${m.token}`);
    if (exchangeType === undefined || m.ltp <= 0) return;
    const base = { exchangeType, token: m.token, seq: 0, exchTsMs: tickTime(m.lastTradeTime, now) };
    if (m.kind === 'mini') {
      const t: TickFrame = { ...base, kind: 'tick', mode: 1, ltp: m.ltp };
      if (m.lastQty >= 0) t.lastQty = m.lastQty;
      if (m.close > 0) t.close = m.close;
      this.emit(t);
      return;
    }
    const t: TickFrame = { ...base, kind: 'tick', mode: 2, ltp: m.ltp };
    if (m.lastQty >= 0) t.lastQty = m.lastQty;
    if (m.close > 0) t.close = m.close;
    if (m.avg > 0) t.avgPrice = m.avg;
    if (m.volume >= 0) t.volume = m.volume;
    if (m.totalBuy >= 0) t.totalBuyQty = m.totalBuy;
    if (m.totalSell >= 0) t.totalSellQty = m.totalSell;
    if (m.oi > 0) t.oi = m.oi;
    if (m.open > 0 && m.high > 0 && m.low > 0 && m.high >= m.low) {
      t.open = m.open;
      t.high = m.high;
      t.low = m.low;
    }
    this.emit(t);
    if (m.level >= 8 && this.wantsDepth(m.exchange, m.token)) {
      const lv = (r: { price: number; qty: number; orders: number }): DepthLevel => ({ price: r.price, qty: Math.max(0, r.qty), orders: Math.max(0, r.orders) });
      const bids = m.buy.filter((r) => r.price > 0).map(lv);
      const asks = m.sell.filter((r) => r.price > 0).map(lv);
      if (bids.length || asks.length) {
        const d: DepthFrame = { ...base, kind: 'depth', mode: 4, bids, asks };
        this.emit(d);
      }
    }
  }
}
