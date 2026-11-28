import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../config';
import { createHub, type RunningHub } from '../index';
import { fakeGroww, GROWW_MOCK } from '../mock/growwMock';
import { totp } from '../totp';
import { silentLogger } from '../util/log';
import { FreeSymbolMaster, parseYahooChart, toYahooSymbol, YahooCandleBackend } from './yahoo';
import type { SymbolMaster } from './types';

describe('yahoo free tier', () => {
  const dirs: string[] = [];
  const hubs: RunningHub[] = [];

  afterEach(async () => {
    while (hubs.length) await hubs.pop()!.close();
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('maps NSE/BSE stocks and indices to Yahoo symbols and rejects NFO/MCX', () => {
    expect(toYahooSymbol({ id: 'NSE:NIFTY', exchange: 'NSE', kind: 'index', ticker: 'NIFTY' })).toBe('^NSEI');
    expect(toYahooSymbol({ id: 'NSE:BANKNIFTY', exchange: 'NSE', kind: 'index', ticker: 'BANKNIFTY' })).toBe('^NSEBANK');
    expect(toYahooSymbol({ id: 'BSE:SENSEX', exchange: 'BSE', kind: 'index', ticker: 'SENSEX' })).toBe('^BSESN');
    expect(toYahooSymbol({ id: 'NSE:RELIANCE', exchange: 'NSE', kind: 'stock', ticker: 'RELIANCE' })).toBe('RELIANCE.NS');
    expect(toYahooSymbol({ id: 'BSE:TCS', exchange: 'BSE', kind: 'stock', ticker: 'TCS' })).toBe('TCS.BO');
    expect(toYahooSymbol({ id: 'NFO:NIFTY26NOVFUT', exchange: 'NFO', kind: 'future', ticker: 'NIFTY26NOVFUT' })).toBeNull();
    expect(toYahooSymbol({ id: 'MCX:GOLD', exchange: 'MCX', kind: 'future', ticker: 'GOLD' })).toBeNull();
  });

  it('parses Yahoo chart JSON and drops null/invalid bars', () => {
    const parsed = parseYahooChart({
      chart: {
        result: [
          {
            meta: { regularMarketPrice: 25607.2, regularMarketTime: 1795773697 },
            timestamp: [1795146300, 1795405500, 1795578300],
            indicators: {
              quote: [
                {
                  open: [25500, null, 25600],
                  high: [25650, 25700, 25680],
                  low: [25480, 25500, 25550],
                  close: [25610, 25620, 25607.2],
                  volume: [1000, 2000, null],
                },
              ],
            },
          },
        ],
      },
    });
    expect(parsed.ltp).toBe(25607.2);
    expect(parsed.dropped).toBe(1);
    expect(parsed.rows).toEqual([
      [1795146300, 25500, 25650, 25480, 25610, 1000],
      [1795578300, 25600, 25680, 25550, 25607.2, 0],
    ]);
  });

  it('FreeSymbolMaster resolves fallback and dynamic NSE/BSE symbols', () => {
    const emptyBase: SymbolMaster = { resolve: () => undefined, search: () => [] };
    const m = new FreeSymbolMaster(emptyBase);
    expect(m.resolve('NSE:NIFTY')?.id).toBe('NSE:NIFTY');
    expect(m.resolve('NSE:RELIANCE')?.id).toBe('NSE:RELIANCE');
    expect(m.resolve('NSE:ZOMATO')?.id).toBe('NSE:ZOMATO');
    expect(m.resolve('NFO:NIFTYFUT')).toBeUndefined();
    expect(m.search('NIFTY', 5).map((s) => s.id)).toContain('NSE:NIFTY');
  });

  it('YahooCandleBackend fetches and parses candles', async () => {
    let seenUrl = '';
    const fetchMock: typeof fetch = async (input) => {
      seenUrl = String(input);
      return new Response(
        JSON.stringify({
          chart: {
            result: [
              {
                meta: { regularMarketPrice: 1400 },
                timestamp: [1700000000, 1700000300],
                indicators: { quote: [{ open: [1390, 1395], high: [1405, 1410], low: [1388, 1392], close: [1395, 1400], volume: [10, 20] }] },
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const backend = new YahooCandleBackend(fetchMock);
    const m = new FreeSymbolMaster({ resolve: () => undefined, search: () => [] });
    const rec = m.resolve('NSE:RELIANCE')!;
    const res = await backend.fetch(rec, '5m', 1700000000, 1700001000);
    expect(seenUrl).toContain('RELIANCE.NS');
    expect(seenUrl).toContain('interval=5m');
    expect(res.rows.length).toBe(2);
  });

  it('Hub serves free tier when no broker is connected, and switches to personal broker on connect', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'zt-yahoo-'));
    dirs.push(dir);
    const { fetchImpl: growwFetch } = fakeGroww();
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('query1.finance.yahoo.com')) {
        return new Response(
          JSON.stringify({
            chart: {
              result: [
                {
                  meta: { regularMarketPrice: 25607.2 },
                  timestamp: [1700000100, 1700000400],
                  indicators: { quote: [{ open: [25500, 25550], high: [25620, 25650], low: [25490, 25540], close: [25550, 25607.2], volume: [100, 200] }] },
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return growwFetch(input, init);
    };

    const cfg = loadConfig({
      PORT: '0',
      HOST: '127.0.0.1',
      DATA_DIR: dir,
      DIST_DIR: path.join(dir, 'x'),
      INSTRUMENT_MASTER_FILE: path.join(dir, 'missing.json'),
      FREE_INDIA_FEED: '1',
      GROWW_API_BASE: 'http://groww.test',
      GROWW_INSTRUMENTS_URL: 'http://groww.test/instrument.csv',
    } as NodeJS.ProcessEnv);
    const run = createHub(cfg, { log: silentLogger, fetchImpl: fetchMock });
    hubs.push(run);
    const port = await run.listen();

    // 1. Before connecting broker: freeTier is active
    const sessRes = await fetch(`http://127.0.0.1:${port}/api/in/session`);
    expect(sessRes.status).toBe(200);
    const sess = (await sessRes.json()) as { feed: string; freeTier?: boolean; personalLogin?: boolean };
    expect(sess).toMatchObject({ feed: 'ready', freeTier: true, personalLogin: true });

    const cRes = await fetch(`http://127.0.0.1:${port}/api/in/candles?sym=NSE:NIFTY&interval=5m&from=1700000000&to=1700001000`);
    expect(cRes.status).toBe(200);
    const cJson = (await cRes.json()) as { candles: unknown[] };
    expect(cJson.candles.length).toBe(2);

    const qRes = await fetch(`http://127.0.0.1:${port}/api/in/quote?sym=NSE:NIFTY`);
    expect(qRes.status).toBe(200);
    expect((await qRes.json()) as { ltp: number }).toMatchObject({ ltp: 25607.2 });

    // 2. Connect personal broker: switches off freeTier to connected broker
    const connRes = await fetch(`http://127.0.0.1:${port}/api/in/connect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ broker: 'groww', fields: { apiKey: GROWW_MOCK.apiKey, totp: totp(GROWW_MOCK.totpSecret) } }),
    });
    expect(connRes.status).toBe(200);
    const cookie = connRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(cookie).toContain('zt_ps=');

    const sess2 = (await (await fetch(`http://127.0.0.1:${port}/api/in/session`, { headers: { cookie } })).json()) as {
      feed: string;
      freeTier?: boolean;
      connected?: { broker: string };
    };
    expect(sess2.feed).toBe('ready');
    expect(sess2.freeTier).toBeUndefined();
    expect(sess2.connected?.broker).toBe('groww');

    // 3. Disconnect: falls back to freeTier again
    await fetch(`http://127.0.0.1:${port}/api/in/disconnect`, { method: 'POST', headers: { cookie } });
    const sess3 = (await (await fetch(`http://127.0.0.1:${port}/api/in/session`, { headers: { cookie } })).json()) as {
      feed: string;
      freeTier?: boolean;
    };
    expect(sess3.feed).toBe('ready');
    expect(sess3.freeTier).toBe(true);
  });
});
