import { createHash } from 'node:crypto';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config';
import { HttpError } from '../hub';
import { createHub, type RunningHub } from '../index';
import { silentLogger } from '../util/log';
import { InstrumentMaster } from '../angel/instruments';
import { parseUdiffBhavCopy, unzipFirstEntry } from './bhavcopy';
import { buildOpenInterestSnapshot, computeMaxPain, sortUpcomingExpiries } from './oi';
import { angelBroker } from './angel';
import { growwBroker } from './groww';
import { kotakBroker, parseKotakFoCsv } from './kotak';
import { ListMaster } from './symbols';
import { MasterCache, type ConnectContext } from './types';
import { upstoxBroker } from './upstox';

const NOW_MS = Date.UTC(2026, 10, 26, 6, 0, 0); // 2026-11-26 11:30 IST

describe('OI helpers', () => {
  it('filters past expiries, deduplicates and sorts ascending', () => {
    expect(sortUpcomingExpiries(['2026-12-03', '2026-11-20', '2026-11-26', '2026-12-03', '2026-11-28'], NOW_MS)).toEqual([
      '2026-11-26',
      '2026-11-28',
      '2026-12-03',
    ]);
  });

  it('builds totals, PCR, and Max Pain accurately', () => {
    const snap = buildOpenInterestSnapshot({
      sym: 'NSE:NIFTY',
      broker: 'upstox',
      expiry: '2026-12-03',
      expiries: ['2026-12-03', '2026-12-10'],
      spot: 24520,
      strikes: [
        { strike: 24400, ceOi: 1000, ceOiChg: 100, ceLtp: 180, ceVol: 5000, peOi: 6000, peOiChg: 1500, peLtp: 65, peVol: 9000 },
        { strike: 24500, ceOi: 4000, ceOiChg: 800, ceLtp: 110, ceVol: 8000, peOi: 5000, peOiChg: 900, peLtp: 95, peVol: 8500 },
        { strike: 24600, ceOi: 8000, ceOiChg: 2100, ceLtp: 55, ceVol: 12000, peOi: 2000, peOiChg: -200, peLtp: 155, peVol: 4000 },
      ],
      updatedAt: NOW_MS,
    });
    expect(snap.totalCeOi).toBe(13000);
    expect(snap.totalPeOi).toBe(13000);
    expect(snap.totalCeOiChg).toBe(3000);
    expect(snap.totalPeOiChg).toBe(2200);
    expect(snap.pcr).toBe(1);
    expect(snap.maxPain).toBe(computeMaxPain(snap.strikes));
    expect(snap.maxPain).toBe(24500);
  });

  it('extracts and parses UDiFF F&O BhavCopy CSV for previous session OI', () => {
    const csv = [
      'TradDt,BizDt,Sgmt,Src,FinInstrmTp,FinInstrmId,ISIN,TckrSymb,SctySrs,XpryDt,FininstrmActlXpryDt,StrkPric,OptnTp,FinInstrmNm,OpnPric,HghPric,LwPric,ClsPric,LastPric,PrvsClsgPric,UndrlygPric,SttlmPric,OpnIntrst,ChngInOpnIntrst',
      '2026-11-27,2026-11-27,FO,NSE,IDO,1,,NIFTY,,2026-12-01,2026-12-01,25950.00,PE,NIFTY01DEC25950PE,10,12,8,9,9,10,25900,9,630825,-725335',
      '2026-11-27,2026-11-27,FO,NSE,IDO,2,,NIFTY,,2026-12-01,2026-12-01,25950.00,CE,NIFTY01DEC25950CE,20,24,18,22,22,20,25900,22,5144815,2132910',
    ].join('\n');

    const comp = deflateRawSync(Buffer.from(csv, 'utf8'));
    const hdr = Buffer.alloc(30);
    hdr.writeUInt32LE(0x04034b50, 0);
    hdr.writeUInt16LE(8, 8);
    hdr.writeUInt32LE(comp.length, 18);
    const unzipped = unzipFirstEntry(Buffer.concat([hdr, comp]));
    const parsed = parseUdiffBhavCopy(unzipped, 'NSE');
    expect(parsed.get('NSE:NIFTY|2026-12-01|25950|PE')).toBe(630825);
    expect(parsed.get('NSE:NIFTY|2026-12-01|25950|CE')).toBe(5144815);
  });
});

