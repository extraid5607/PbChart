import { describe, expect, it } from 'vitest';
import { DEFAULT_DIVIDER, LEVEL, decodePacket, encodeIndex, encodeMini, encodeScrip, splitBatch } from './kotakFrames';

const DIV = new Map<number, number>([
  [1, 100],
  [5, 100],
  [7, 10000],
]);

describe('Kotak packets', () => {
  it('round-trips a mini (price-only) packet and divides by the exchange divider', () => {
    const p = encodeMini({ exchangeId: 1, token: 2885, ltp: 290150, lastQty: 12, close: 289025, lastTradeTime: 1_780_000_000 });
    expect(decodePacket(p, DIV)).toEqual({ kind: 'mini', exchange: 'nse_cm', token: '2885', lastTradeTime: 1_780_000_000, ltp: 2901.5, lastQty: 12, close: 2890.25 });
  });

  it('uses each exchange\'s own divider and falls back to 100 when the login reply did not list it', () => {
    expect(decodePacket(encodeMini({ exchangeId: 7, token: 1, ltp: 835000 }), DIV)).toMatchObject({ exchange: 'bse_cd', ltp: 83.5 });
    expect(decodePacket(encodeMini({ exchangeId: 5, token: 1, ltp: 123450 }), new Map())).toMatchObject({ exchange: 'bse_cm', ltp: 123450 / DEFAULT_DIVIDER });
  });

  it('round-trips a quote packet with five-level depth, buy rows then sell rows', () => {
    const p = encodeScrip({
      exchangeId: 1,
      token: 11536,
      level: LEVEL.DEPTH,
      ltp: 410025,
      open: 408000,
      high: 411000,
      low: 407500,
      close: 409000,
      avg: 409800,
      volume: 1_234_567,
      lastQty: 5,
      totalBuy: 5000,
      totalSell: 6000,
      lastTradeTime: 1_780_000_000,
      buy: [
        { qty: 100, price: 410020, orders: 3 },
        { qty: 50, price: 410015, orders: 2 },
      ],
      sell: [{ qty: 70, price: 410030, orders: 1 }],
    });
    const m = decodePacket(p, DIV);
    expect(m).toMatchObject({
      kind: 'scrip',
      exchange: 'nse_cm',
      token: '11536',
      level: LEVEL.DEPTH,
      ltp: 4100.25,
      open: 4080,
      high: 4110,
      low: 4075,
      close: 4090,
      avg: 4098,
      volume: 1_234_567,
      lastQty: 5,
      totalBuy: 5000,
      totalSell: 6000,
    });
    if (m?.kind !== 'scrip') throw new Error('not a scrip packet');
    expect(m.buy).toEqual([
      { qty: 100, price: 4100.2, orders: 3 },
      { qty: 50, price: 4100.15, orders: 2 },
    ]);
    expect(m.sell).toEqual([{ qty: 70, price: 4100.3, orders: 1 }]);
  });

  it('round-trips an index packet (identified by its name, not its token)', () => {
    const p = encodeIndex({ exchangeId: 1, token: 26000, name: 'Nifty 50', value: 2450025, open: 2440000, high: 2460000, low: 2435000, close: 2445000, lastTradeTime: 1_780_000_000 });
    expect(decodePacket(p, DIV)).toMatchObject({ kind: 'index', exchange: 'nse_cm', name: 'Nifty 50', value: 24500.25, open: 24400, high: 24600, low: 24350, close: 24450 });
  });

  it('never invents data from short or unknown packets', () => {
    expect(decodePacket(Buffer.alloc(4), DIV)).toBeNull();
    expect(decodePacket(encodeMini({ exchangeId: 1, token: 1, ltp: 100 }).subarray(0, 30), DIV)).toBeNull();
    const odd = encodeMini({ exchangeId: 1, token: 1, ltp: 100 });
    odd.writeUInt8(3, 5); // a level we do not decode
    expect(decodePacket(odd, DIV)).toBeNull();
  });

  it('a quote packet that carries fewer depth rows than its counts claim yields only the rows that exist', () => {
    const p = encodeScrip({ exchangeId: 1, token: 7, level: LEVEL.DEPTH, ltp: 10000, buy: [{ qty: 1, price: 9990, orders: 1 }], sell: [{ qty: 1, price: 10010, orders: 1 }] });
    p.writeUInt32LE(5, 89); // claims 5 buy rows
    p.writeUInt32LE(5, 93);
    const m = decodePacket(p, DIV);
    if (m?.kind !== 'scrip') throw new Error('not a scrip packet');
    expect(m.buy.length + m.sell.length).toBe(2);
  });
});

describe('splitBatch', () => {
  const a = encodeMini({ exchangeId: 1, token: 1, ltp: 100 });
  const b = encodeScrip({ exchangeId: 1, token: 2, level: LEVEL.TOUCH, ltp: 200, buy: [{ qty: 1, price: 199, orders: 1 }], sell: [{ qty: 1, price: 201, orders: 1 }] });

  it('splits back-to-back packets by their length prefix', () => {
    const parts = splitBatch(Buffer.concat([a, b, a]));
    expect(parts.map((x) => x.length)).toEqual([a.length, b.length, a.length]);
  });
  it('drops a truncated tail and stops at a nonsense length', () => {
    expect(splitBatch(Buffer.concat([a, b.subarray(0, 100)]))).toHaveLength(1);
    const bad = Buffer.from(a);
    bad.writeUInt16LE(3, 0);
    expect(splitBatch(Buffer.concat([bad, a]))).toHaveLength(0);
    expect(splitBatch(Buffer.alloc(0))).toEqual([]);
    expect(splitBatch(Buffer.from([1]))).toEqual([]);
  });
});
