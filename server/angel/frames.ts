// SmartAPI WebSocket 2.0 binary frames — parser and test encoders.
//
// !!! UNVERIFIED !!!  Every byte offset, field width, endianness and price divisor below is RECALLED FROM MEMORY of the
// official Python SDK / docs (this sandbox cannot reach Angel One). The parser is deliberately TABLE-DRIVEN (see
// HEADER / QUOTE_FIELDS / SNAP_FIELDS / DEPTH5 / DEPTH20 / PRICE_DIVISOR) so a wrong guess is a one-line fix, and every
// frame that does not fit is DROPPED (never half-parsed) so a layout mistake can never produce a plausible-looking wrong
// price. First thing to do with real credentials: run scripts/hub-smoke.mjs against the live hub and compare the ticks
// with the broker's own app.

export type FieldType = 'u8' | 'i16' | 'u16' | 'i32' | 'i64' | 'f64';
export interface FieldDef {
  name: string;
  off: number;
  type: FieldType;
  /** raw value is a price in the exchange's minor unit: divide by PRICE_DIVISOR[exchangeType] */
  price?: boolean;
}

/** Subscription modes. */
export const MODE = { LTP: 1, QUOTE: 2, SNAP_QUOTE: 3, DEPTH: 4 } as const;
export type FrameMode = 1 | 2 | 3 | 4;

/** WS exchangeType codes. UNVERIFIED (recalled). */
export const EXCHANGE_TYPE = { NSE_CM: 1, NSE_FO: 2, BSE_CM: 3, BSE_FO: 4, MCX_FO: 5, NCX_FO: 7, CDE_FO: 13 } as const;

/** Instrument-master `exch_seg` -> WS exchangeType. UNVERIFIED (segment names recalled). */
export const EXCH_SEG_TO_TYPE: Record<string, number> = {
  NSE: 1,
  NFO: 2,
  BSE: 3,
  BFO: 4,
  MCX: 5,
  NCX: 7,
  CDS: 13,
};

/**
 * Raw integer prices -> rupees.
 * UNVERIFIED: 100 for the equity/derivative/commodity exchanges (paise), 1e7 for currency derivatives (CDE_FO).
 * An exchangeType missing from this table makes the frame unparseable (dropped) rather than guessed.
 */
export const PRICE_DIVISOR: Record<number, number> = {
  1: 100,
  2: 100,
  3: 100,
  4: 100,
  5: 100,
  7: 100,
  13: 1e7,
};

// ---- layout tables (all little-endian) ----
export const HEADER = {
  mode: { off: 0, type: 'u8' } as FieldDef & { name?: string },
  exchangeType: { off: 1, type: 'u8' } as FieldDef & { name?: string },
  tokenOff: 2,
  tokenLen: 25, // null-terminated ASCII
  seq: { name: 'seq', off: 27, type: 'i64' } as FieldDef,
  exchTs: { name: 'exchTsMs', off: 35, type: 'i64' } as FieldDef, // exchange timestamp, UNIX ms (UNVERIFIED: ms)
  ltp: { name: 'ltp', off: 43, type: 'i64', price: true } as FieldDef, // UNVERIFIED: int64 (some SDK versions use int32)
};

export const QUOTE_FIELDS: FieldDef[] = [
  { name: 'lastQty', off: 51, type: 'i64' },
  { name: 'avgPrice', off: 59, type: 'i64', price: true },
  { name: 'volume', off: 67, type: 'i64' },
  { name: 'totalBuyQty', off: 75, type: 'f64' },
  { name: 'totalSellQty', off: 83, type: 'f64' },
  { name: 'open', off: 91, type: 'i64', price: true },
  { name: 'high', off: 99, type: 'i64', price: true },
  { name: 'low', off: 107, type: 'i64', price: true },
  { name: 'close', off: 115, type: 'i64', price: true }, // previous close
];

export const SNAP_FIELDS: FieldDef[] = [
  { name: 'lastTradedTs', off: 123, type: 'i64' },
  { name: 'oi', off: 131, type: 'i64' },
  { name: 'oiChangePct', off: 139, type: 'f64' },
  { name: 'upperCircuit', off: 347, type: 'i64', price: true },
  { name: 'lowerCircuit', off: 355, type: 'i64', price: true },
  { name: 'high52', off: 363, type: 'i64', price: true },
  { name: 'low52', off: 371, type: 'i64', price: true },
];

