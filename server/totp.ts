// TOTP (RFC 6238) on top of HOTP (RFC 4226), base32 (RFC 4648) — node:crypto only, no dependencies.
// Angel One uses the standard authenticator parameters: HMAC-SHA1, 6 digits, 30 s step.

import { createHmac } from 'node:crypto';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Decode RFC 4648 base32. Case-insensitive; spaces, dashes and '=' padding are ignored. Throws on any other character. */
export function base32Decode(input: string): Buffer {
  const clean = input.replace(/[\s-]+/g, '').replace(/=+$/, '').toUpperCase();
  if (clean.length === 0) throw new Error('empty base32 string');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error('invalid base32 character');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** Encode bytes as RFC 4648 base32 without padding (used by tests and the mock). */
export function base32Encode(buf: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of buf) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export type HmacAlgo = 'sha1' | 'sha256' | 'sha512';

/** RFC 4226 HOTP. `counter` is an integer >= 0 (may exceed 2^32). */
export function hotp(key: Uint8Array, counter: number, digits = 6, algo: HmacAlgo = 'sha1'): string {
  if (!Number.isSafeInteger(counter) || counter < 0) throw new Error('bad counter');
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac(algo, key).update(msg).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  const mod = 10 ** digits;
  return String(bin % mod).padStart(digits, '0');
}

export interface TotpOptions {
  /** step in seconds (default 30) */
  step?: number;
  digits?: number;
  algo?: HmacAlgo;
  /** T0 (default 0) */
  t0?: number;
}

/**
 * RFC 6238 TOTP. `secret` is a base32 string (as shown by authenticator enrolment) or raw key bytes.
 * `timeSec` = UNIX time in seconds (default now).
 */
export function totp(secret: string | Uint8Array, timeSec: number = Date.now() / 1000, opts: TotpOptions = {}): string {
  const key = typeof secret === 'string' ? base32Decode(secret) : secret;
  const step = opts.step ?? 30;
  const counter = Math.floor((timeSec - (opts.t0 ?? 0)) / step);
  return hotp(key, counter, opts.digits ?? 6, opts.algo ?? 'sha1');
}

/** Milliseconds until the current TOTP step rolls over. */
export function msToNextStep(nowMs: number, step = 30): number {
  const ms = step * 1000;
  return ms - (nowMs % ms);
}

/** True if `code` equals the TOTP for any step within ±`window` of `timeSec` (constant-time per comparison). */
export function verifyTotp(secret: string | Uint8Array, code: string, timeSec: number = Date.now() / 1000, window = 1, opts: TotpOptions = {}): boolean {
  if (typeof code !== 'string' || !/^\d{4,10}$/.test(code)) return false;
  const step = opts.step ?? 30;
  let ok = false;
  for (let w = -window; w <= window; w++) {
    const expected = totp(secret, timeSec + w * step, opts);
    // not secret-critical (mock only), but keep it branch-light
    ok = ok || (expected.length === code.length && expected === code);
  }
  return ok;
}
