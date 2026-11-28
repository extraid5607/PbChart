// Upstream client for Angel One's SmartAPI WebSocket 2.0 ("smart-stream").
//
// UNVERIFIED (recalled from the official SDK): the upgrade headers, the text "ping"/"pong" heartbeat, the subscribe JSON and
// the binary frames (see frames.ts). Everything is isolated here so a wrong guess is a local fix.
//
// Behaviour: connect with the 4 headers, ping every upstreamPingMs, treat silence of upstreamDeadMs as a dead link, reconnect
// with exponential backoff + jitter (reset after reconnectHealthyMs of stable connection) and re-send every active
// subscription after each reconnect. Frames that do not parse are dropped and counted, never forwarded.

import { WebSocket } from 'ws';
import type { HubConfig } from '../config';
import { backoffMs } from '../util/bucket';
import { safeText, type Logger } from '../util/log';
import { parseFrameEx, isSaneFrame, type ParsedFrame } from './frames';
import type { AngelTokens } from './rest';

export type UpstreamState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface UpstreamEvents {
  frame(f: ParsedFrame): void;
  /** 'connected' after every successful (re)connect, 'reconnecting' when the link dropped, 'down' after close() */
  state(s: 'connected' | 'reconnecting' | 'down', detail?: string): void;
  /** the broker rejected our credentials (HTTP 401/403 on upgrade or an auth error message) */
  authFailed(reason: string): void;
  /** broker reported an error for a subscription (text frame) */
  upstreamError(message: string): void;
}

export interface UpstreamOptions {
  cfg: HubConfig;
  log: Logger;
  tokens: () => Promise<AngelTokens>;
  events: UpstreamEvents;
  now?: () => number;
  rnd?: () => number;
}

/** one (mode, exchangeType, token) subscription */
export interface UpSub {
  mode: 1 | 2 | 3 | 4;
  exchangeType: number;
  token: string;
}

const subKey = (s: UpSub): string => `${s.mode}|${s.exchangeType}|${s.token}`;
const BATCH = 100;

export class UpstreamWs {
  private ws: WebSocket | null = null;
  private state: UpstreamState = 'idle';
  private readonly active = new Map<string, UpSub>();
  private pingTimer: NodeJS.Timeout | null = null;
  private deadTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private healthyTimer: NodeJS.Timeout | null = null;
  private attempt = 0;
  private lastMsg = 0;
  private corr = 0;
  badFrames = 0;
  framesIn = 0;
  private readonly now: () => number;
  private readonly rnd: () => number;
  private connectSeq = 0;

  constructor(private readonly o: UpstreamOptions) {
    this.now = o.now ?? Date.now;
    this.rnd = o.rnd ?? Math.random;
  }

  get status(): UpstreamState {
    return this.state;
  }
  get isOpen(): boolean {
    return this.state === 'open';
  }
  /** number of active (mode,token) subscriptions */
  get subCount(): number {
    return this.active.size;
  }

  start(): void {
    if (this.state !== 'idle' && this.state !== 'closed') return;
    this.state = 'connecting';
    void this.connect();
  }

