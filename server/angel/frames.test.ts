import { describe, expect, it } from 'vitest';
import {
  DEPTH5,
  DEPTH20,
  FRAME_LEN,
  HEADER,
  PRICE_DIVISOR,
  QUOTE_FIELDS,
  SNAP_FIELDS,
  _layoutForTests,
  encodeDepthFrame,
  encodeLtpFrame,
  encodeQuoteFrame,
  encodeSnapFrame,
  isSaneFrame,
  normalizeDepth,
  parseFrame,
  parseFrameEx,
  type DepthFrame,
  type QuoteFrameInput,
  type SnapFrameInput,
  type TickFrame,
} from './frames';

const T0 = 1_705_290_300_000; // 2024-01-15T03:45:00Z = 09:15 IST

const quoteInput = (over: Partial<QuoteFrameInput> = {}): QuoteFrameInput => ({
  exchangeType: 1,
  token: '2885',
  seq: 42,
  exchTsMs: T0,
  ltp: 2456.35,
  lastQty: 12,
  avgPrice: 2450.1,
  volume: 5_123_456,
  totalBuyQty: 1_000_000.5,
  totalSellQty: 987_654.25,
  open: 2440,
  high: 2460.95,
  low: 2431.05,
  close: 2447.8,
  ...over,
});

describe('frame layout tables', () => {
  it('has no overlapping or out-of-bounds fields', () => {
    const spans: [string, number, number][] = [];
    const add = (name: string, off: number, type: keyof typeof _layoutForTests.FIELD_SIZE) => spans.push([name, off, off + _layoutForTests.FIELD_SIZE[type]]);
    add('seq', HEADER.seq.off, HEADER.seq.type);
    add('ts', HEADER.exchTs.off, HEADER.exchTs.type);
    add('ltp', HEADER.ltp.off, HEADER.ltp.type);
    spans.push(['token', HEADER.tokenOff, HEADER.tokenOff + HEADER.tokenLen]);
    spans.push(['mode', 0, 1], ['exch', 1, 2]);
    for (const f of QUOTE_FIELDS) add(f.name, f.off, f.type);
    for (const f of SNAP_FIELDS) add(f.name, f.off, f.type);
    spans.push(['depth5', DEPTH5.off, DEPTH5.off + DEPTH5.packets * DEPTH5.packetLen]);
    spans.sort((a, b) => a[1] - b[1]);
    for (let i = 1; i < spans.length; i++) expect(spans[i][1], `${spans[i - 1][0]} / ${spans[i][0]}`).toBeGreaterThanOrEqual(spans[i - 1][2]);
    expect(spans[spans.length - 1][2]).toBe(FRAME_LEN[3].min);
    expect(FRAME_LEN[4].min).toBe(DEPTH20.off + 400);
  });
});

