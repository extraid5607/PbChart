// Kotak Neo "SFeed" native_batch binary packets.
//
// Layouts transcribed from the official kotakneoapi 3.0.13 SDK (neo_api_client/websocket/feed/protocol.py). They have been
// checked by hand against that source (struct sizes add up to the documented 54 / 144 / 87 bytes) but NEVER against a live feed.
// Everything is little-endian and packed. One WebSocket binary frame holds several packets, each starting with a uint16 length.
//
//   header (9):  u16 length | u16 messageCode | i8 exchangeId | u8 level | u8 auctionFlag | u8 seq | u8 bitmaskLen
//   level 1   mini touch line (54 bytes)        token u32 @9, lastTradeTime i64 @13, ltp u32 @21, lastQty i64 @25, close u32 @33 …
//   level 4/8/16 market picture (144 + rows)    token u32 @9 … see MP below; then 16-byte depth rows { qty i64, price i32, orders i32 }
//   messageCode 7207  index (87 bytes)          token u32 @9, open i32 @13, close i32 @17, high i32 @21, low i32 @25, value i32 @29 …
// Prices are integers: divide by the exchange's divider, which the server announces in the login reply (default 100).

export const HEADER_SIZE = 9;
export const DEFAULT_DIVIDER = 100;
export const MSG_AUTH_RESPONSES: readonly number[] = [1117, 1119];
const MSG_INDEX = 7207;
const MSG_MARKET_OPEN = 6511;
const MSG_MARKET_CLOSE = 6521;
const MSG_MARKET_STATUS = 105;
const MSG_CAS_CHANGE = 104;

export const EXCHANGE_NAMES: Record<number, string> = { 0: 'none', 1: 'nse_cm', 2: 'nse_fo', 3: 'cde_fo', 4: 'nse_com', 5: 'bse_cm', 6: 'bse_fo', 7: 'bse_cd', 8: 'bse_co', 9: 'mcx_fo', 10: 'ncd_co' };
export const EXCHANGE_IDS: Record<string, number> = Object.fromEntries(Object.entries(EXCHANGE_NAMES).map(([k, v]) => [v, Number(k)]));

export const LEVEL = { MINI: 1, TOUCH: 4, DEPTH: 8, FULL_DEPTH: 16 } as const;

export interface KotakDepthRow {
  qty: number;
  price: number;
  orders: number;
}

export type KotakMsg =
  | { kind: 'mini'; exchange: string; token: string; lastTradeTime: number; ltp: number; lastQty: number; close: number }
  | {
      kind: 'scrip';
      exchange: string;
      token: string;
      level: number;
      ltp: number;
      open: number;
      high: number;
      low: number;
      close: number;
      avg: number;
      lastTradeTime: number;
      lastQty: number;
      totalBuy: number;
      totalSell: number;
      volume: number;
      oi: number;
      buy: KotakDepthRow[];
      sell: KotakDepthRow[];
    }
  | { kind: 'index'; exchange: string; token: string; name: string; value: number; open: number; high: number; low: number; close: number; lastTradeTime: number };

/** Split one binary frame into packets. A zero/garbage length or a truncated tail ends the frame (nothing half-read is returned). */
export function splitBatch(frame: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let off = 0;
  while (off + 2 <= frame.length) {
    const size = frame.readUInt16LE(off);
    if (size < HEADER_SIZE || off + size > frame.length) break;
    out.push(frame.subarray(off, off + size));
    off += size;
  }
  return out;
}

const i64 = (b: Buffer, o: number): number => Number(b.readBigInt64LE(o));
const u64 = (b: Buffer, o: number): number => Number(b.readBigUInt64LE(o));

function cstr(b: Buffer, o: number, len: number): string {
  const raw = b.subarray(o, o + len);
  const z = raw.indexOf(0);
  return raw.subarray(0, z < 0 ? raw.length : z).toString('utf8').trim();
}