/** SNAP_QUOTE best-5: 10 packets x 20 bytes: u16 flag, i64 qty, i64 price, u16 orders */
export const DEPTH5 = {
  off: 147,
  packets: 10,
  packetLen: 20,
  flagOff: 0,
  qtyOff: 2,
  priceOff: 10,
  ordersOff: 18,
  /**
   * UNVERIFIED and contradictory in the wild: the official SDK treats flag 0 as BUY, some docs say 1 = buy.
   * We classify by this constant and then SELF-CHECK (normalizeDepth swaps the sides if best bid > best ask).
   */
  buyFlag: 0,
};

/** DEPTH (mode 4, 20 levels): from byte 43, 20 buy levels then 20 sell levels, 10 bytes each: i32 qty, i32 price, i16 orders. UNVERIFIED. */
export const DEPTH20 = {
  off: 43,
  levels: 20,
  levelLen: 10,
  qtyOff: 0,
  priceOff: 4,
  ordersOff: 8,
};

/** minimum frame length per mode; `exact` = must match exactly (depth frames are dropped if the length is off). */
export const FRAME_LEN: Record<FrameMode, { min: number; exact: boolean }> = {
  1: { min: 51, exact: false },
  2: { min: 123, exact: false },
  3: { min: 379, exact: false },
  4: { min: DEPTH20.off + DEPTH20.levels * 2 * DEPTH20.levelLen, exact: true }, // 443
};

export interface DepthLevel {
  /** rupees */
  price: number;
  qty: number;
  orders: number;
}

interface FrameCommon {
  exchangeType: number;
  token: string;
  seq: number;
  /** exchange timestamp, UNIX ms (0 if the frame carried none) */
  exchTsMs: number;
}

export interface TickFrame extends FrameCommon {
  kind: 'tick';
  mode: 1 | 2 | 3;
  /** rupees */
  ltp: number;
  // quote (mode 2) and snap quote (mode 3)
  lastQty?: number;
  avgPrice?: number;
  volume?: number;
  totalBuyQty?: number;
  totalSellQty?: number;
  open?: number;
  high?: number;
  low?: number;
  /** previous close */
  close?: number;
  // snap quote (mode 3)
  lastTradedTs?: number;
  oi?: number;
  oiChangePct?: number;
  upperCircuit?: number;
  lowerCircuit?: number;
  high52?: number;
  low52?: number;
  bids?: DepthLevel[];
  asks?: DepthLevel[];
  /** true if the best-5 sides were swapped by the crossed-book self-check */
  depthSwapped?: boolean;
}

export interface DepthFrame extends FrameCommon {
  kind: 'depth';
  mode: 4;
  bids: DepthLevel[];
  asks: DepthLevel[];
  depthSwapped?: boolean;
}

export type ParsedFrame = TickFrame | DepthFrame;

function readField(buf: Buffer, f: { off: number; type: FieldType }, base = 0): number {
  const o = base + f.off;
  switch (f.type) {
    case 'u8':
      return buf.readUInt8(o);
    case 'i16':
      return buf.readInt16LE(o);
    case 'u16':
      return buf.readUInt16LE(o);
    case 'i32':
      return buf.readInt32LE(o);
    case 'i64': {
      const n = Number(buf.readBigInt64LE(o));
      return Number.isSafeInteger(n) ? n : NaN; // beyond 2^53 we cannot represent it exactly -> treat as invalid
    }
    case 'f64':
      return buf.readDoubleLE(o);
  }
}

const FIELD_SIZE: Record<FieldType, number> = { u8: 1, i16: 2, u16: 2, i32: 4, i64: 8, f64: 8 };

