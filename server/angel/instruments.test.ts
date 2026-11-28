import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { BUILTIN, InstrumentMaster, SYM_RE, classifyRow, type RawScrip } from './instruments';

const ROWS: RawScrip[] = [
  { token: '90001', symbol: 'RELIANCE-EQ', name: 'RELIANCE', expiry: '', strike: '-1.000000', lotsize: '1', instrumenttype: '', exch_seg: 'NSE', tick_size: '5.000000' },
  { token: '90002', symbol: 'RELINFRA-EQ', name: 'RELINFRA', lotsize: '1', instrumenttype: '', exch_seg: 'NSE', tick_size: '5.000000' },
  { token: '90003', symbol: 'M&M-EQ', name: 'M&M', lotsize: '1', instrumenttype: '', exch_seg: 'NSE', tick_size: '5.000000' },
  { token: '90004', symbol: 'RELIANCE-BE', name: 'RELIANCE', lotsize: '1', instrumenttype: '', exch_seg: 'NSE', tick_size: '5.000000' }, // not -EQ
  { token: '500325', symbol: 'RELIANCE', name: 'RELIANCE', instrumenttype: '', exch_seg: 'BSE', tick_size: '5.000000' },
  { token: '99926000', symbol: 'Nifty 50', name: 'NIFTY', instrumenttype: 'AMXIDX', exch_seg: 'NSE', tick_size: '-1.000000' },
  { token: '99926074', symbol: 'India VIX', name: 'INDIA VIX', instrumenttype: 'AMXIDX', exch_seg: 'NSE', tick_size: '-1.000000' },
  { token: '99919000', symbol: 'SENSEX', name: 'SENSEX', instrumenttype: 'AMXIDX', exch_seg: 'BSE', tick_size: '-1.000000' },
  { token: '90100', symbol: 'NIFTY30JAN25FUT', name: 'NIFTY', expiry: '30JAN2025', lotsize: '25', instrumenttype: 'FUTIDX', exch_seg: 'NFO', tick_size: '5.000000' },
  { token: '90101', symbol: 'RELIANCE30JAN25FUT', name: 'RELIANCE', expiry: '30JAN2025', lotsize: '250', instrumenttype: 'FUTSTK', exch_seg: 'NFO', tick_size: '5.000000' },
  { token: '90102', symbol: 'NIFTY30JAN2522000CE', name: 'NIFTY', instrumenttype: 'OPTIDX', exch_seg: 'NFO', tick_size: '5.000000' }, // options: out of scope
  { token: '90200', symbol: 'GOLD25FEBFUT', name: 'GOLD', instrumenttype: 'FUTCOM', exch_seg: 'MCX', tick_size: '100' }, // MCX: out of scope
  { token: '', symbol: 'BAD-EQ', name: 'BAD', exch_seg: 'NSE' }, // no token
  { token: '90300', symbol: 'WEIRD NAME-EQ', name: 'WEIRD NAME', instrumenttype: '', exch_seg: 'NSE', tick_size: '5' },
];