describe('Upstox openInterest', () => {
  const TOKEN = 'UPSTOX-OI-TOKEN-0123456789ABCDEF';
  const ROWS = [
    { segment: 'NSE_INDEX', name: 'Nifty 50', instrument_type: 'INDEX', instrument_key: 'NSE_INDEX|Nifty 50', trading_symbol: 'NIFTY 50' },
  ];

  it('fetches expiries and full strike chain with OI and OI Change', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/instruments/exchange/NSE.json.gz')) return new Response(gzipSync(Buffer.from(JSON.stringify(ROWS))));
      if (url.includes('/instruments/exchange/BSE.json.gz')) return new Response(gzipSync(Buffer.from(JSON.stringify([]))));
      if (url.includes('/v3/market-quote/ltp')) return Response.json({ status: 'success', data: { 'NSE_INDEX:Nifty 50': { last_price: 24510 } } });
      if (url.includes('/v2/option/contract')) {
        return Response.json({ status: 'success', data: [{ expiry: '2026-12-03' }, { expiry: '2026-12-10' }, { expiry: '2026-12-03' }] });
      }
      if (url.includes('/v2/option/chain')) {
        return Response.json({
          status: 'success',
          data: [
            {
              expiry: '2026-12-03',
              strike_price: 24500,
              underlying_spot_price: 24515.4,
              call_options: { market_data: { ltp: 112.5, volume: 125000, oi: 4500000, prev_oi: 4000000 } },
              put_options: { market_data: { ltp: 98.2, volume: 142000, oi: 5200000, prev_oi: 4300000 } },
            },
            {
              expiry: '2026-12-03',
              strike_price: 24600,
              underlying_spot_price: 24515.4,
              call_options: { market_data: { ltp: 62.1, volume: 210000, oi: 6800000, prev_oi: 5900000 } },
              put_options: { market_data: { ltp: 150.0, volume: 65000, oi: 2100000, prev_oi: 2200000 } },
            },
          ],
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const ctx: ConnectContext = {
      cfg: loadConfig({ PORT: '0' } as NodeJS.ProcessEnv),
      log: silentLogger,
      fetchImpl,
      now: () => NOW_MS,
      masters: new MasterCache(() => NOW_MS),
      angelMaster: new ListMaster([]),
    };
    const link = await upstoxBroker.connect({ token: TOKEN }, ctx);
    const rec = link.master.resolve('NSE:NIFTY')!;
    const snap = await link.openInterest!(rec);

    expect(snap.broker).toBe('upstox');
    expect(snap.expiry).toBe('2026-12-03');
    expect(snap.expiries).toEqual(['2026-12-03', '2026-12-10']);
    expect(snap.spot).toBe(24515.4);
    expect(snap.totalCeOi).toBe(11300000);
    expect(snap.totalPeOi).toBe(7300000);
    expect(snap.totalCeOiChg).toBe(1400000);
    expect(snap.totalPeOiChg).toBe(800000);
    expect(snap.strikes[0]).toMatchObject({ strike: 24500, ceOi: 4500000, ceOiChg: 500000, peOi: 5200000, peOiChg: 900000 });
    expect(urls.some((u) => u.includes('expiry_date=2026-12-03'))).toBe(true);
    link.close();
  });
});

describe('Groww openInterest', () => {
  const HEADER = 'exchange,exchange_token,trading_symbol,groww_symbol,name,instrument_type,segment,series,isin,tick_size,lot_size';
  const CSV = [HEADER, 'NSE,2885,RELIANCE,NSE-RELIANCE,Reliance Industries Ltd,EQ,CASH,EQ,INE002A01018,5,1', 'NSE,26000,NIFTY,NSE-NIFTY,Nifty 50,IDX,CASH,,,0,1', ''].join('\r\n');

  it('reads option chain and computes intraday OI change from session baseline when prev_oi is omitted', async () => {
    let pass = 1;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const u = new URL(url);
      if (u.pathname.endsWith('/instruments/instrument.csv')) return new Response(CSV);
      if (u.pathname === '/v1/token/api/access') {
        const b = JSON.parse(String(init?.body ?? '{}')) as { timestamp?: number; checksum?: string };
        const want = createHash('sha256').update(`SECRET-ABCDEFGH${b.timestamp}`).digest('hex');
        expect(b.checksum).toBe(want);
        return Response.json({ token: 'GROWW-ACCESS-TOKEN-12345', isActive: true });
      }
      if (u.pathname === '/v1/live-data/ltp') return Response.json({ status: 'SUCCESS', payload: { NSE_RELIANCE: 2900 } });
      if (u.pathname === '/v1/historical/expiries') {
        return Response.json({ status: 'SUCCESS', payload: { expiries: ['2026-12-03', '2026-12-10'] } });
      }
      if (u.pathname.startsWith('/v1/option-chain/exchange/NSE/underlying/NIFTY')) {
        return Response.json({
          status: 'SUCCESS',
          payload: {
            underlying_ltp: 24505,
            strikes: {
              '24500': {
                CE: { ltp: 110, open_interest: pass === 1 ? 300000 : 340000, volume: 50000 },
                PE: { ltp: 95, open_interest: pass === 1 ? 400000 : 425000, volume: 60000 },
              },
            },
          },
        });
      }
      return new Response('nope', { status: 404 });
    }) as typeof fetch;

    const ctx: ConnectContext = {
      cfg: loadConfig({ PORT: '0' } as NodeJS.ProcessEnv),
      log: silentLogger,
      fetchImpl,
      now: () => NOW_MS,
      masters: new MasterCache(() => NOW_MS),
      angelMaster: new ListMaster([]),
    };
    const link = await growwBroker.connect({ apiKey: 'GROWWAPIKEY-0123456789ABCDEF', apiSecret: 'SECRET-ABCDEFGH' }, ctx);
    const rec = link.master.resolve('NSE:NIFTY')!;

    const s1 = await link.openInterest!(rec);
    expect(s1.totalCeOi).toBe(300000);
    expect(s1.totalPeOi).toBe(400000);
    expect(s1.totalCeOiChg).toBe(0);

    pass = 2;
    const s2 = await link.openInterest!(rec);
    expect(s2.totalCeOi).toBe(340000);
    expect(s2.totalPeOi).toBe(425000);
    expect(s2.totalCeOiChg).toBe(40000);
    expect(s2.totalPeOiChg).toBe(25000);
    link.close();
  });
});