describe('literal-offset vector (independent of the encoders)', () => {
  it('parses a hand-built LTP frame: byte offsets straight from the spec', () => {
    const b = Buffer.alloc(51);
    b.writeUInt8(1, 0); // mode LTP
    b.writeUInt8(1, 1); // NSE_CM
    b.write('2885', 2, 'ascii'); // token, null-terminated
    b.writeBigInt64LE(7n, 27); // seq
    b.writeBigInt64LE(BigInt(T0), 35); // exchange ts ms
    b.writeBigInt64LE(245635n, 43); // ltp raw paise
    const f = parseFrame(b) as TickFrame;
    expect(f).toMatchObject({ kind: 'tick', mode: 1, exchangeType: 1, token: '2885', seq: 7, exchTsMs: T0, ltp: 2456.35 });
  });

  it('parses a hand-built QUOTE frame', () => {
    const b = Buffer.alloc(123);
    b.writeUInt8(2, 0);
    b.writeUInt8(3, 1); // BSE_CM
    b.write('99919000', 2, 'ascii');
    b.writeBigInt64LE(1n, 27);
    b.writeBigInt64LE(BigInt(T0), 35);
    b.writeBigInt64LE(7_345_678n, 43); // ltp 73456.78
    b.writeBigInt64LE(5n, 51); // lastQty
    b.writeBigInt64LE(7_300_000n, 59); // avg 73000
    b.writeBigInt64LE(123_456_789_012n, 67); // volume > 2^32
    b.writeDoubleLE(1500.5, 75);
    b.writeDoubleLE(2500.25, 83);
    b.writeBigInt64LE(7_200_000n, 91);
    b.writeBigInt64LE(7_400_000n, 99);
    b.writeBigInt64LE(7_100_000n, 107);
    b.writeBigInt64LE(7_250_000n, 115);
    const f = parseFrame(b) as TickFrame;
    expect(f.ltp).toBe(73456.78);
    expect(f.lastQty).toBe(5);
    expect(f.avgPrice).toBe(73000);
    expect(f.volume).toBe(123_456_789_012);
    expect(f.totalBuyQty).toBe(1500.5);
    expect(f.totalSellQty).toBe(2500.25);
    expect([f.open, f.high, f.low, f.close]).toEqual([72000, 74000, 71000, 72500]);
  });

  it('parses a hand-built 20-level DEPTH frame', () => {
    const b = Buffer.alloc(443);
    b.writeUInt8(4, 0);
    b.writeUInt8(1, 1);
    b.write('2885', 2, 'ascii');
    b.writeBigInt64LE(3n, 27);
    b.writeBigInt64LE(BigInt(T0), 35);
    // buy level 0 at 43: qty int32, price int32, orders int16
    b.writeInt32LE(100, 43);
    b.writeInt32LE(245600, 47);
    b.writeInt16LE(3, 51);
    // buy level 1 at 53
    b.writeInt32LE(50, 53);
    b.writeInt32LE(245595, 57);
    b.writeInt16LE(2, 61);
    // sell level 0 at 243
    b.writeInt32LE(70, 243);
    b.writeInt32LE(245605, 247);
    b.writeInt16LE(4, 251);
    const f = parseFrame(b) as DepthFrame;
    expect(f.kind).toBe('depth');
    expect(f.bids).toEqual([
      { price: 2456, qty: 100, orders: 3 },
      { price: 2455.95, qty: 50, orders: 2 },
    ]);
    expect(f.asks).toEqual([{ price: 2456.05, qty: 70, orders: 4 }]);
  });
});

describe('round trips', () => {
  it('LTP', () => {
    const buf = encodeLtpFrame({ exchangeType: 1, token: '99926000', seq: 9, exchTsMs: T0, ltp: 21_543.25 });
    expect(buf.length).toBe(51);
    expect(parseFrame(buf)).toEqual({ kind: 'tick', mode: 1, exchangeType: 1, token: '99926000', seq: 9, exchTsMs: T0, ltp: 21543.25 });
  });

  it('QUOTE incl. int64 values above 2^32', () => {
    const inp = quoteInput({ volume: 9_007_199_254, lastQty: 4_294_967_297 });
    const f = parseFrame(encodeQuoteFrame(inp)) as TickFrame;
    expect(f.mode).toBe(2);
    expect(f).toMatchObject({
      ltp: 2456.35,
      lastQty: 4_294_967_297,
      avgPrice: 2450.1,
      volume: 9_007_199_254,
      totalBuyQty: 1_000_000.5,
      totalSellQty: 987_654.25,
      open: 2440,
      high: 2460.95,
      low: 2431.05,
      close: 2447.8,
    });
  });

  it('SNAP_QUOTE with best-5 depth, circuits, 52w and OI', () => {
    const inp: SnapFrameInput = {
      ...quoteInput(),
      lastTradedTs: T0 - 1000,
      oi: 6_000_000_000,
      oiChangePct: -1.25,
      upperCircuit: 2692.55,
      lowerCircuit: 2203.05,
      high52: 3024.9,
      low52: 2220.3,
      bids: [
        { price: 2456.3, qty: 100, orders: 2 },
        { price: 2456.25, qty: 200, orders: 5 },
        { price: 2456.2, qty: 300, orders: 1 },
      ],
      asks: [
        { price: 2456.4, qty: 80, orders: 1 },
        { price: 2456.45, qty: 120, orders: 3 },
      ],
    };
    const buf = encodeSnapFrame(inp);
    expect(buf.length).toBe(379);
    const f = parseFrame(buf) as TickFrame;
    expect(f.mode).toBe(3);
    expect(f.oi).toBe(6_000_000_000);
    expect(f.oiChangePct).toBe(-1.25);
    expect([f.upperCircuit, f.lowerCircuit, f.high52, f.low52]).toEqual([2692.55, 2203.05, 3024.9, 2220.3]);
    expect(f.bids).toEqual(inp.bids);
    expect(f.asks).toEqual(inp.asks);
    expect(f.depthSwapped).toBeUndefined();
  });

  it('DEPTH 20 levels', () => {
    const bids = Array.from({ length: 20 }, (_, i) => ({ price: 100 - i * 0.05, qty: 10 + i, orders: 1 + (i % 4) }));
    const asks = Array.from({ length: 20 }, (_, i) => ({ price: 100.05 + i * 0.05, qty: 20 + i, orders: 2 }));
    const buf = encodeDepthFrame({ exchangeType: 1, token: '2885', exchTsMs: T0, bids, asks });
    expect(buf.length).toBe(443);
    const f = parseFrame(buf) as DepthFrame;
    expect(f.bids).toHaveLength(20);
    expect(f.asks).toHaveLength(20);
    expect(f.bids[0]).toEqual({ price: 100, qty: 10, orders: 1 });
    expect(f.asks[19].price).toBeCloseTo(101, 9);
  });

  it('currency exchange uses the 1e7 divisor', () => {
    expect(PRICE_DIVISOR[13]).toBe(1e7);
    const f = parseFrame(encodeLtpFrame({ exchangeType: 13, token: '1', exchTsMs: T0, ltp: 83.2575 })) as TickFrame;
    expect(f.ltp).toBeCloseTo(83.2575, 9);
  });
});

