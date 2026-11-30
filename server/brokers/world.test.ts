import { describe, expect, it } from 'vitest';
import { fetchWorldLiveQuote, resolveWorldSync, searchCuratedWorld, searchWorld, WorldCandleBackend } from './world';

describe('world market adapter', () => {
  it('resolves curated US indices, US stocks, and World stocks/indices to Yahoo symbols', () => {
    const spx = resolveWorldSync('US:SPX');
    expect(spx?.meta.yahooSym).toBe('^GSPC');
    expect(spx?.meta.kind).toBe('index');

    const aapl = resolveWorldSync('US:AAPL');
    expect(aapl?.meta.yahooSym).toBe('AAPL');
    expect(aapl?.meta.kind).toBe('stock');

    const ftse = resolveWorldSync('WORLD:FTSE');
    expect(ftse?.meta.yahooSym).toBe('^FTSE');
    expect(ftse?.meta.market).toBe('WORLD');

    const toyota = resolveWorldSync('WORLD:7203.T');
    expect(toyota?.meta.yahooSym).toBe('7203.T');

    const dowFut = resolveWorldSync('US:YM_FUT');
    expect(dowFut?.meta.yahooSym).toBe('YM=F');
    expect(dowFut?.meta.kind).toBe('future');

    const nqFut = resolveWorldSync('US:NQ_FUT');
    expect(nqFut?.meta.yahooSym).toBe('NQ=F');

    const goldFut = resolveWorldSync('WORLD:GOLD_FUT');
    expect(goldFut?.meta.yahooSym).toBe('GC=F');

    const silverFut = resolveWorldSync('WORLD:SILVER_FUT');
    expect(silverFut?.meta.yahooSym).toBe('SI=F');

    // Dynamic fallback works for arbitrary valid US/WORLD symbols
    const pltr = resolveWorldSync('US:PLTR');
    expect(pltr?.meta.yahooSym).toBe('PLTR');
  });

  it('curated search ranks US, global, and futures queries cleanly', () => {
    const res = searchCuratedWorld('SPX', 10);
    expect(res[0]?.id).toBe('US:SPX');

    const japan = searchCuratedWorld('Nikkei', 10);
    expect(japan.some((s) => s.id === 'WORLD:N225')).toBe(true);

    const dow = searchCuratedWorld('dow fut', 10);
    expect(dow.some((s) => s.id === 'US:YM_FUT')).toBe(true);

    const nq = searchCuratedWorld('nasdaq fut', 10);
    expect(nq.some((s) => s.id === 'US:NQ_FUT')).toBe(true);

    const metals = searchCuratedWorld('silver', 10);
    expect(metals.some((s) => s.id === 'WORLD:SILVER_FUT')).toBe(true);
  });

  it('merges live Yahoo Finance search and skips Indian/FX duplicates', async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          quotes: [
            { symbol: 'PLTR', shortname: 'Palantir Technologies Inc.', quoteType: 'EQUITY', exchange: 'NYQ', exchDisp: 'NYSE' },
            { symbol: 'AIR.PA', shortname: 'Airbus SE', quoteType: 'EQUITY', exchange: 'PAR', exchDisp: 'Paris' },
            { symbol: 'RELIANCE.NS', shortname: 'Reliance Industries', quoteType: 'EQUITY', exchange: 'NSI' },
            { symbol: 'EURUSD=X', shortname: 'EUR/USD', quoteType: 'CURRENCY', exchange: 'CCY' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const res = await searchWorld(fakeFetch, 'palantir_airbus_test', 20);
    expect(res.some((r) => r.id === 'US:PLTR' && r.exchangeLabel === 'NYSE')).toBe(true);
    expect(res.some((r) => r.id === 'WORLD:AIR.PA')).toBe(true);
    expect(res.some((r) => r.id.includes('RELIANCE'))).toBe(false);
    expect(res.some((r) => r.id.includes('EURUSD'))).toBe(false);
  });

  it('fetches candles and live quotes via Yahoo Finance chart API', async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          chart: {
            result: [
              {
                meta: { regularMarketPrice: 5995.12, regularMarketTime: 1_700_000_060, chartPreviousClose: 5950.0 },
                timestamp: [1_700_000_000, 1_700_000_060],
                indicators: {
                  quote: [
                    {
                      open: [5980, 5990],
                      high: [5995, 6000],
                      low: [5975, 5988],
                      close: [5990, 5995.12],
                      volume: [12000, 15000],
                    },
                  ],
                },
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const spx = resolveWorldSync('US:SPX')!;
    const backend = new WorldCandleBackend(fakeFetch);
    const candles = await backend.fetch(spx.rec, '1m', 1_700_000_000, 1_700_000_120);
    expect(candles.rows.length).toBe(2);
    expect(candles.rows[1][4]).toBe(5995.12);

    const q = await fetchWorldLiveQuote(fakeFetch, spx.rec, new Map(), () => 1_700_000_100_000);
    expect(q.sym).toBe('US:SPX');
    expect(q.ltp).toBe(5995.12);
    expect(q.prevClose).toBe(5950.0);
  });
});
