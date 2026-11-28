// Small reconnecting WebSocket wrapper: exponential backoff with jitter, URL rotation,
// optional heartbeat and a silence watchdog. Used by the Binance and hub providers.

export interface WsLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}
export type WsCtor = new (url: string) => WsLike;
export type SocketState = 'connecting' | 'open' | 'closed';

export interface SocketOptions {
  /** candidate URLs; rotated after repeated failures */
  urls: () => string[];
  WebSocketImpl?: WsCtor;
  onOpen?: () => void;
  onMessage: (data: string) => void;
  onState?: (s: SocketState) => void;
  /** close + reconnect when nothing arrives for this long while `watchdogActive()` is true (0 = off) */
  staleMs?: number;
  watchdogActive?: () => boolean;
  /** called every `pingMs` while open; return a string to send or null */
  pingMs?: number;
  pingMessage?: () => string | null;
}

const OPEN = 1;

export class ReconnectingSocket {
  private ws: WsLike | null = null;
  private attempt = 0;
  private urlIdx = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private tick: ReturnType<typeof setInterval> | null = null;
  private lastPing = 0;
  private closedByUser = true;
  state: SocketState = 'closed';
  lastMessageAt = 0;

  constructor(private readonly o: SocketOptions) {}

  start(): void {
    if (!this.closedByUser && (this.ws || this.reconnectTimer)) return;
    this.closedByUser = false;
    this.connect();
  }

  get isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === OPEN;
  }

  send(data: string): boolean {
    if (!this.ws || this.ws.readyState !== OPEN) return false;
    try {
      this.ws.send(data);
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    this.closedByUser = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopTick();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close(1000);
      } catch {
        /* ignore */
      }
    }
    this.setState('closed');
  }

  /** drop the current connection and reconnect right away (used by the watchdog and tests) */
  forceReconnect(): void {
    const ws = this.ws;
    if (ws) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    } else if (!this.closedByUser) this.connect();
  }

  private setState(s: SocketState): void {
    if (this.state === s) return;
    this.state = s;
    this.o.onState?.(s);
  }

  private connect(): void {
    if (this.closedByUser) return;
    const urls = this.o.urls();
    if (urls.length === 0) return;
    const Ctor = this.o.WebSocketImpl ?? (globalThis as unknown as { WebSocket: WsCtor }).WebSocket;
    if (!Ctor) return;
    this.setState('connecting');
    let ws: WsLike;
    try {
      ws = new Ctor(urls[this.urlIdx % urls.length]);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.lastMessageAt = Date.now();
      this.setState('open');
      this.startTick();
      this.o.onOpen?.();
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.lastMessageAt = Date.now();
      this.attempt = 0;
      if (typeof ev.data === 'string') this.o.onMessage(ev.data);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopTick();
      this.setState('closed');
      if (!this.closedByUser) this.scheduleReconnect();
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    };
  }

  private scheduleReconnect(): void {
    if (this.closedByUser || this.reconnectTimer) return;
    if (this.attempt >= 2) this.urlIdx++;
    const base = Math.min(15000, 400 * 2 ** this.attempt);
    const delay = base * (0.7 + Math.random() * 0.6);
    this.attempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private startTick(): void {
    this.stopTick();
    this.lastPing = Date.now();
    this.tick = setInterval(() => {
      const now = Date.now();
      const stale = this.o.staleMs ?? 0;
      if (stale > 0 && (this.o.watchdogActive?.() ?? true) && now - this.lastMessageAt > stale) {
        this.forceReconnect();
        return;
      }
      const pingMs = this.o.pingMs ?? 0;
      if (pingMs > 0 && now - this.lastPing >= pingMs) {
        this.lastPing = now;
        const m = this.o.pingMessage?.();
        if (m) this.send(m);
      }
    }, 1000);
  }

  private stopTick(): void {
    if (this.tick) clearInterval(this.tick);
    this.tick = null;
  }
}
