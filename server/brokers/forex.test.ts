import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../config';
import { createHub, type RunningHub } from '../index';
import { silentLogger } from '../util/log';
import { parseSwissquoteBbo, resolveForex, searchForex, toYahooForexSymbol } from './forex';

describe('forex provider', () => {
  const dirs: string[] = [];
  const hubs: RunningHub[] = [];

  afterEach(async () => {
    while (hubs.length) await hubs.pop()!.close();
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('resolves and searches Forex and Metal pairs', () => {
    expect(resolveForex('FX:EURUSD')?.id).toBe('FX:EURUSD');
    expect(resolveForex('FX:XAUUSD')?.id).toBe('FX:XAUUSD');
    expect(resolveForex('FX:EURCAD')?.id).toBe('FX:EURCAD');
    expect(resolveForex('FX:BAD')).toBeUndefined();
    expect(searchForex('EUR', 10).map((s) => s.id)).toContain('FX:EURUSD');
    expect(toYahooForexSymbol('EURUSD')).toBe('EURUSD=X');
    expect(toYahooForexSymbol('XAUUSD')).toBe('GC=F');
  });

  it('parses Swissquote BBO mid-price from elite spread profile', () => {
    const q = parseSwissquoteBbo([
      {
        ts: 1795816800084,
        spreadProfilePrices: [
          { spreadProfile: 'premium', bid: 1.09316, ask: 1.09335 },
          { spreadProfile: 'elite', bid: 1.09322, ask: 1.09328 },
        ],
      },
    ]);
    expect(q).toEqual({ ltp: 1.09325, ts: 1795816800084 });
  });

  it('Hub serves /api/fx/search, /api/fx/candles, and /api/fx/quotes', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'zt-fx-'));
    dirs.push(dir);
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('forex-data-feed.swissquote.com')) {
        return new Response(
          JSON.stringify([
            {
              ts: 1795816800084,
              spreadProfilePrices: [{ spreadProfile: 'elite', bid: 1.0932, ask: 1.0933 }],
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('query1.finance.yahoo.com')) {
        return new Response(
          JSON.stringify({
            chart: {
              result: [
                {
                  meta: { regularMarketPrice: 92.99, chartPreviousClose: 1.0975 },
                  timestamp: [1700000100, 1700000400],
                  indicators: { quote: [{ open: [1.09, 1.092], high: [1.095, 1.096], low: [1.089, 1.091], close: [1.092, 1.09325], volume: [0, 0] }] },
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const cfg = loadConfig({
      PORT: '0',
      HOST: '127.0.0.1',
      DATA_DIR: dir,
      DIST_DIR: path.join(dir, 'x'),
      INSTRUMENT_MASTER_FILE: path.join(dir, 'missing.json'),
    } as NodeJS.ProcessEnv);
    const run = createHub(cfg, { log: silentLogger, fetchImpl: fetchMock });
    hubs.push(run);
    const port = await run.listen();

    const sRes = await fetch(`http://127.0.0.1:${port}/api/fx/search?q=EUR`);
    expect(sRes.status).toBe(200);
    expect(((await sRes.json()) as Array<{ id: string }>).map((x) => x.id)).toContain('FX:EURUSD');

    const cRes = await fetch(`http://127.0.0.1:${port}/api/fx/candles?sym=FX:EURUSD&interval=5m&from=1700000000&to=1700001000`);
    expect(cRes.status).toBe(200);
    expect(((await cRes.json()) as { candles: unknown[] }).candles.length).toBe(2);

    const qRes = await fetch(`http://127.0.0.1:${port}/api/fx/quotes?syms=FX:EURUSD,FX:USDINR`);
    expect(qRes.status).toBe(200);
    const qJson = (await qRes.json()) as { quotes: Array<{ sym: string; ltp: number; source: string }> };
    expect(qJson.quotes.find((q) => q.sym === 'FX:EURUSD')).toMatchObject({ ltp: 1.09325, source: 'swissquote' });
    expect(qJson.quotes.find((q) => q.sym === 'FX:USDINR')).toMatchObject({ ltp: 92.99, source: 'yahoo' });
  });
});