  close(): void {
    const was = this.state;
    this.state = 'closed';
    this.clearTimers();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.removeAllListeners();
      ws.on('error', () => {});
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
      }, 500).unref?.();
    }
    if (was !== 'closed' && was !== 'idle') this.o.events.state('down');
  }

  subscribe(subs: UpSub[]): void {
    const fresh: UpSub[] = [];
    for (const s of subs) {
      const k = subKey(s);
      if (!this.active.has(k)) {
        this.active.set(k, s);
        fresh.push(s);
      }
    }
    if (fresh.length && this.state === 'open') this.sendBatches(1, fresh);
  }

  unsubscribe(subs: UpSub[]): void {
    const gone: UpSub[] = [];
    for (const s of subs) if (this.active.delete(subKey(s))) gone.push(s);
    if (gone.length && this.state === 'open') this.sendBatches(0, gone);
  }

  private sendBatches(action: 0 | 1, subs: UpSub[]): void {
    // group by (mode, exchangeType); the SDK takes a tokenList per exchangeType inside one message per mode
    const byMode = new Map<number, Map<number, string[]>>();
    for (const s of subs) {
      let ex = byMode.get(s.mode);
      if (!ex) byMode.set(s.mode, (ex = new Map()));
      let toks = ex.get(s.exchangeType);
      if (!toks) ex.set(s.exchangeType, (toks = []));
      toks.push(s.token);
    }
    for (const [mode, ex] of byMode) {
      // chunk per exchangeType so no message carries more than BATCH tokens
      const lists: { exchangeType: number; tokens: string[] }[] = [];
      for (const [exchangeType, toks] of ex) for (let i = 0; i < toks.length; i += BATCH) lists.push({ exchangeType, tokens: toks.slice(i, i + BATCH) });
      for (const tokenList of lists) {
        this.corr = (this.corr + 1) % 1_000_000_000;
        this.rawSend(JSON.stringify({ correlationID: `c${this.corr}`, action, params: { mode, tokenList: [tokenList] } }));
      }
    }
  }

  private rawSend(text: string): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(text);
    } catch (e) {
      this.o.log.warn('upstream send failed', { err: safeText(e) });
    }
  }

  private clearTimers(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.deadTimer) clearInterval(this.deadTimer);
    if (this.healthyTimer) clearTimeout(this.healthyTimer);
    this.pingTimer = this.deadTimer = this.healthyTimer = null;
  }

  private async connect(): Promise<void> {
    const seq = ++this.connectSeq;
    let t: AngelTokens;
    try {
      t = await this.o.tokens();
    } catch (e) {
      if (this.state === 'closed' || seq !== this.connectSeq) return;
      this.o.log.warn('upstream: no credentials yet', { err: safeText(e) });
      this.scheduleReconnect('waiting for broker login');
      return;
    }
    if (this.state === 'closed' || seq !== this.connectSeq) return;
    const a = this.o.cfg.angel;
    const headers: Record<string, string> = {
      Authorization: a.wsBearer ? `Bearer ${t.jwt}` : t.jwt,
      'x-api-key': t.apiKey,
      'x-client-code': t.clientCode,
      'x-feed-token': t.feed,
    };
    let ws: WebSocket;
    try {
      ws = new WebSocket(a.wsUrl, { headers, handshakeTimeout: 15_000, perMessageDeflate: false, maxPayload: 1024 * 1024 });
    } catch (e) {
      this.scheduleReconnect(safeText(e, 120));
      return;
    }
    this.ws = ws;
    ws.binaryType = 'nodebuffer';

    ws.on('open', () => {
      if (this.ws !== ws) return;
      this.state = 'open';
      this.lastMsg = this.now();
      this.o.log.info('upstream connected', { subs: this.active.size });
      this.o.events.state('connected');
      // re-send everything that is wanted
      if (this.active.size) this.sendBatches(1, [...this.active.values()]);
      this.pingTimer = setInterval(() => this.rawSend('ping'), this.o.cfg.timing.upstreamPingMs);
      this.pingTimer.unref?.();
      this.deadTimer = setInterval(() => {
        if (this.now() - this.lastMsg > this.o.cfg.timing.upstreamDeadMs) {
          this.o.log.warn('upstream silent — reconnecting');
          this.dropAndReconnect('no data from broker');
        }
      }, Math.max(250, Math.floor(this.o.cfg.timing.upstreamDeadMs / 5)));
      this.deadTimer.unref?.();
      this.healthyTimer = setTimeout(() => {
        this.attempt = 0;
      }, this.o.cfg.timing.reconnectHealthyMs);
      this.healthyTimer.unref?.();
    });

    ws.on('message', (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      if (this.ws !== ws) return;
      this.lastMsg = this.now();
      if (!isBinary) {
        const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
        this.onText(text);
        return;
      }
      const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      const r = parseFrameEx(buf);
      if (!r.ok) {
        this.badFrames++;
        if (this.badFrames === 1 || this.badFrames % 500 === 0) this.o.log.warn('dropped unparseable upstream frame', { reason: r.reason, total: this.badFrames, len: buf.length });
        return;
      }
      if (!isSaneFrame(r.frame, this.now())) {
        this.badFrames++;
        return;
      }
      this.framesIn++;
      this.o.events.frame(r.frame);
    });

    ws.on('unexpected-response', (_req, res) => {
      if (this.ws !== ws) return;
      const code = res.statusCode ?? 0;
      res.resume();
      this.o.log.warn('upstream upgrade rejected', { status: code });
      this.ws = null;
      ws.removeAllListeners();
      ws.on('error', () => {});
      if (code === 401 || code === 403) this.o.events.authFailed(`broker rejected the stream login (HTTP ${code})`);
      this.afterDrop(`upgrade rejected (HTTP ${code})`);
    });

    ws.on('close', (code) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.afterDrop(`closed (${code})`);
    });

    ws.on('error', (e) => {
      // 'close' follows; just record it
      if (this.ws === ws) this.o.log.warn('upstream socket error', { err: safeText(e, 160) });
    });
  }

  private onText(text: string): void {
    if (text === 'pong') return;
    const t = text.trim();
    if (t.startsWith('{')) {
      try {
        const j = JSON.parse(t) as Record<string, unknown>;
        const msg = typeof j.errorMessage === 'string' ? j.errorMessage : typeof j.message === 'string' ? j.message : '';
        const isErr = j.errorCode !== undefined || j.status === false || /error|invalid|unauthori/i.test(msg);
        if (isErr) {
          const m = safeText(msg || t, 200);
          this.o.log.warn('upstream error message', { msg: m });
          if (/token|unauthori|auth/i.test(m)) this.o.events.authFailed(m);
          else this.o.events.upstreamError(m);
        }
      } catch {
        /* not JSON — ignore */
      }
    }
  }

  private dropAndReconnect(reason: string): void {
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.removeAllListeners();
      ws.on('error', () => {});
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
    this.afterDrop(reason);
  }

  private afterDrop(reason: string): void {
    this.clearTimers();
    if (this.state === 'closed') return;
    this.state = 'reconnecting';
    this.o.events.state('reconnecting', reason);
    this.scheduleReconnect(reason);
  }

  private scheduleReconnect(reason: string): void {
    if (this.state === 'closed') return;
    if (this.reconnectTimer) return;
    const t = this.o.cfg.timing;
    const delay = backoffMs(this.attempt, t.reconnectMinMs, t.reconnectMaxMs, this.rnd);
    this.attempt++;
    if (this.state !== 'reconnecting') {
      this.state = 'reconnecting';
      this.o.events.state('reconnecting', reason);
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.state === 'closed') return;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }
}