function writeField(buf: Buffer, f: { off: number; type: FieldType }, v: number, base = 0): void {
  const o = base + f.off;
  switch (f.type) {
    case 'u8':
      buf.writeUInt8(v, o);
      return;
    case 'i16':
      buf.writeInt16LE(v, o);
      return;
    case 'u16':
      buf.writeUInt16LE(v, o);
      return;
    case 'i32':
      buf.writeInt32LE(v, o);
      return;
    case 'i64':
      buf.writeBigInt64LE(BigInt(Math.round(v)), o);
      return;
    case 'f64':
      buf.writeDoubleLE(v, o);
      return;
  }
}

function readToken(buf: Buffer): string | null {
  const start = HEADER.tokenOff;
  const end = start + HEADER.tokenLen;
  let n = start;
  while (n < end && buf[n] !== 0) n++;
  if (n === start) return null; // empty token
  for (let i = start; i < n; i++) {
    const c = buf[i];
    if (c < 0x20 || c > 0x7e) return null; // not printable ASCII
  }
  return buf.toString('ascii', start, n);
}

/**
 * Crossed-book self-check for UNVERIFIED buy/sell classification: if the best bid is above the best ask, the sides were
 * mislabelled -> swap them. Levels are returned best-first (bids descending, asks ascending); empty levels are dropped.
 */
export function normalizeDepth(
  bidsIn: DepthLevel[],
  asksIn: DepthLevel[],
): { bids: DepthLevel[]; asks: DepthLevel[]; swapped: boolean } {
  let bids = bidsIn.filter((l) => l.qty > 0 || l.price > 0).slice();
  let asks = asksIn.filter((l) => l.qty > 0 || l.price > 0).slice();
  let swapped = false;
  const best = (ls: DepthLevel[], hi: boolean): number => {
    let b = NaN;
    for (const l of ls) if (l.price > 0 && (Number.isNaN(b) || (hi ? l.price > b : l.price < b))) b = l.price;
    return b;
  };
  const bestBid = best(bids, true);
  const bestAsk = best(asks, false);
  if (!Number.isNaN(bestBid) && !Number.isNaN(bestAsk) && bestBid > bestAsk) {
    [bids, asks] = [asks, bids];
    swapped = true;
  }
  bids.sort((a, b) => b.price - a.price);
  asks.sort((a, b) => a.price - b.price);
  return { bids, asks, swapped };
}

export type ParseResult = { ok: true; frame: ParsedFrame } | { ok: false; reason: string };

/** Parse with a reason on failure (for diagnostics / counters). */
export function parseFrameEx(buf: Buffer): ParseResult {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return { ok: false, reason: 'short' };
  const mode = buf[HEADER.mode.off];
  if (mode !== 1 && mode !== 2 && mode !== 3 && mode !== 4) return { ok: false, reason: 'mode' };
  const lenSpec = FRAME_LEN[mode];
  if (buf.length < lenSpec.min || (lenSpec.exact && buf.length !== lenSpec.min)) return { ok: false, reason: 'length' };
  const exchangeType = buf[HEADER.exchangeType.off];
  const div = PRICE_DIVISOR[exchangeType];
  if (!div) return { ok: false, reason: 'exchange' };
  const token = readToken(buf);
  if (token === null) return { ok: false, reason: 'token' };
  const seq = readField(buf, HEADER.seq);
  const exchTsMs = readField(buf, HEADER.exchTs);
  if (Number.isNaN(seq) || Number.isNaN(exchTsMs) || exchTsMs < 0) return { ok: false, reason: 'header' };
  const common = { exchangeType, token, seq, exchTsMs };

  const num = (f: FieldDef, base = 0): number => {
    const raw = readField(buf, f, base);
    return f.price ? raw / div : raw;
  };

  if (mode === 4) {
    const L = DEPTH20;
    const read = (startLevel: number): DepthLevel[] => {
      const out: DepthLevel[] = [];
      for (let i = 0; i < L.levels; i++) {
        const base = L.off + (startLevel + i) * L.levelLen;
        out.push({
          qty: buf.readInt32LE(base + L.qtyOff),
          price: buf.readInt32LE(base + L.priceOff) / div,
          orders: buf.readInt16LE(base + L.ordersOff),
        });
      }
      return out;
    };
    const buys = read(0);
    const sells = read(L.levels);
    if ([...buys, ...sells].some((l) => l.qty < 0 || l.price < 0 || l.orders < 0)) return { ok: false, reason: 'depth_values' };
    const { bids, asks, swapped } = normalizeDepth(buys, sells);
    const f: DepthFrame = { kind: 'depth', mode: 4, ...common, bids, asks };
    if (swapped) f.depthSwapped = true;
    return { ok: true, frame: f };
  }

  const ltp = num(HEADER.ltp);
  if (!Number.isFinite(ltp)) return { ok: false, reason: 'ltp' };
  const f: TickFrame = { kind: 'tick', mode, ...common, ltp };
  if (mode >= 2) {
    for (const fd of QUOTE_FIELDS) (f as unknown as Record<string, number>)[fd.name] = num(fd);
  }
  if (mode === 3) {
    for (const fd of SNAP_FIELDS) (f as unknown as Record<string, number>)[fd.name] = num(fd);
    const buys: DepthLevel[] = [];
    const sells: DepthLevel[] = [];
    for (let i = 0; i < DEPTH5.packets; i++) {
      const base = DEPTH5.off + i * DEPTH5.packetLen;
      const flag = buf.readUInt16LE(base + DEPTH5.flagOff);
      const lvl: DepthLevel = {
        qty: Number(buf.readBigInt64LE(base + DEPTH5.qtyOff)),
        price: Number(buf.readBigInt64LE(base + DEPTH5.priceOff)) / div,
        orders: buf.readUInt16LE(base + DEPTH5.ordersOff),
      };
      (flag === DEPTH5.buyFlag ? buys : sells).push(lvl);
    }
    const { bids, asks, swapped } = normalizeDepth(buys, sells);
    f.bids = bids;
    f.asks = asks;
    if (swapped) f.depthSwapped = true;
  }
  return { ok: true, frame: f };
}