describe('classifyRow', () => {
  it('maps NSE equities (-EQ only) with rupee tick size', () => {
    const r = classifyRow(ROWS[0])!;
    expect(r).toMatchObject({ id: 'NSE:RELIANCE', ticker: 'RELIANCE', exchange: 'NSE', kind: 'stock', token: '90001', tickSize: 0.05, exchangeType: 1, tradingSymbol: 'RELIANCE-EQ' });
    expect(classifyRow(ROWS[3])).toBeNull();
  });
  it('keeps & in tickers', () => {
    expect(classifyRow(ROWS[2])!.id).toBe('NSE:M&M');
  });
  it('BSE equities, indices, futures', () => {
    expect(classifyRow(ROWS[4])).toMatchObject({ id: 'BSE:RELIANCE', exchangeType: 3, kind: 'stock' });
    expect(classifyRow(ROWS[5])).toMatchObject({ id: 'NSE:NIFTY', kind: 'index', name: 'Nifty 50', tickSize: 0.05, exchangeType: 1 });
    expect(classifyRow(ROWS[6])!.id).toBe('NSE:INDIA_VIX');
    expect(classifyRow(ROWS[7])).toMatchObject({ id: 'BSE:SENSEX', kind: 'index', exchangeType: 3 });
    expect(classifyRow(ROWS[8])).toMatchObject({ id: 'NFO:NIFTY30JAN25FUT', kind: 'future', exchange: 'NFO', lotSize: 25, exchangeType: 2 });
    expect(classifyRow(ROWS[9])).toMatchObject({ id: 'NFO:RELIANCE30JAN25FUT', lotSize: 250 });
  });
  it('drops options, MCX and malformed rows; every id matches the wire regex', () => {
    for (const i of [10, 11, 12]) expect(classifyRow(ROWS[i])).toBeNull();
    const w = classifyRow(ROWS[13])!;
    expect(w.id).toBe('NSE:WEIRD_NAME');
    for (const r of ROWS) {
      const c = classifyRow(r);
      if (c) expect(SYM_RE.test(c.id)).toBe(true);
    }
    expect(classifyRow({ token: '1', symbol: 'A-EQ', name: 'A".<script>', exch_seg: 'NSE', instrumenttype: '' })).toBeNull(); // id would fail the regex
  });
  it('built-in table holds exactly the three index tokens', () => {
    expect(BUILTIN.map((b) => `${b.exch_seg}:${b.name}=${b.token}`).sort()).toEqual(['BSE:SENSEX=99919000', 'NSE:BANKNIFTY=99926009', 'NSE:NIFTY=99926000']);
  });
});

