// Authenticator codes (TOTP, RFC 6238) made inside the browser with WebCrypto.
//
// Why here: when a visitor pastes the authenticator SECRET, the secret should stay on their device. The browser turns it into
// today's 6-digit code and sends only that — the server never needs (or sees) the secret.

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Upper-case, no spaces / hyphens / "=" padding — how authenticator apps show a secret ("abcd efgh …"). */
export function cleanSecret(v: string): string {
  return v.replace(/[\s=-]/g, '').toUpperCase();
}

/** exactly six digits: a one-time code the visitor already read from their app */
export const isTotpCode = (v: string): boolean => /^\d{6}$/.test(v.trim());

/** a base32 secret of a realistic length (≥ 16 characters = 80 bits; apps use 16–32) */
export function isTotpSecret(v: string): boolean {
  const c = cleanSecret(v);
  return c.length >= 16 && c.length <= 128 && [...c].every((ch) => B32.includes(ch));
}

export function base32Decode(v: string): Uint8Array {
  const c = cleanSecret(v);
  let bits = 0;
  let acc = 0;
  const out: number[] = [];
  for (const ch of c) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('not a valid authenticator secret');
    acc = (acc << 5) | i;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
      acc &= (1 << bits) - 1;
    }
  }
  return Uint8Array.from(out);
}

/** The code for `nowMs`. Throws if the secret is not base32 or WebCrypto is missing. */
export async function totpCode(secret: string, nowMs: number, digits = 6, period = 30): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('This browser cannot make authenticator codes (WebCrypto is unavailable). Type the 6-digit code instead.');
  const key = await subtle.importKey('raw', base32Decode(secret) as BufferSource, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const counter = Math.floor(nowMs / 1000 / period);
  const msg = new Uint8Array(8);
  new DataView(msg.buffer).setUint32(0, Math.floor(counter / 0x100000000));
  new DataView(msg.buffer).setUint32(4, counter >>> 0);
  const h = new Uint8Array(await subtle.sign('HMAC', key, msg));
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

/** seconds until the current code changes */
export const secondsLeft = (nowMs: number, period = 30): number => period - (Math.floor(nowMs / 1000) % period);