describe('token handling', () => {
  it('stops at the first NUL and ignores trailing bytes', () => {
    const buf = encodeLtpFrame({ exchangeType: 1, token: '2885', exchTsMs: T0, ltp: 10 });
    buf.write('JUNKJUNK', 2 + 5, 'ascii'); // garbage after the terminator, inside the 25-byte field
    expect((parseFrame(buf) as TickFrame).token).toBe('2885');
  });
  it('accepts a 24 char token (fills the field, still NUL-terminated)', () => {
    const tok = 'A'.repeat(24);
    expect((parseFrame(encodeLtpFrame({ exchangeType: 1, token: tok, exchTsMs: T0, ltp: 10 })) as TickFrame).token).toBe(tok);
  });
  it('rejects empty and non-printable tokens', () => {
    const buf = encodeLtpFrame({ exchangeType: 1, token: '2885', exchTsMs: T0, ltp: 10 });
    const empty = Buffer.from(buf);
    empty[2] = 0;
    expect(parseFrameEx(empty)).toEqual({ ok: false, reason: 'token' });
    const bad = Buffer.from(buf);
    bad[3] = 0x07;
    expect(parseFrameEx(bad)).toEqual({ ok: false, reason: 'token' });
  });
  it('encoder refuses tokens that cannot be NUL-terminated', () => {
    expect(() => encodeLtpFrame({ exchangeType: 1, token: 'X'.repeat(25), exchTsMs: T0, ltp: 1 })).toThrow();
  });
});

describe('malformed input never throws and returns null', () => {
  const good = encodeQuoteFrame(quoteInput());
  it('truncated buffers', () => {
    expect(parseFrame(Buffer.alloc(0))).toBeNull();
    expect(parseFrame(Buffer.alloc(1))).toBeNull();
    for (const n of [2, 10, 50, 122]) expect(parseFrame(good.subarray(0, n))).toBeNull();
    expect(parseFrame(encodeSnapFrame({ ...quoteInput(), lastTradedTs: 0, oi: 0, oiChangePct: 0, upperCircuit: 1, lowerCircuit: 1, high52: 1, low52: 1, bids: [], asks: [] }).subarray(0, 300))).toBeNull();
  });
  it('depth frames of the wrong length are dropped (exact length required)', () => {
    const d = encodeDepthFrame({ exchangeType: 1, token: '1', exchTsMs: T0, bids: [], asks: [] });
    expect(parseFrame(d.subarray(0, 442))).toBeNull();
    expect(parseFrame(Buffer.concat([d, Buffer.alloc(1)]))).toBeNull();
  });
  it('unknown mode / exchange', () => {
    const m = Buffer.from(good);
    m[0] = 9;
    expect(parseFrameEx(m)).toEqual({ ok: false, reason: 'mode' });
    const e = Buffer.from(good);
    e[1] = 99;
    expect(parseFrameEx(e)).toEqual({ ok: false, reason: 'exchange' });
  });
  it('int64 beyond 2^53 is invalid, not rounded', () => {
    const b = Buffer.from(good);
    b.writeBigInt64LE(2n ** 62n, 43);
    expect(parseFrame(b)).toBeNull();
  });
  it('random garbage never throws', () => {
    let seed = 12345;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let n = 0; n < 2000; n++) {
      const b = Buffer.alloc(Math.floor(rnd() * 460));
      for (let i = 0; i < b.length; i++) b[i] = Math.floor(rnd() * 256);
      if (b.length > 1 && rnd() < 0.7) b[0] = 1 + Math.floor(rnd() * 4);
      expect(() => parseFrame(b)).not.toThrow();
    }
  });
  it('extra trailing bytes on tick modes are tolerated', () => {
    const f = parseFrame(Buffer.concat([good, Buffer.alloc(16)])) as TickFrame;
    expect(f.ltp).toBe(2456.35);
  });
});

