import { describe, expect, it } from 'vitest';
import { base32Decode, cleanSecret, isTotpCode, isTotpSecret, secondsLeft, totpCode } from './totp';

// RFC 6238 appendix B, SHA-1, secret "12345678901234567890" (8-digit codes there; the 6-digit code is their last six digits)
const RFC = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe('browser TOTP', () => {
  it('matches the RFC 6238 test vectors', async () => {
    const v: Array<[number, string]> = [
      [59, '287082'],
      [1111111109, '081804'],
      [1111111111, '050471'],
      [1234567890, '005924'],
      [2000000000, '279037'],
      [20000000000, '353130'],
    ];
    for (const [t, want] of v) expect(await totpCode(RFC, t * 1000)).toBe(want);
  });

  it('accepts the secret the way apps display it (spaces, lower case, padding)', async () => {
    const spaced = 'gezd gnbv gy3t qojq gezd gnbv gy3t qojq====';
    expect(cleanSecret(spaced)).toBe(RFC);
    expect(await totpCode(spaced, 59_000)).toBe('287082');
    expect(new TextDecoder().decode(base32Decode(RFC))).toBe('12345678901234567890');
  });

  it('tells a one-time code from a secret from neither', () => {
    expect(isTotpCode('123456')).toBe(true);
    expect(isTotpCode(' 123456 ')).toBe(true);
    expect(isTotpCode('12345')).toBe(false);
    expect(isTotpSecret(RFC)).toBe(true);
    expect(isTotpSecret('JBSWY3DPEHPK3PXP')).toBe(true);
    expect(isTotpSecret('123456')).toBe(false);
    expect(isTotpSecret('JBSWY3DP')).toBe(false); // too short to be a real secret
    expect(isTotpSecret('JBSWY3DPEHPK3PX!')).toBe(false);
    expect(isTotpSecret('JBSWY3DPEHPK3PX1')).toBe(false); // 1 is not base32
  });

  it('rejects a bad secret instead of making up a code', async () => {
    await expect(totpCode('not base32 !!', 0)).rejects.toThrow(/valid authenticator secret/);
  });

  it('counts down to the next code', () => {
    expect(secondsLeft(0)).toBe(30);
    expect(secondsLeft(29_999)).toBe(1);
    expect(secondsLeft(30_000)).toBe(30);
  });
});
