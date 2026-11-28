// CandleService: chunking over Angel's per-call day limits, rate limiting, retries with backoff, merge/dedupe, hub-side
// aggregation (2h/4h/1w) and a small TTL cache. Output is always ascending, de-duplicated and exact: a failed chunk yields
// `partial: true` instead of a guess.

import type { CandleRow, CandlesResponse } from '../../shared/protocol';
import type { HubConfig } from '../config';
import { type TokenBucket, backoffMs, sleep } from '../util/bucket';
import { TtlLru } from '../util/lru';
import type { Logger } from '../util/log';
import { DAY_SEC, istMidnight } from '../util/time';
import { aggregateIntraday, aggregateWeekly, clipRange, mergeCandles, weekStart } from './aggregate';
import type { InstrumentRecord } from './instruments';
import type { ClientInterval } from './limits';
import { planFor } from '../brokers/plan';
import type { CandleBackend } from '../brokers/types';
import { AngelError, type AngelRest, type AngelTokens } from './rest';

export interface TokenSource {
  /** per-account pacing for REST calls (Angel enforces its rate limits per account) */
  readonly bucket: TokenBucket;
  get(): Promise<AngelTokens>;
  /** the broker rejected the tokens: refresh them (once) */
  invalidate(reason: string): void;
}

/** Angel One as a candle backend: the shared account tokens + Angel's REST client + the (unverified) per-interval day limits. */
export class AngelCandleBackend implements CandleBackend {
  readonly key = 'angel';
  readonly native = ['1m', '3m', '5m', '15m', '30m', '1h', '1d'] as const;
  constructor(
    private readonly cfg: HubConfig,
    private readonly rest: AngelRest,
    private readonly tokens: TokenSource,
  ) {}
  maxDays(base: string): number {
    return this.cfg.maxDays[base] ?? 30;
  }
  pace(): Promise<void> {
    return this.tokens.bucket.take();
  }
  async fetch(rec: InstrumentRecord, base: string, from: number, to: number): Promise<{ rows: CandleRow[]; dropped: number }> {
    const t = await this.tokens.get();
    return this.rest.candles(t, rec, base, from, to);
  }
  authFailed(reason: string): void {
    this.tokens.invalidate(reason);
  }
}

export class CandleService {
  private readonly cache: TtlLru<CandlesResponse>;
  private readonly inflight = new Map<string, Promise<CandlesResponse>>();

  constructor(
    private readonly cfg: HubConfig,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {
    this.cache = new TtlLru<CandlesResponse>(200, now);
  }

  async get(backend: CandleBackend, rec: InstrumentRecord, interval: ClientInterval, from: number, to: number): Promise<CandlesResponse> {
    const nowSec = Math.floor(this.now() / 1000);
    to = Math.min(to, nowSec);
    if (!(from < to)) return { sym: rec.id, interval, candles: [] };
    const plan = planFor(backend.native, interval);
    const key = `${backend.key}|${rec.id}|${interval}|${from}|${Math.floor(to / 10)}`;
    const hit = this.cache.get(key);
    if (hit) return hit;
    const pending = this.inflight.get(key);
    if (pending) return pending;

    const run = (async () => {
      // aggregation needs whole source buckets: widen the fetch window to the enclosing day / week
      let f = from;
      if (plan.aggregate?.kind === 'intraday') f = istMidnight(from);
      else if (plan.aggregate?.kind === 'weekly') f = weekStart(from);
      const { rows, partial } = await this.fetchNative(backend, rec, plan.base, f, to);
      let out: CandleRow[] = rows;
      if (plan.aggregate?.kind === 'intraday') out = aggregateIntraday(rows, plan.aggregate.bucketSec);
      else if (plan.aggregate?.kind === 'weekly') out = aggregateWeekly(rows);
      out = clipRange(out, from, to);
      const res: CandlesResponse = { sym: rec.id, interval, candles: out, ...(partial ? { partial: true } : {}) };
      const live = to >= nowSec - plan.barSec * 2;
      // never cache a partial answer for long: the next request should retry the failed chunks
      this.cache.set(key, res, partial ? 5_000 : live ? this.cfg.timing.candleLiveTtlMs : this.cfg.timing.candleHistTtlMs);
      return res;
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, run);
    return run;
  }

  private async fetchNative(backend: CandleBackend, rec: InstrumentRecord, base: string, from: number, to: number): Promise<{ rows: CandleRow[]; partial: boolean }> {
    const maxDays = backend.maxDays(base);
    const span = Math.max(DAY_SEC, maxDays * DAY_SEC - DAY_SEC); // one day of safety margin below the (unverified) limit
    const chunks: [number, number][] = [];
    for (let end = to; end > from; end -= span) chunks.push([Math.max(from, end - span), end]); // newest first
    const t0 = this.now();
    const parts: CandleRow[][] = [];
    let partial = false;
    let n = 0;
    let fails = 0;
    for (const [a, b] of chunks) {
      if (n >= this.cfg.timing.maxCandleChunks || this.now() - t0 > this.cfg.timing.candleBudgetMs) {
        partial = true;
        break;
      }
      n++;
      const rows = await this.fetchChunk(backend, rec, base, a, b);
      if (rows === null) {
        partial = true;
        if (++fails >= 2) break; // the broker is not answering: stop instead of burning the rate budget
      } else {
        fails = 0;
        parts.push(rows);
      }
    }
    return { rows: mergeCandles(parts), partial };
  }

  private async fetchChunk(backend: CandleBackend, rec: InstrumentRecord, base: string, a: number, b: number): Promise<CandleRow[] | null> {
    const tm = this.cfg.timing;
    let authRetried = false;
    for (let attempt = 0; attempt <= tm.candleRetries; attempt++) {
      try {
        await backend.pace();
        const { rows, dropped } = await backend.fetch(rec, base, a, b);
        if (dropped > 0) this.log.warn('dropped malformed candle rows', { sym: rec.id, dropped });
        return rows;
      } catch (e) {
        const err = e instanceof AngelError ? e : new AngelError(String(e), 'network');
        if (err.kind === 'auth' && !authRetried) {
          authRetried = true;
          backend.authFailed('candles auth failure');
          await sleep(200);
          continue;
        }
        if (err.retryable && attempt < tm.candleRetries) {
          await sleep(backoffMs(attempt, tm.candleRetryBaseMs, 15_000));
          continue;
        }
        this.log.warn('candle chunk failed', { sym: rec.id, kind: err.kind, code: err.errorCode });
        return null;
      }
    }
    return null;
  }
}
