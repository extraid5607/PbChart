import { describe, expect, it } from 'vitest';
import { base32Decode, base32Encode, hotp, totp, verifyTotp, msToNextStep } from './totp';

// RFC 6238 appendix B: secret = ASCII "12345678901234567890" (SHA-1)
const RFC_SECRET_ASCII = Buffer.from('12345678901234567890', 'ascii');
const RFC_SECRET_B32 = base32Encode(RFC_SECRET_ASCII);

describe('base32', () => {
  it('matches the RFC 4648 test vectors', () => {
    const vec: [string, string][] = [
      ['', ''],
      ['f', 'MY'],
      ['fo', 'MZXQ'],
      ['foo', 'MZXW6'],
      ['foob', 'MZXW6YQ'],
      ['fooba', 'MZXW6YTB'],
      ['foobar', 'MZXW6YTBOI'],
    ];
    for (const [plain, enc] of vec) {
      expect(base32Encode(Buffer.from(plain))).toBe(enc);
      if (enc) expect(base32Decode(enc).toString()).toBe(plain);
    }
  });
  it('is case-insensitive and ignores padding, spaces and dashes', () => {
    expect(base32Decode('mzxw6ytboi======').toString()).toBe('foobar');
    expect(base32Decode('MZXW 6YTB-OI').toString()).toBe('foobar');
  });
  it('rejects invalid characters and empty input', () => {
    expect(() => base32Decode('MZXW1')).toThrow(); // '1' is not in the alphabet
    expect(() => base32Decode('MZ!W')).toThrow();
    expect(() => base32Decode('')).toThrow();
  });
  it('round-trips random bytes', () => {
    for (let n = 1; n < 40; n++) {
      const b = Buffer.alloc(n, 0);
      for (let i = 0; i < n; i++) b[i] = (i * 37 + n * 11) & 0xff;
      expect(base32Decode(base32Encode(b)).equals(b)).toBe(true);
    }
  });
  it('the ASCII RFC secret has the well-known base32 form', () => {
    expect(RFC_SECRET_B32).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  });
});

describe('HOTP (RFC 4226 appendix D)', () => {
  it('produces the published values for counters 0..9', () => {
    const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
    expected.forEach((e, i) => expect(hotp(RFC_SECRET_ASCII, i)).toBe(e));
  });
});

describe('TOTP (RFC 6238 appendix B, SHA-1)', () => {
  const cases: [number, string][] = [
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'],
  ];
  it('8-digit vectors', () => {
    for (const [t, code] of cases) expect(totp(RFC_SECRET_ASCII, t, { digits: 8 })).toBe(code);
  });
  it('6-digit codes are the last 6 digits (T=59 -> 287082)', () => {
    expect(totp(RFC_SECRET_ASCII, 59)).toBe('287082');
    expect(totp(RFC_SECRET_B32, 59)).toBe('287082');
    expect(totp(RFC_SECRET_B32, 1111111109)).toBe('081804');
    expect(totp(RFC_SECRET_B32, 2000000000)).toBe('279037');
  });
  it('is constant within a step and changes at the boundary', () => {
    expect(totp(RFC_SECRET_B32, 30)).toBe(totp(RFC_SECRET_B32, 59.999));
    expect(totp(RFC_SECRET_B32, 29.999)).not.toBe(totp(RFC_SECRET_B32, 30));
  });
  it('supports SHA-256 vector from RFC 6238 (T=59, 8 digits -> 46119246)', () => {
    const key = Buffer.from('12345678901234567890123456789012', 'ascii');
    expect(totp(key, 59, { digits: 8, algo: 'sha256' })).toBe('46119246');
  });
});

describe('verifyTotp / msToNextStep', () => {
  it('accepts +-1 step, rejects others and junk', () => {
    const t = 1_700_000_000;
    const code = totp(RFC_SECRET_B32, t);
    expect(verifyTotp(RFC_SECRET_B32, code, t)).toBe(true);
    expect(verifyTotp(RFC_SECRET_B32, code, t + 30)).toBe(true);
    expect(verifyTotp(RFC_SECRET_B32, code, t + 90)).toBe(false);
    expect(verifyTotp(RFC_SECRET_B32, 'abc', t)).toBe(false);
  });
  it('msToNextStep', () => {
    expect(msToNextStep(30_000)).toBe(30_000);
    expect(msToNextStep(31_250)).toBe(28_750);
  });
});