describe('best-5 buy/sell classification self-check (UNVERIFIED flag semantics)', () => {
  const base = (): SnapFrameInput => ({
    ...quoteInput(),
    lastTradedTs: 0,
    oi: 0,
    oiChangePct: 0,
    upperCircuit: 3000,
    lowerCircuit: 2000,
    high52: 3000,
    low52: 2000,
    bids: [
      { price: 2456.3, qty: 100, orders: 2 },
      { price: 2456.25, qty: 200, orders: 5 },
    ],
    asks: [
      { price: 2456.4, qty: 80, orders: 1 },
      { price: 2456.45, qty: 120, orders: 3 },
    ],
  });
  it('flag 0 = buy (SDK convention) is used when the book is not crossed', () => {
    const f = parseFrame(encodeSnapFrame(base())) as TickFrame;
    expect(f.bids![0].price).toBe(2456.3);
    expect(f.asks![0].price).toBe(2456.4);
    expect(f.depthSwapped).toBeUndefined();
  });
  it('if the feed actually uses 1 = buy, the crossed book is detected and the sides are swapped', () => {
    const f = parseFrame(encodeSnapFrame({ ...base(), buyFlag: 1 })) as TickFrame;
    // classified by SDK rule the "buys" are the real asks (higher) -> best bid > best ask -> swap
    expect(f.depthSwapped).toBe(true);
    expect(f.bids![0].price).toBe(2456.3);
    expect(f.bids![1].price).toBe(2456.25);
    expect(f.asks![0].price).toBe(2456.4);
    expect(f.asks![1].price).toBe(2456.45);
  });
  it('normalizeDepth sorts best-first, drops empty levels, swaps only when crossed', () => {
    const r = normalizeDepth(
      [
        { price: 10, qty: 1, orders: 1 },
        { price: 0, qty: 0, orders: 0 },
        { price: 11, qty: 2, orders: 1 },
      ],
      [
        { price: 12, qty: 1, orders: 1 },
        { price: 13, qty: 1, orders: 1 },
      ],
    );
    expect(r.swapped).toBe(false);
    expect(r.bids.map((l) => l.price)).toEqual([11, 10]);
    expect(r.asks.map((l) => l.price)).toEqual([12, 13]);
    const x = normalizeDepth([{ price: 12, qty: 1, orders: 1 }], [{ price: 10, qty: 1, orders: 1 }]);
    expect(x.swapped).toBe(true);
    expect(x.bids[0].price).toBe(10);
    expect(x.asks[0].price).toBe(12);
  });
  it('mode 4 depth gets the same crossed-book self-check', () => {
    const buf = encodeDepthFrame({
      exchangeType: 1,
      token: '2885',
      exchTsMs: T0,
      bids: [{ price: 101, qty: 5, orders: 1 }], // mislabelled: these are really asks
      asks: [{ price: 100, qty: 5, orders: 1 }],
    });
    const f = parseFrame(buf) as DepthFrame;
    expect(f.depthSwapped).toBe(true);
    expect(f.bids[0].price).toBe(100);
    expect(f.asks[0].price).toBe(101);
  });
});

describe('isSaneFrame', () => {
  const now = T0 + 60_000;
  const tick = (over: Partial<TickFrame>): TickFrame => ({ kind: 'tick', mode: 1, exchangeType: 1, token: '1', seq: 0, exchTsMs: T0, ltp: 10, ...over });
  it('rejects non-positive / non-finite prices', () => {
    expect(isSaneFrame(tick({ ltp: 0 }), now)).toBe(false);
    expect(isSaneFrame(tick({ ltp: -1 }), now)).toBe(false);
    expect(isSaneFrame(tick({ ltp: NaN }), now)).toBe(false);
    expect(isSaneFrame(tick({ ltp: Infinity }), now)).toBe(false);
    expect(isSaneFrame(tick({}), now)).toBe(true);
  });
  it('rejects timestamps more than 5 minutes in the future', () => {
    expect(isSaneFrame(tick({ exchTsMs: now + 5 * 60_000 }), now)).toBe(true);
    expect(isSaneFrame(tick({ exchTsMs: now + 5 * 60_000 + 1 }), now)).toBe(false);
  });
});
