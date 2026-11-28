// Async token bucket used to pace upstream REST calls (Angel One rate limits are strict and enforced per account).

export class TokenBucket {
  private tokens: number;
  private last: number;
  private queue: Array<() => void> = [];
  private timer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(
    private readonly ratePerSec: number,
    private readonly burst: number,
    private readonly now: () => number = Date.now,
  ) {
    if (!(ratePerSec > 0) || !(burst >= 1)) throw new Error('bad token bucket params');
    this.tokens = burst;
    this.last = now();
  }

  private refill(): void {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((t - this.last) / 1000) * this.ratePerSec);
    this.last = t;
  }

  /** Resolves when a token is available (FIFO). Rejects if the bucket was closed. */
  take(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('bucket closed'));
    this.refill();
    if (this.queue.length === 0 && this.tokens >= 1) {
      this.tokens -= 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      this.queue.push(() => (this.closed ? reject(new Error('bucket closed')) : resolve()));
      this.schedule();
    });
  }

  private schedule(): void {
    if (this.timer || this.queue.length === 0) return;
    this.refill();
    const need = Math.max(0, 1 - this.tokens);
    const wait = Math.max(1, Math.ceil((need / this.ratePerSec) * 1000));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.refill();
      while (this.queue.length > 0 && this.tokens >= 1) {
        this.tokens -= 1;
        this.queue.shift()!();
      }
      this.schedule();
    }, wait);
    this.timer.unref?.();
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const q of this.queue.splice(0)) q();
  }

  get pending(): number {
    return this.queue.length;
  }
}

/** Exponential backoff delay with full jitter on the upper half: base * 2^attempt, capped, +-25 % jitter. */
export function backoffMs(attempt: number, baseMs: number, maxMs: number, rnd: () => number = Math.random): number {
  const raw = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
  return Math.round(raw * (0.75 + rnd() * 0.5));
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
