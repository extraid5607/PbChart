import { describe, expect, it } from 'vitest';
import type { ParsedFrame } from '../angel/frames';
import { silentLogger } from '../util/log';
import { guardEvents } from './priceguard';
import type { UpstreamEvents } from './types';

const tick = (token: string, ltp: number, exchangeType = 1): ParsedFrame => ({ kind: 'tick', mode: 1, exchangeType, token, seq: 1, exchTsMs: 1, ltp });
const depth = (token: string): ParsedFrame => ({ kind: 'depth', exchangeType: 1, token, seq: 1, exchTsMs: 1, bids: [], asks: [] }) as unknown as ParsedFrame;
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function rig(verify: (ex: number, tok: string) => Promise<number | undefined>, extra: { now?: () => number; retryMs?: number } = {}) {
  const frames: ParsedFrame[] = [];
  const errors: string[] = [];
  const states: string[] = [];
  const events: UpstreamEvents = { frame: (f) => frames.push(f), state: (s) => states.push(s), authFailed: () => {}, upstreamError: (m) => errors.push(m) };
  const g = guardEvents(events, { verify, log: silentLogger, label: (_e, t) => `NSE:${t}`, ...extra });
  return { g, frames, errors, states };
}

describe('price guard', () => {
  it('holds the first tick until the broker quote agrees, then releases it and passes everything after straight through', async () => {
    let resolve!: (v: number) => void;
    const calls: string[] = [];
    const { g, frames } = rig((_e, t) => {
      calls.push(t);
      return new Promise((r) => (resolve = r));
    });
    g.frame(tick('A', 100));
    g.frame(tick('A', 101)); // while the check runs: only the newest is kept
    expect(frames).toHaveLength(0);
    resolve(100.5);
    await flush();
    expect(frames.map((f) => (f as { ltp: number }).ltp)).toEqual([101]);
    g.frame(tick('A', 102));
    expect(frames).toHaveLength(2);
    expect(calls).toEqual(['A']); // one quote per symbol
  });

  it('blocks a symbol whose stream price is off (a wrong scale factor), says so once, and keeps blocking it', async () => {
    const { g, frames, errors } = rig(async () => 2901.5);
    g.frame(tick('A', 290150)); // 100× too big
    await flush();
    g.frame(tick('A', 290151));
    g.frame(tick('A', 2901.5)); // even a later correct-looking tick: the symbol stays blocked
    await flush();
    expect(frames).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/NSE:A[\s\S]*290150 vs 2901.5[\s\S]*blocked/);
    expect(g.blocked).toBe(1);
  });

  it('judges each symbol on its own', async () => {
    const quotes: Record<string, number> = { A: 100, B: 50 };
    const { g, frames, errors } = rig(async (_e, t) => quotes[t]);
    g.frame(tick('A', 100.2));
    g.frame(tick('B', 5000)); // wrong
    await flush();
    expect(frames.map((f) => f.token)).toEqual(['A']);
    expect(errors).toHaveLength(1);
  });

  it('accepts a real move inside the tolerance and refuses one outside it', async () => {
    const a = rig(async () => 100);
    a.g.frame(tick('A', 119)); // +19%: a stock at its circuit is still believable
    await flush();
    expect(a.frames).toHaveLength(1);
    const b = rig(async () => 100);
    b.g.frame(tick('A', 130));
    await flush();
    expect(b.frames).toHaveLength(0);
  });

  it('fails open when the quote cannot be fetched, and checks again after the retry delay', async () => {
    let t = 1_000;
    let broken = true;
    const calls: number[] = [];
    const { g, frames, errors } = rig(
      async () => {
        calls.push(t);
        if (broken) throw new Error('network');
        return 100;
      },
      { now: () => t, retryMs: 5_000 },
    );
    g.frame(tick('A', 100));
    await flush();
    expect(frames).toHaveLength(1); // a quote outage must not blind a working stream
    g.frame(tick('A', 101));
    g.frame(tick('A', 102));
    expect(frames).toHaveLength(3); // inside the retry window: no new quote calls
    expect(calls).toHaveLength(1);
    broken = false;
    t += 6_000;
    g.frame(tick('A', 500)); // wrong, and the quote works again
    await flush();
    expect(calls).toHaveLength(2);
    expect(frames).toHaveLength(3);
    expect(errors).toHaveLength(1);
  });

  it('a symbol the broker has no quote for is let through, not blocked', async () => {
    const { g, frames } = rig(async () => undefined);
    g.frame(tick('A', 5));
    await flush();
    expect(frames).toHaveLength(1);
  });

  it('depth frames wait for the price check and never start one by themselves', async () => {
    const calls: string[] = [];
    const { g, frames } = rig(async (_e, t) => {
      calls.push(t);
      return 100;
    });
    g.frame(depth('A'));
    await flush();
    expect(frames).toHaveLength(0);
    g.frame(tick('A', 100));
    await flush();
    g.frame(depth('A'));
    expect(frames.map((f) => f.kind)).toEqual(['tick', 'depth']);
    expect(calls.length).toBeGreaterThanOrEqual(1);
  });

  it('forwards state, auth and error events untouched, and stops after the feed goes down', async () => {
    let finish!: () => void;
    const { g, frames, states } = rig(() => new Promise((r) => (finish = () => r(100))));
    g.frame(tick('A', 100));
    g.state('connected');
    g.state('down');
    finish();
    await flush();
    expect(states).toEqual(['connected', 'down']);
    expect(frames).toHaveLength(0); // the feed was closed while the check was running: nothing is emitted afterwards
  });
});