describe('Angel One openInterest', () => {
  it('indexes OPTIDX options (strike / 100) and fetches OI via FULL quote mode', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'zt-angel-oi-'));
    try {
      const rows = [
        { token: '99926000', symbol: 'Nifty 50', name: 'NIFTY', exch_seg: 'NSE', instrumenttype: 'AMXIDX', tick_size: '-1', lotsize: '1' },
        { token: '58001', symbol: 'NIFTY03DEC2624500CE', name: 'NIFTY', expiry: '03DEC2026', strike: '2450000.000000', lotsize: '75', instrumenttype: 'OPTIDX', exch_seg: 'NFO', tick_size: '5.0' },
        { token: '58002', symbol: 'NIFTY03DEC2624500PE', name: 'NIFTY', expiry: '03DEC2026', strike: '2450000.000000', lotsize: '75', instrumenttype: 'OPTIDX', exch_seg: 'NFO', tick_size: '5.0' },
      ];
      let pass = 1;
      const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = String(input);
        if (url.includes('master.json')) return Response.json(rows);
        if (url.endsWith('/loginByPassword')) return Response.json({ status: true, data: { jwtToken: 'jwt-1', refreshToken: 'ref-1', feedToken: 'feed-1' } });
        if (url.endsWith('/getLtpData')) return Response.json({ status: true, data: { ltp: 24512 } });
        if (url.endsWith('/market/v1/quote/')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { mode: string; exchangeTokens: Record<string, string[]> };
          expect(body.mode).toBe('FULL');
          expect(body.exchangeTokens.NFO).toEqual(['58001', '58002']);
          return Response.json({
            status: true,
            data: {
              fetched: [
                { symbolToken: '58001', ltp: 115, tradeVolume: 9000, opnInterest: pass === 1 ? 1500000 : 1650000 },
                { symbolToken: '58002', ltp: 92, tradeVolume: 11000, opnInterest: pass === 1 ? 2100000 : 2050000 },
              ],
            },
          });
        }
        return new Response('nope', { status: 404 });
      }) as typeof fetch;

      const angelMaster = new InstrumentMaster({
        url: 'https://angel.test/master.json',
        dataDir: dir,
        timeoutMs: 3000,
        refreshMs: 3600_000,
        fetchImpl,
      });
      await angelMaster.start();

      const cfg = loadConfig({ PORT: '0', ANGEL_BASE_URL: 'https://angel.test' } as NodeJS.ProcessEnv);
      const link = await angelBroker.connect({ apiKey: 'APIKEY123', clientCode: 'A100', pin: '1234', totp: '123456' }, {
        cfg,
        log: silentLogger,
        fetchImpl,
        now: () => NOW_MS,
        masters: new MasterCache(() => NOW_MS),
        angelMaster,
      });
      const rec = link.master.resolve('NSE:NIFTY')!;
      const s1 = await link.openInterest!(rec);
      expect(s1.broker).toBe('angel');
      expect(s1.expiry).toBe('2026-12-03');
      expect(s1.totalCeOi).toBe(1500000);
      expect(s1.totalPeOi).toBe(2100000);

      pass = 2;
      const s2 = await link.openInterest!(rec);
      expect(s2.totalCeOiChg).toBe(150000);
      expect(s2.totalPeOiChg).toBe(-50000);
      link.close();
      angelMaster.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Kotak Neo openInterest', () => {
  it('parses nse_fo CSV and reads neosymbol option quotes with server OI & OI change', async () => {
    const cmCsv = ['pSymbol,pSymbolName,pTrdSymbol,pDesc,pGroup,dTickSize', '11536,TCS,TCS-EQ,TCS Ltd,EQ,5'].join('\n');
    const foCsv = [
      'pSymbol,pSymbolName,pTrdSymbol,pOptionType,dStrikePrice;,lExpiryDate',
      '71471,NIFTY,NIFTY03DEC2624500CE,CE,24500.00,2026-12-03',
      '71472,NIFTY,NIFTY03DEC2624500PE,PE,24500.00,2026-12-03',
    ].join('\n');

    expect(parseKotakFoCsv(foCsv, 'nse_fo').get('nse_fo:NIFTY')).toHaveLength(2);

    const fetchImpl = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/login/1.0/tradeApiLogin')) return Response.json({ data: { token: 'view-tok-12345', sid: 'sid-1' } });
      if (url.endsWith('/login/1.0/tradeApiValidate')) return Response.json({ data: { token: 'trade-tok-12345', sid: 'sid-2', baseUrl: 'https://kotak.test', feedUrl: 'wss://kotak.test/ws' } });
      if (url.endsWith('/script-details/1.0/masterscrip/file-paths')) {
        return Response.json({ data: { filesPaths: ['https://kotak.test/nse_cm.csv', 'https://kotak.test/nse_fo.csv'] } });
      }
      if (url.endsWith('/nse_cm.csv')) return new Response(cmCsv);
      if (url.endsWith('/nse_fo.csv')) return new Response(foCsv);
      if (url.includes('/quotes/neosymbol/nse_cm|Nifty')) return Response.json([{ ltp: '24520.5' }]);
      if (url.includes('/quotes/neosymbol/nse_fo|')) {
        return Response.json([
          { exchange_token: '71471', ltp: '118.4', open_interest: '4200000', oi_change: '310000', volume: '80000' },
          { exchange_token: '71472', ltp: '96.1', open_interest: '5100000', oi_change: '620000', volume: '95000' },
        ]);
      }
      return new Response('nope', { status: 404 });
    }) as typeof fetch;

    const cfg = loadConfig({
      PORT: '0',
      KOTAK_SESSION_BASE: 'https://kotak.test',
      KOTAK_CONFIG_URL: 'https://kotak.test/cfg',
      KOTAK_FEED_URL: 'wss://kotak.test/ws',
    } as NodeJS.ProcessEnv);

    const link = await kotakBroker.connect(
      { consumerKey: 'KOTAKKEY1234', mobile: '9876543210', ucc: 'UCC1', totp: '123456', mpin: '1234' },
      { cfg, log: silentLogger, fetchImpl, now: () => NOW_MS, masters: new MasterCache(() => NOW_MS), angelMaster: new ListMaster([]) },
    );
    const rec = link.master.resolve('NSE:NIFTY')!;
    const snap = await link.openInterest!(rec);
    expect(snap.broker).toBe('kotak');
    expect(snap.expiry).toBe('2026-12-03');
    expect(snap.spot).toBe(24520.5);
    expect(snap.totalCeOi).toBe(4200000);
    expect(snap.totalPeOi).toBe(5100000);
    expect(snap.totalCeOiChg).toBe(310000);
    expect(snap.totalPeOiChg).toBe(620000);
    link.close();
  });
});

describe('Hub openInterest', () => {
  let run: RunningHub | null = null;
  let dir = '';

  afterEach(async () => {
    if (run) await run.close();
    run = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  it('requires a connected broker before fetching option chain OI', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'zt-oi-'));
    const cfg = loadConfig({ PORT: '0', DATA_DIR: dir, PERSONAL_BROKERS: 'true' } as NodeJS.ProcessEnv);
    run = await createHub(cfg, { log: silentLogger, fetchImpl: (async () => new Response('[]')) as typeof fetch });
    await run.hub.ready;

    await expect(run.hub.openInterest({ unlocked: false }, 'NSE:NIFTY')).rejects.toMatchObject<Partial<HttpError>>({
      status: 400,
      code: 'broker_required',
    });
    await expect(run.hub.openInterest({ unlocked: false }, 'NSE:NIFTY', 'bad-date')).rejects.toMatchObject<Partial<HttpError>>({
      status: 400,
      code: 'bad_query',
    });
  });
});
