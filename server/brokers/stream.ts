// Shared skeleton for a broker's live stream: connection state, heartbeat, silence detection, reconnect with backoff, and
// re-sending every wanted subscription after each reconnect. A broker supplies only the parts that differ:
//   createSocket()  – log in for the stream and return a (not yet open) WebSocket,
//   onOpen()        – first messages after the socket opens (handshake, then all subscriptions),
//   onData()        – decode one incoming message and call emit(frame),
//   onChange()      – send the subscription changes.
// Frames that do not decode are dropped and counted, never forwarded (a wrong decode must never become a plausible price).

import type { WebSocket } from 'ws';
import type { HubConfig } from '../config';
import { backoffMs } from '../util/bucket';
import { safeText, type Logger } from '../util/log';
import { isSaneFrame, type ParsedFrame } from '../angel/frames';
import { BrokerError } from './errors';
import type { UpSub, UpstreamEvents, UpstreamLike, UpstreamState } from './types';

export interface StreamOptions {
  cfg: HubConfig;
  log: Logger;
  events: UpstreamEvents;
  now?: () => number;
  rnd?: () => number;
}

export const subKey = (s: UpSub): string => `${s.mode}|${s.exchangeType}|${s.token}`;

export abstract class LiveStream implements UpstreamLike {
  protected ws: WebSocket | null = null;
  protected state: UpstreamState = 'idle';
  /** every (mode, exchangeType, token) the feed wants */
  protected readonly active = new Map<string, UpSub>();
  badFrames = 0;
  framesIn = 0;
  protected readonly now: () => number;
  private readonly rnd: () => number;
  private pingTimer: NodeJS.Timeout | null = null;
  private deadTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private healthyTimer: NodeJS.Timeout | null = null;
  private attempt = 0;
  private lastMsg = 0;
  private connectSeq = 0;

  constructor(protected readonly o: StreamOptions) {
    this.now = o.now ?? Date.now;
    this.rnd = o.rnd ?? Math.random;
  }

  // ---- what a broker implements
  protected abstract createSocket(): Promise<WebSocket>;
  protected abstract onOpen(): void;
  protected abstract onData(data: Buffer, isBinary: boolean): void;
  /** `added`/`gone` are already applied to `this.active`; send to the broker only if `open` */
  protected abstract onChange(added: UpSub[], gone: UpSub[], open: boolean): void;

  get status(): UpstreamState {
    return this.state;
  }
  get subCount(): number {
    return this.active.size;
  }

  start(): void {
    if (this.state !== 'idle' && this.state !== 'closed') return;
    this.state = 'connecting';
    void this.connect();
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
    if (fresh.length) this.onChange(fresh, [], this.state === 'open');
  }

  unsubscribe(subs: UpSub[]): void {
    const gone: UpSub[] = [];
    for (const s of subs) if (this.active.delete(subKey(s))) gone.push(s);
    if (gone.length) this.onChange([], gone, this.state === 'open');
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

  // ---- helpers for subclasses
  protected send(data: string | Buffer): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return;
    try {
      ws.send(data);
    } catch (e) {
      this.o.log.warn('upstream send failed', { err: safeText(e) });
    }
  }

  /** hand one decoded frame to the feed (after the sanity check every stream shares) */
  protected emit(f: ParsedFrame): void {
    if (!isSaneFrame(f, this.now())) {
      this.badFrames++;
      return;
    }
    this.framesIn++;
    this.o.events.frame(f);
  }

  protected bad(reason: string, len: number): void {
    this.badFrames++;
    if (this.badFrames === 1 || this.badFrames % 500 === 0) this.o.log.warn('dropped unparseable upstream frame', { reason, total: this.badFrames, len });
  }

  // ---- connection life cycle
  private clearTimers(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.deadTimer) clearInterval(this.deadTimer);
    if (this.healthyTimer) clearTimeout(this.healthyTimer);
    this.pingTimer = this.deadTimer = this.healthyTimer = null;
  }

  private async connect(): Promise<void> {
    const seq = ++this.connectSeq;
    let ws: WebSocket;
    try {
      ws = await this.createSocket();
    } catch (e) {
      if (this.state === 'closed' || seq !== this.connectSeq) return;
      if (e instanceof BrokerError && e.kind === 'auth') {
        this.o.events.authFailed(safeText(e.message, 160));
      } else {
        this.o.log.warn('upstream: could not start the stream', { err: safeText(e, 120) });
      }
      this.scheduleReconnect('could not start the stream');
      return;
    }
    if (this.state === 'closed' || seq !== this.connectSeq) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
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
      this.onOpen();
      this.pingTimer = setInterval(() => {
        try {
          ws.ping();
        } catch {
          /* the dead-link timer handles a broken socket */
        }
      }, this.o.cfg.timing.upstreamPingMs);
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
    ws.on('pong', () => {
      if (this.ws === ws) this.lastMsg = this.now();
    });
    ws.on('message', (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      if (this.ws !== ws) return;
      this.lastMsg = this.now();
      const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      try {
        this.onData(buf, isBinary);
      } catch (e) {
        this.bad(`decoder crashed: ${safeText(e, 80)}`, buf.length);
      }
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
      if (this.ws === ws) this.o.log.warn('upstream socket error', { err: safeText(e, 160) });
    });
  }

  protected dropAndReconnect(reason: string): void {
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