/** Parse one binary frame; returns null if it does not fit the layout (caller counts it as a bad frame). Never throws. */
export function parseFrame(buf: Buffer): ParsedFrame | null {
  try {
    const r = parseFrameEx(buf);
    return r.ok ? r.frame : null;
  } catch {
    return null;
  }
}

/**
 * Sanity filter for ticks: price must be finite and > 0; the exchange timestamp must not be more than 5 minutes in the
 * future of server time. (Depth frames have no price; they pass if their timestamp is sane.)
 */
export const MAX_FUTURE_TS_MS = 5 * 60 * 1000;
export function isSaneFrame(f: ParsedFrame, nowMs: number): boolean {
  if (f.exchTsMs > nowMs + MAX_FUTURE_TS_MS) return false;
  if (f.kind === 'tick') return Number.isFinite(f.ltp) && f.ltp > 0;
  return true;
}

// ---------------- test/mock encoders (exported for the mock broker and tests) ----------------

export interface FrameHeaderInput {
  exchangeType: number;
  token: string;
  seq?: number;
  exchTsMs: number;
}
export interface LtpFrameInput extends FrameHeaderInput {
  /** rupees */
  ltp: number;
}
export interface QuoteFrameInput extends LtpFrameInput {
  lastQty: number;
  /** rupees */
  avgPrice: number;
  volume: number;
  totalBuyQty: number;
  totalSellQty: number;
  open: number;
  high: number;
  low: number;
  close: number;
}
export interface Depth5Level {
  price: number;
  qty: number;
  orders: number;
}
export interface SnapFrameInput extends QuoteFrameInput {
  lastTradedTs: number;
  oi: number;
  oiChangePct: number;
  upperCircuit: number;
  lowerCircuit: number;
  high52: number;
  low52: number;
  /** up to 5 each; encoded as 10 packets */
  bids: Depth5Level[];
  asks: Depth5Level[];
  /** flag value written for BUY packets (default DEPTH5.buyFlag); sells get the other value. For testing the self-check. */
  buyFlag?: number;
}
export interface DepthFrameInput extends FrameHeaderInput {
  bids: Depth5Level[];
  asks: Depth5Level[];
}

