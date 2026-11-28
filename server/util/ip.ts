// Client-IP resolution and per-IP rate limiting (fixed windows). No dependencies.

import type { IncomingMessage } from 'node:http';

export type TrustProxy = number; // number of reverse proxies in front of the hub (0 = none)

/** Normalise an address for keying limiters: strip ::ffff: (IPv4-mapped), group IPv6 by /64. */
export function normalizeIp(raw: string | undefined): string {
  if (!raw) return 'unknown';
  let ip = raw.trim();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!ip.includes(':')) return ip.slice(0, 45);
  // IPv6: expand "::" and keep the first four hextets (/64)
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail ? tail.split(':') : [];
  const missing = ip.includes('::') ? 8 - h.length - t.length : 0;
  if (missing < 0) return ip.slice(0, 45);
  const full = [...h, ...Array(Math.max(0, missing)).fill('0'), ...t].map((x) => (x || '0').toLowerCase().replace(/^0+(?=.)/, ''));
  if (full.length !== 8) return ip.slice(0, 45);
  return full.slice(0, 4).join(':') + '::/64';
}

/**
 * Real client address. With `trustHops` = N reverse proxies in front, the client is the N-th address from the right of
 * [...X-Forwarded-For, socketAddress] (same semantics as Express's numeric `trust proxy`). With 0, headers are ignored
 * (they are trivially spoofable when the hub is directly exposed).
 */
export function clientIp(req: Pick<IncomingMessage, 'headers' | 'socket'>, trustHops: TrustProxy): string {
  const peer = req.socket?.remoteAddress ?? '';
  if (trustHops <= 0) return normalizeIp(peer);
  const xffRaw = req.headers['x-forwarded-for'];
  const xff = (Array.isArray(xffRaw) ? xffRaw.join(',') : xffRaw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const chain = [...xff, peer];
  const idx = Math.max(0, chain.length - 1 - trustHops);
  return normalizeIp(chain[idx]);
}

/** Fixed-window counter per key. `hit()` returns false once the key exceeded `max` within the window. */
export class WindowLimiter {
  private readonly m = new Map<string, { n: number; reset: number }>();
  private lastSweep = 0;
  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  hit(key: string): boolean {
    const t = this.now();
    if (t - this.lastSweep > this.windowMs) this.sweep(t);
    const e = this.m.get(key);
    if (!e || e.reset <= t) {
      this.m.set(key, { n: 1, reset: t + this.windowMs });
      return this.max >= 1;
    }
    e.n++;
    return e.n <= this.max;
  }

  /** current count of `key` in its window without counting a new hit */
  peek(key: string): number {
    const e = this.m.get(key);
    return e && e.reset > this.now() ? e.n : 0;
  }

  /** seconds until the window of `key` resets (for Retry-After) */
  retryAfterSec(key: string): number {
    const e = this.m.get(key);
    return e ? Math.max(1, Math.ceil((e.reset - this.now()) / 1000)) : 1;
  }

  private sweep(t: number): void {
    this.lastSweep = t;
    for (const [k, v] of this.m) if (v.reset <= t) this.m.delete(k);
  }

  get size(): number {
    return this.m.size;
  }
}

/** Concurrent-connection counter per key. */
export class ConcurrencyLimiter {
  private readonly m = new Map<string, number>();
  constructor(private readonly max: number) {}
  acquire(key: string): boolean {
    const n = this.m.get(key) ?? 0;
    if (n >= this.max) return false;
    this.m.set(key, n + 1);
    return true;
  }
  release(key: string): void {
    const n = this.m.get(key) ?? 0;
    if (n <= 1) this.m.delete(key);
    else this.m.set(key, n - 1);
  }
  count(key: string): number {
    return this.m.get(key) ?? 0;
  }
}