let servers: Server[] = [];
let dirs: string[] = [];
afterEach(() => {
  for (const s of servers) s.close();
  servers = [];
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
const tmp = () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'ztim-'));
  dirs.push(d);
  return d;
};
const serve = (handler: (url: string) => { status: number; body: string }): Promise<string> =>
  new Promise((resolve) => {
    const s = createServer((req, res) => {
      const r = handler(req.url ?? '');
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(r.body);
    }).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(s.address() as { port: number }).port}/m.json`));
    servers.push(s);
  });

describe('InstrumentMaster', () => {
  const mk = (url: string, dataDir: string, extra: object = {}) => new InstrumentMaster({ url, dataDir, timeoutMs: 2000, refreshMs: 3_600_000, ...extra });

  it('is searchable from the built-in table before any load', () => {
    const m = mk('http://127.0.0.1:9/x', tmp());
    expect(m.source).toBe('builtin');
    expect(m.resolve('NSE:NIFTY')?.token).toBe('99926000');
    expect(m.resolve('NSE:BANKNIFTY')?.token).toBe('99926009');
    expect(m.resolve('BSE:SENSEX')).toMatchObject({ token: '99919000', exchangeType: 3 });
    expect(m.resolve('NSE:RELIANCE')).toBeUndefined();
  });

  it('downloads, keeps only in-scope rows, writes the cache and a .gitignore', async () => {
    const url = await serve(() => ({ status: 200, body: JSON.stringify(ROWS) }));
    const dir = tmp();
    const m = mk(url, dir);
    await m.start();
    m.stop();
    expect(m.source).toBe('download');
    expect(m.resolve('NSE:RELIANCE')?.token).toBe('90001');
    expect(m.resolve('NFO:NIFTY30JAN25FUT')).toBeDefined();
    // in scope: 4 NSE equities (RELIANCE, RELINFRA, M&M, WEIRD_NAME) + BSE:RELIANCE + 3 indices + 2 futures
    expect(m.size).toBe(10);
    const cache = JSON.parse(readFileSync(path.join(dir, 'instrument-master.json'), 'utf8'));
    expect(cache.v).toBe(1);
    expect(cache.rows.length).toBe(m.size);
    expect(readFileSync(path.join(dir, '.gitignore'), 'utf8')).toContain('*');
  });

  it('falls back to the cache when the download fails (same source), and to the built-in table when there is no cache', async () => {
    let ok = true;
    const url = await serve(() => (ok ? { status: 200, body: JSON.stringify(ROWS) } : { status: 503, body: 'nope' }));
    const dir = tmp();
    const m1 = mk(url, dir);
    await m1.start();
    m1.stop();
    ok = false;
    const m2 = mk(url, dir);
    await m2.start();
    m2.stop();
    expect(m2.source).toBe('cache');
    expect(m2.resolve('NSE:RELIANCE')).toBeDefined();
    expect(m2.lastError).toContain('503');
    const m3 = mk(url, tmp());
    await m3.start();
    m3.stop();
    expect(m3.source).toBe('builtin');
    expect(m3.size).toBe(3);
  });

  it('never reuses a cache written from a different source URL (e.g. the mock broker)', async () => {
    const good = await serve(() => ({ status: 200, body: JSON.stringify(ROWS) }));
    const dir = tmp();
    const m1 = mk(good, dir);
    await m1.start();
    m1.stop();
    const bad = await serve(() => ({ status: 503, body: 'nope' }));
    const m2 = mk(bad, dir);
    await m2.start();
    m2.stop();
    expect(m2.source).toBe('builtin');
    expect(m2.resolve('NSE:RELIANCE')).toBeUndefined();
  });

  it('a garbage download keeps the previous data', async () => {
    let body = JSON.stringify(ROWS);
    const url = await serve(() => ({ status: 200, body }));
    const m = mk(url, tmp());
    await m.start();
    m.stop();
    const n = m.size;
    body = '{"not":"an array"}';
    expect(await m.refresh()).toBe(false);
    expect(m.size).toBe(n);
    body = '[]';
    expect(await m.refresh()).toBe(false);
    expect(m.size).toBe(n);
  });

  it('INSTRUMENT_MASTER_FILE is read instead of downloading', async () => {
    const dir = tmp();
    const file = path.join(dir, 'm.json');
    writeFileSync(file, JSON.stringify(ROWS));
    const m = mk('http://127.0.0.1:9/never', dir, { file });
    await m.start();
    expect(m.source).toBe('file');
    expect(m.resolve('BSE:SENSEX')).toBeDefined();
    expect(existsSync(path.join(dir, 'instrument-master.json'))).toBe(false);
  });

  describe('search ranking', () => {
    let m: InstrumentMaster;
    beforeAll(async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'ztim-'));
      dirs.push(dir);
      const file = path.join(dir, 'm.json');
      writeFileSync(file, JSON.stringify(ROWS));
      m = mk('http://127.0.0.1:9/never', dir, { file });
      await m.start();
    });
    const load = async () => {};
    it('exact ticker > ticker prefix > name prefix > substring', async () => {
      await load();
      expect(m.search('reliance').map((s) => s.id)).toEqual(['NSE:RELIANCE', 'BSE:RELIANCE', 'NFO:RELIANCE30JAN25FUT']);
      expect(m.search('REL').map((s) => s.id)).toEqual(['NSE:RELIANCE', 'NSE:RELINFRA', 'BSE:RELIANCE', 'NFO:RELIANCE30JAN25FUT']);
      // "NIFTY" exact ticker (index) first, then ticker-prefix futures
      expect(m.search('nifty').map((s) => s.id)).toEqual(['NSE:NIFTY', 'NFO:NIFTY30JAN25FUT']);
      // name prefix: "Nifty 50" display name
      expect(m.search('nifty 5').map((s) => s.id)).toEqual(['NSE:NIFTY']);
      // substring in the ticker
      expect(m.search('INFRA').map((s) => s.id)).toEqual(['NSE:RELINFRA']);
    });
    it('exchange prefix, limit clamp, empty and oversized queries', async () => {
      await load();
      expect(m.search('BSE:REL').map((s) => s.id)).toEqual(['BSE:RELIANCE']);
      expect(m.search('NSE:').length).toBe(0);
      expect(m.search('REL', 1).length).toBe(1);
      expect(m.search('', 5)).toEqual([]);
      expect(m.search('x'.repeat(65))).toEqual([]);
      expect(m.search('REL', 9999).length).toBeLessThanOrEqual(50);
      expect(m.search('REL', -3).length).toBeGreaterThanOrEqual(1);
    });
    it('returns the public HubSymbol shape only (no internal fields)', async () => {
      await load();
      const r = m.search('NFO:NIFTY')[0] as unknown as Record<string, unknown>;
      expect(Object.keys(r).sort()).toEqual(['exchange', 'id', 'kind', 'lotSize', 'name', 'ticker', 'tickSize', 'token'].sort());
    });
  });
});