function header(buf: Buffer, mode: number, h: FrameHeaderInput): void {
  if (!/^[\x21-\x7e]{1,24}$/.test(h.token)) throw new Error('bad token');
  buf.writeUInt8(mode, HEADER.mode.off);
  buf.writeUInt8(h.exchangeType, HEADER.exchangeType.off);
  buf.write(h.token, HEADER.tokenOff, 'ascii'); // buffer is zero-filled -> null-terminated
  writeField(buf, HEADER.seq, h.seq ?? 0);
  writeField(buf, HEADER.exchTs, h.exchTsMs);
}

const rawPrice = (exchangeType: number, rupees: number): number => {
  const d = PRICE_DIVISOR[exchangeType];
  if (!d) throw new Error('unknown exchangeType');
  return Math.round(rupees * d);
};

export function encodeLtpFrame(i: LtpFrameInput): Buffer {
  const b = Buffer.alloc(FRAME_LEN[1].min);
  header(b, 1, i);
  writeField(b, HEADER.ltp, rawPrice(i.exchangeType, i.ltp));
  return b;
}

function fillQuote(b: Buffer, i: QuoteFrameInput): void {
  writeField(b, HEADER.ltp, rawPrice(i.exchangeType, i.ltp));
  const vals: Record<string, number> = {
    lastQty: i.lastQty,
    avgPrice: i.avgPrice,
    volume: i.volume,
    totalBuyQty: i.totalBuyQty,
    totalSellQty: i.totalSellQty,
    open: i.open,
    high: i.high,
    low: i.low,
    close: i.close,
  };
  for (const f of QUOTE_FIELDS) writeField(b, f, f.price ? rawPrice(i.exchangeType, vals[f.name]) : vals[f.name]);
}

export function encodeQuoteFrame(i: QuoteFrameInput): Buffer {
  const b = Buffer.alloc(FRAME_LEN[2].min);
  header(b, 2, i);
  fillQuote(b, i);
  return b;
}

export function encodeSnapFrame(i: SnapFrameInput): Buffer {
  const b = Buffer.alloc(FRAME_LEN[3].min);
  header(b, 3, i);
  fillQuote(b, i);
  const vals: Record<string, number> = {
    lastTradedTs: i.lastTradedTs,
    oi: i.oi,
    oiChangePct: i.oiChangePct,
    upperCircuit: i.upperCircuit,
    lowerCircuit: i.lowerCircuit,
    high52: i.high52,
    low52: i.low52,
  };
  for (const f of SNAP_FIELDS) writeField(b, f, f.price ? rawPrice(i.exchangeType, vals[f.name]) : vals[f.name]);
  const buyFlag = i.buyFlag ?? DEPTH5.buyFlag;
  const sellFlag = buyFlag === 0 ? 1 : 0;
  const put = (idx: number, flag: number, l: Depth5Level | undefined): void => {
    const base = DEPTH5.off + idx * DEPTH5.packetLen;
    b.writeUInt16LE(flag, base + DEPTH5.flagOff);
    if (l) {
      b.writeBigInt64LE(BigInt(l.qty), base + DEPTH5.qtyOff);
      b.writeBigInt64LE(BigInt(rawPrice(i.exchangeType, l.price)), base + DEPTH5.priceOff);
      b.writeUInt16LE(l.orders, base + DEPTH5.ordersOff);
    }
  };
  for (let k = 0; k < 5; k++) put(k, buyFlag, i.bids[k]);
  for (let k = 0; k < 5; k++) put(5 + k, sellFlag, i.asks[k]);
  return b;
}

export function encodeDepthFrame(i: DepthFrameInput): Buffer {
  const b = Buffer.alloc(FRAME_LEN[4].min);
  header(b, 4, i);
  const L = DEPTH20;
  const put = (idx: number, l: Depth5Level | undefined): void => {
    if (!l) return;
    const base = L.off + idx * L.levelLen;
    b.writeInt32LE(l.qty, base + L.qtyOff);
    b.writeInt32LE(rawPrice(i.exchangeType, l.price), base + L.priceOff);
    b.writeInt16LE(l.orders, base + L.ordersOff);
  };
  for (let k = 0; k < L.levels; k++) put(k, i.bids[k]);
  for (let k = 0; k < L.levels; k++) put(L.levels + k, i.asks[k]);
  return b;
}

// field-size table is exported for tests that assert the layout has no overlapping fields
export const _layoutForTests = { FIELD_SIZE };