/** Decode one packet. Returns null for packets we do not use (status messages, auction data) and for anything malformed. */
export function decodePacket(p: Buffer, dividers: ReadonlyMap<number, number>): KotakMsg | null {
  if (p.length < HEADER_SIZE) return null;
  const length = p.readUInt16LE(0);
  const code = p.readUInt16LE(2);
  const exchangeId = p.readInt8(4);
  const level = p.readUInt8(5);
  const exchange = EXCHANGE_NAMES[exchangeId] ?? String(exchangeId);
  const div = dividers.get(exchangeId) || DEFAULT_DIVIDER;
  if (code === MSG_MARKET_OPEN || code === MSG_MARKET_CLOSE || code === MSG_MARKET_STATUS || code === MSG_CAS_CHANGE) return null;

  if (code === MSG_INDEX) {
    if (p.length < 87) return null;
    return {
      kind: 'index',
      exchange,
      token: String(p.readUInt32LE(9)),
      open: p.readInt32LE(13) / div,
      close: p.readInt32LE(17) / div,
      high: p.readInt32LE(21) / div,
      low: p.readInt32LE(25) / div,
      value: p.readInt32LE(29) / div,
      lastTradeTime: u64(p, 33),
      name: cstr(p, 66, 21),
    };
  }

  if (level === LEVEL.MINI) {
    if (p.length < 54) return null;
    return { kind: 'mini', exchange, token: String(p.readUInt32LE(9)), lastTradeTime: i64(p, 13), ltp: p.readUInt32LE(21) / div, lastQty: i64(p, 25), close: p.readUInt32LE(33) / div };
  }

  if (level === 2 || level === LEVEL.TOUCH || level === LEVEL.DEPTH || level === LEVEL.FULL_DEPTH) {
    if (p.length < 144) return null;
    const buyN = level === LEVEL.TOUCH ? 1 : p.readUInt32LE(89);
    const sellN = level === LEVEL.TOUCH ? 1 : p.readUInt32LE(93);
    const buy: KotakDepthRow[] = [];
    const sell: KotakDepthRow[] = [];
    const limit = Math.min(length, p.length);
    let off = 144;
    for (let i = 0; i < buyN + sellN && i < 64; i++) {
      if (off + 16 > limit) break; // the packet carried fewer rows than its counts say
      const row = { qty: i64(p, off), price: p.readInt32LE(off + 8) / div, orders: p.readInt32LE(off + 12) };
      (i < buyN ? buy : sell).push(row);
      off += 16;
    }
    return {
      kind: 'scrip',
      exchange,
      token: String(p.readUInt32LE(9)),
      level,
      totalBuy: i64(p, 13),
      totalSell: i64(p, 21),
      volume: i64(p, 29),
      lastTradeTime: i64(p, 37),
      open: p.readUInt32LE(53) / div,
      close: p.readUInt32LE(57) / div,
      high: p.readUInt32LE(61) / div,
      low: p.readUInt32LE(65) / div,
      ltp: p.readUInt32LE(69) / div,
      lastQty: i64(p, 73),
      avg: p.readUInt32LE(81) / div,
      oi: p.readUInt32LE(103),
      buy,
      sell,
    };
  }
  return null;
}

// ------------------------------------------------------------------------------------------------ test / mock encoders

function header(len: number, code: number, exchangeId: number, level: number): Buffer {
  const b = Buffer.alloc(len);
  b.writeUInt16LE(len, 0);
  b.writeUInt16LE(code, 2);
  b.writeInt8(exchangeId, 4);
  b.writeUInt8(level, 5);
  return b;
}

export function encodeMini(i: { exchangeId: number; token: number; ltp: number; lastQty?: number; close?: number; lastTradeTime?: number }): Buffer {
  const b = header(54, 0, i.exchangeId, LEVEL.MINI);
  b.writeUInt32LE(i.token, 9);
  b.writeBigInt64LE(BigInt(i.lastTradeTime ?? 0), 13);
  b.writeUInt32LE(i.ltp, 21);
  b.writeBigInt64LE(BigInt(i.lastQty ?? 0), 25);
  b.writeUInt32LE(i.close ?? 0, 33);
  return b;
}

export function encodeScrip(i: {
  exchangeId: number;
  token: number;
  level: number;
  ltp: number;
  open?: number;
  high?: number;
  low?: number;
  close?: number;
  avg?: number;
  volume?: number;
  lastQty?: number;
  totalBuy?: number;
  totalSell?: number;
  lastTradeTime?: number;
  buy?: Array<{ qty: number; price: number; orders: number }>;
  sell?: Array<{ qty: number; price: number; orders: number }>;
}): Buffer {
  const buy = i.buy ?? [];
  const sell = i.sell ?? [];
  const b = header(144 + 16 * (buy.length + sell.length), 0, i.exchangeId, i.level);
  b.writeUInt32LE(i.token, 9);
  b.writeBigInt64LE(BigInt(i.totalBuy ?? 0), 13);
  b.writeBigInt64LE(BigInt(i.totalSell ?? 0), 21);
  b.writeBigInt64LE(BigInt(i.volume ?? 0), 29);
  b.writeBigInt64LE(BigInt(i.lastTradeTime ?? 0), 37);
  b.writeUInt32LE(i.open ?? 0, 53);
  b.writeUInt32LE(i.close ?? 0, 57);
  b.writeUInt32LE(i.high ?? 0, 61);
  b.writeUInt32LE(i.low ?? 0, 65);
  b.writeUInt32LE(i.ltp, 69);
  b.writeBigInt64LE(BigInt(i.lastQty ?? 0), 73);
  b.writeUInt32LE(i.avg ?? 0, 81);
  b.writeUInt32LE(buy.length, 89);
  b.writeUInt32LE(sell.length, 93);
  let off = 144;
  for (const r of [...buy, ...sell]) {
    b.writeBigInt64LE(BigInt(r.qty), off);
    b.writeInt32LE(r.price, off + 8);
    b.writeInt32LE(r.orders, off + 12);
    off += 16;
  }
  return b;
}

export function encodeIndex(i: { exchangeId: number; token: number; name: string; value: number; open?: number; high?: number; low?: number; close?: number; lastTradeTime?: number }): Buffer {
  const b = header(87, MSG_INDEX, i.exchangeId, 0);
  b.writeUInt32LE(i.token, 9);
  b.writeInt32LE(i.open ?? 0, 13);
  b.writeInt32LE(i.close ?? 0, 17);
  b.writeInt32LE(i.high ?? 0, 21);
  b.writeInt32LE(i.low ?? 0, 25);
  b.writeInt32LE(i.value, 29);
  b.writeBigUInt64LE(BigInt(i.lastTradeTime ?? 0), 33);
  b.write(i.name, 66, 21, 'utf8');
  return b;
}
